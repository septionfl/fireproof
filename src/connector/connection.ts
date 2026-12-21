import { z } from "zod";

import { KeyExistsError, type KvLike } from "../adapters/kv-types";
import { connectionKey, tombstoneKey } from "./keys";
import type { Pause } from "./retried-reads";
import { storedAs } from "./stored";

// The SDK accepts only a UUID as a task id (out/utils/validators.js).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The raw connection id is stored in this record only; keys hold its digest. Every CREATED draws a
// new generation, and a run keeps the generation it started with, so a connection that was deleted
// and created again under the same id is not the connection of that run.
// createdAt: when the CREATED of this record began, in ms by its own clock. tombstonesSeen: how
// many tombstones it found, at places 0 to tombstonesSeen - 1.
const ConnectionSchema = z.strictObject({
  connectionId: z.string(),
  taskId: z.string().regex(UUID),
  generation: z.string(),
  createdAt: z.number().int(),
  tombstonesSeen: z.number().int().nonnegative(),
});

export type Connection = z.infer<typeof ConnectionSchema>;

export type Created = { createdAt: number; tombstonesSeen: number };

export type ConnectionOfARun = Pick<Connection, "connectionId" | "generation">;

// The connection is not live: it is not stored, a DELETED came after its CREATED, it has another
// generation or task than the caller holds, or a tombstone counts against it. Nothing may be sent
// then: Atlassian deletes the documents of a deleted connection, and a document sent later stays.
export class ConnectionGone extends Error {
  constructor() {
    super("the connection is not stored as the caller knows it");
    this.name = "ConnectionGone";
  }
}

// The task runner got a task that the connector did not schedule for this connection, or UPDATED
// found no TaskInfo for its task.
export class TaskNotKnown extends Error {
  constructor() {
    super("no TaskInfo of this connection is stored for the task");
    this.name = "TaskNotKnown";
  }
}

type Readable = Pick<KvLike, "get">;

export async function storedConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  const key = connectionKey(connectionId);
  const stored = await kv.get(key);
  return stored === undefined ? undefined : storedAs(ConnectionSchema, key, stored);
}

// deletedAt: when the DELETED began, in ms by its own clock. id: lets a DELETED recognise its own
// tombstone after a write whose answer was lost.
const TombstoneSchema = z.strictObject({ id: z.string(), deletedAt: z.number().int() });

type Tombstone = z.infer<typeof TombstoneSchema>;

// The assumption of the lease (lease.ts): two functions that run at the same time have clocks less
// than 30 seconds apart.
const CLOCKS_APART_MS = 30 * 1000;

// A tombstone counts against a CREATED, and its connection, unless its DELETED began 30 seconds or
// more before that CREATED, by their two clocks. With the clock assumption above, this keeps these
// invariants:
// I1  A CREATED that began before a DELETED, by real time, is gone once the tombstone is written:
//     it reads the tombstone and fails, or the tombstone is at a place after those it read.
// I2  A CREATED that began 30 seconds or more after every earlier DELETED stays live, also when
//     such a DELETED writes its tombstone later.
// I3  Every DELETED has a key of its own, so no tombstone overwrites another, and liveness looks
//     at every tombstone after those that the CREATED saw.
// I4  A tombstone is written before the lease is taken and is never deleted. A record that its
//     DELETED could not clear stays dead, and the next CREATED or DELETED clears it.
export function countsAgainst({ deletedAt }: Tombstone, createdAt: number): boolean {
  return deletedAt > createdAt - CLOCKS_APART_MS;
}

async function tombstoneAt(kv: Readable, connectionId: string, place: number): Promise<Tombstone | undefined> {
  const key = tombstoneKey(connectionId, place);
  const stored = await kv.get(key);
  return stored === undefined ? undefined : storedAs(TombstoneSchema, key, stored);
}

// A CREATED reads every tombstone of its connection. Reading 8 places at a time makes every 8
// tombstones cost the time of one read, not of 8.
const PLACES_READ_AT_ONCE = 8;

// Stops at the first place that was empty when it was read. A later place that is filled by then is
// left, as a read of one place after another would leave it.
export async function everyTombstoneOf(kv: Readable, connectionId: string): Promise<Tombstone[]> {
  const found: Tombstone[] = [];
  for (let first = 0; ; first += PLACES_READ_AT_ONCE) {
    const keys = Array.from({ length: PLACES_READ_AT_ONCE }, (_, offset) => tombstoneKey(connectionId, first + offset));
    const stored = await Promise.all(keys.map((key) => kv.get(key)));
    for (const [offset, value] of stored.entries()) {
      if (value === undefined) {
        return found;
      }
      found.push(storedAs(TombstoneSchema, tombstoneKey(connectionId, first + offset), value));
    }
  }
}

