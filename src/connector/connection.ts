import { z } from "zod";

import { KeyExistsError, type KvLike } from "../adapters/kv-types";
import { connectionKey, tombstoneKey, tombstoneKeyOfVersion4 } from "./keys";
import { storedAs } from "./stored";

// The SDK takes a task id only as a UUID (out/utils/validators.js).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The id of a connection is stored as it came in the record of the connection, and
// nowhere else. Generation is a UUID that every CREATED
// draws anew. A run of the task holds the generation of its start, so a connection that was
// deleted and created again under the same id is not the connection of that run.
const FIELDS_OF_EVERY_CONNECTION = { connectionId: z.string(), taskId: z.string().regex(UUID), generation: z.string() };

// createdAt is the time at which the CREATED
// of the record began, in milliseconds by its clock, and tombstonesSeen the number of tombstones
// that it found, at places 0 to tombstonesSeen - 1. Development 4.0.0 to 5.2.0 stored a connection
// without both.
const ConnectionSchema = z.union([
  z.strictObject({ ...FIELDS_OF_EVERY_CONNECTION, createdAt: z.number().int(), tombstonesSeen: z.number().int().nonnegative() }),
  z.strictObject(FIELDS_OF_EVERY_CONNECTION),
]);

export type Connection = z.infer<typeof ConnectionSchema>;

// What a CREATED stores of itself in the record of the connection.
export type Created = { createdAt: number; tombstonesSeen: number };

// What a run of the task holds of its connection from its start to its end.
export type ConnectionOfARun = Pick<Connection, "connectionId" | "generation">;

// The connection is not stored, as after DELETED.
// Atlassian deletes the documents of a deleted connection, and a document that is sent after
// that would stay. Or a DELETED came after its CREATED, or it is stored with
// another generation or for another task than the caller has. Or a CREATED found
// the tombstone of a DELETED that was not 30 seconds before it.
export class ConnectionGone extends Error {
  constructor() {
    super("the connection is not stored as the caller knows it");
    this.name = "ConnectionGone";
  }
}

// The task runner was given a task that the connector did not schedule for this connection, or
// UPDATED found no TaskInfo of the connection for its task, or the record of the
// connection is of e461949.
export class TaskNotKnown extends Error {
  constructor() {
    super("no TaskInfo of this connection is stored for the task");
    this.name = "TaskNotKnown";
  }
}

// E461949 stored a connection without a
// generation, and was deployed nowhere. Its task is one that no later version scheduled.
const RecordOfE461949Schema = z.strictObject({ connectionId: z.string(), taskId: z.string().regex(UUID) });

// What is stored under the key of a connection: a connection, or the record of e461949 with the
// id of its task.
export type StoredRecord = { kind: "connection"; connection: Connection } | { kind: "e461949"; taskId: string };

type Readable = Pick<KvLike, "get">;

export async function storedRecord(kv: Readable, connectionId: string): Promise<StoredRecord | undefined> {
  const key = connectionKey(connectionId);
  const stored = await kv.get(key);
  if (stored === undefined) {
    return undefined;
  }
  const ofE461949 = RecordOfE461949Schema.safeParse(stored);
  return ofE461949.success ? { kind: "e461949", taskId: ofE461949.data.taskId } : { kind: "connection", connection: storedAs(ConnectionSchema, key, stored) };
}

// The time of one DELETED in milliseconds, by the clock of that
// DELETED.
const TombstoneSchema = z.strictObject({ deletedAt: z.number().int() });

type Tombstone = z.infer<typeof TombstoneSchema>;

// What DELETED of development 4.0.0 to 5.2.0 wrote.
const TombstoneOfVersion4Schema = z.literal(true);

// As for the lease (src/connector/lease.ts), the clocks of two functions at the same
// time are less than 30 seconds apart.
const CLOCKS_APART_MS = 30 * 1000;