// At most this many writes in all, with the pause of a read (retried-reads.ts) after a failure.
const WRITES_OF_A_TOMBSTONE = 3;
const PAUSE_AFTER_A_FAILED_WRITE_MS = 200;

// checkTheTime throws once the DELETED is out of time, and runs before every read and write. reads
// retries only after a pause that checks the same time (handlers.ts).
export type TombstoneStorage = { reads: Readable; writes: Pick<KvLike, "set">; pause: Pause; checkTheTime: () => void };

async function isFilled({ reads, checkTheTime }: TombstoneStorage, connectionId: string, place: number): Promise<boolean> {
  checkTheTime();
  return (await reads.get(tombstoneKey(connectionId, place))) !== undefined;
}

// The filled places are always 0 to n - 1: a DELETED writes a place only after it found the place
// before it filled, and nothing empties a place. So the first empty place is found by doubling the
// distance, then by bisection. Precondition: from is 0, or the place before it is filled.
async function firstEmptyPlace(storage: TombstoneStorage, connectionId: string, from: number): Promise<number> {
  let filled = from - 1;
  let empty = from;
  for (let distance = 1; await isFilled(storage, connectionId, empty); distance *= 2) {
    filled = empty;
    empty = filled + distance;
  }
  while (empty - filled > 1) {
    const middle = Math.floor((filled + empty) / 2);
    if (await isFilled(storage, connectionId, middle)) {
      filled = middle;
    } else {
      empty = middle;
    }
  }
  return empty;
}

// The read after a refusal checks the time too.
async function holdsTheTombstone({ reads, checkTheTime }: TombstoneStorage, connectionId: string, place: number, { id }: Tombstone): Promise<boolean> {
  checkTheTime();
  return (await tombstoneAt(reads, connectionId, place))?.id === id;
}

// The tombstone goes to the first empty place as a key that must be new. Of two DELETED that write
// one place, storage takes one and refuses the other, which moves on (a test on a tenant had one
// winner in each of six races). A failed write may have been stored with its answer lost, so the
// same place is tried again; when storage then refuses it as filled and the place holds this id,
// the write is done. Every other refusal moves on to the next empty place.
export async function writeTombstone(storage: TombstoneStorage, connectionId: string, tombstone: Tombstone): Promise<void> {
  let place = await firstEmptyPlace(storage, connectionId, 0);
  let failedAtThisPlace = false;
  for (let tried = 1; ; tried += 1) {
    storage.checkTheTime();
    try {
      await storage.writes.set(tombstoneKey(connectionId, place), tombstone, { failIfExists: true });
      return;
    } catch (error) {
      const refused = error instanceof KeyExistsError;
      if (refused && failedAtThisPlace && (await holdsTheTombstone(storage, connectionId, place, tombstone))) {
        return;
      }
      if (tried === WRITES_OF_A_TOMBSTONE) {
        throw error;
      }
      failedAtThisPlace = !refused;
      if (refused) {
        place = await firstEmptyPlace(storage, connectionId, place + 1);
      } else {
        await storage.pause(PAUSE_AFTER_A_FAILED_WRITE_MS);
      }
    }
  }
}

// Starts after the tombstones that the CREATED saw: none counted against it, or it would have
// failed.
export async function isDeletedSinceItsCreated(kv: Readable, connectionId: string, { createdAt, tombstonesSeen }: Connection): Promise<boolean> {
  for (let place = tombstonesSeen; ; place += 1) {
    const tombstone = await tombstoneAt(kv, connectionId, place);
    if (tombstone === undefined) {
      return false;
    }
    if (countsAgainst(tombstone, createdAt)) {
      return true;
    }
  }
}

// As above, from the tombstones that a CREATED already read under the lease, so it reads them once.
export function isDeletedAmong({ createdAt, tombstonesSeen }: Connection, tombstonesFromPlace0: Tombstone[]): boolean {
  return tombstonesFromPlace0.slice(tombstonesSeen).some((tombstone) => countsAgainst(tombstone, createdAt));
}

// The record is read first. No tombstone is ever deleted, so one missing at its read was missing at
// the read of the record too.
export async function liveConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  const stored = await storedConnection(kv, connectionId);
  return stored === undefined || (await isDeletedSinceItsCreated(kv, connectionId, stored)) ? undefined : stored;
}

// Only get is used: Forge storage answers it with what is stored at that moment (kvs.get
// reference), which a query does not promise.
export async function ensureStillConnected(kv: Readable, { connectionId, generation }: ConnectionOfARun): Promise<void> {
  const live = await liveConnection(kv, connectionId);
  if (live?.generation !== generation) {
    throw new ConnectionGone();
  }
}