// A tombstone counts against a CREATED that began at createdAt, and
// against its connection, unless its DELETED began 30 seconds or more before that CREATED, by the
// clocks of the two. A DELETED that began after the CREATED, by real time, always counts: its
// clock is less than 30 seconds behind.
export function countsAgainst({ deletedAt }: Tombstone, createdAt: number): boolean {
  return deletedAt > createdAt - CLOCKS_APART_MS;
}

async function tombstoneAt(kv: Readable, connectionId: string, place: number): Promise<Tombstone | undefined> {
  const key = tombstoneKey(connectionId, place);
  const stored = await kv.get(key);
  return stored === undefined ? undefined : storedAs(TombstoneSchema, key, stored);
}

// The tombstones from a place up to the first place that is empty. Every get
// answers with what is stored at that moment (reference of kvs.get).
export async function tombstonesFrom(kv: Readable, connectionId: string, first: number): Promise<Tombstone[]> {
  const found: Tombstone[] = [];
  for (let place = first; ; place += 1) {
    const tombstone = await tombstoneAt(kv, connectionId, place);
    if (tombstone === undefined) {
      return found;
    }
    found.push(tombstone);
  }
}

// A DELETED writes its tombstone at the
// first place that is empty, as a key that must be new: of two DELETED that write one place, the
// storage takes one and refuses the other, which takes the next place (spike
// results: one winner in each of six races on the dev tenant, 9 Dec). Nothing writes a tombstone
// again or deletes it, so every tombstone stays as its DELETED wrote it, in whatever order the
// writes come.
export async function writeTombstone(kv: Pick<KvLike, "set">, connectionId: string, tombstone: Tombstone): Promise<void> {
  for (let place = 0; ; place += 1) {
    try {
      await kv.set(tombstoneKey(connectionId, place), tombstone, { failIfExists: true });
      return;
    } catch (error) {
      if (!(error instanceof KeyExistsError)) {
        throw error;
      }
    }
  }
}

// Whether a DELETED came after the CREATED that stored the record. The tombstones
// that this CREATED found did not count against it, else it would have failed, so the count
// begins after them. A record of development 4.0.0 to 5.2.0 or of e461949 holds no time: every
// tombstone counts against it, also the true of those versions.
export async function isDeletedSinceItsCreated(kv: Readable, connectionId: string, stored: StoredRecord): Promise<boolean> {
  if (stored.kind === "connection" && "createdAt" in stored.connection) {
    const { createdAt, tombstonesSeen } = stored.connection;
    return (await tombstonesFrom(kv, connectionId, tombstonesSeen)).some((tombstone) => countsAgainst(tombstone, createdAt));
  }
  const keyOfVersion4 = tombstoneKeyOfVersion4(connectionId);
  const ofVersion4 = await kv.get(keyOfVersion4);
  if (ofVersion4 !== undefined) {
    storedAs(TombstoneOfVersion4Schema, keyOfVersion4, ofVersion4);
    return true;
  }
  return (await tombstoneAt(kv, connectionId, 0)) !== undefined;
}

// The connection as it is stored, unless a DELETED came after its CREATED. DELETED
// writes its tombstone before it deletes anything, so from that write on the connection is gone
// for every reader, also when DELETED gets no further. The record is read first,
// and then the tombstones after those of its CREATED. No tombstone is ever deleted, so one that
// is not stored at its read was not stored at the read of the record either. A
// record of e461949 is of a task that the connector does not know.
export async function liveConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  const stored = await storedRecord(kv, connectionId);
  if (stored === undefined || (await isDeletedSinceItsCreated(kv, connectionId, stored))) {
    return undefined;
  }
  if (stored.kind === "e461949") {
    throw new TaskNotKnown();
  }
  return stored.connection;
}

// Every read is a get, which Forge storage answers with what is stored at that moment (reference
// of kvs.get); a query does not.
export async function ensureStillConnected(kv: Readable, { connectionId, generation }: ConnectionOfARun): Promise<void> {
  const live = await liveConnection(kv, connectionId);
  if (live?.generation !== generation) {
    throw new ConnectionGone();
  }
}
