import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { connectionKey, tombstoneKey } from "./keys";
import { storedAs } from "./stored";

// The SDK takes a task id only as a UUID (out/utils/validators.js).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The id of a connection is stored as it came in the record of the connection, and
// nowhere else. Generation is a UUID that every CREATED
// draws anew. A run of the task holds the generation of its start, so a connection that was
// deleted and created again under the same id is not the connection of that run.
// createdAfter is the id of the tombstone that the CREATED of the
// connection found and deleted, so a DELETED can tell that the connection came after it.
const ConnectionSchema = z.strictObject({ connectionId: z.string(), taskId: z.string().regex(UUID), generation: z.string(), createdAfter: z.string().regex(UUID).optional() });

export type Connection = z.infer<typeof ConnectionSchema>;

// What a run of the task holds of its connection from its start to its end.
export type ConnectionOfARun = Pick<Connection, "connectionId" | "generation">;

// The connection is not stored, as after DELETED.
// Atlassian deletes the documents of a deleted connection, and a document that is sent after
// that would stay. Or it has a tombstone, or it is stored with another generation
// or for another task than the caller has.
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

// The connection as it is stored, unless it has a tombstone. DELETED writes the
// tombstone before it deletes anything, so from that write on the connection is gone for every
// reader, also when DELETED gets no further. The tombstone is read first: a connection that is
// deleted and created again between the two reads is then read with its new generation.
// A record of e461949 is of a task that the connector does not know.
export async function liveConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  if ((await kv.get(tombstoneKey(connectionId))) !== undefined) {
    return undefined;
  }
  const stored = await storedRecord(kv, connectionId);
  if (stored?.kind === "e461949") {
    throw new TaskNotKnown();
  }
  return stored?.connection;
}

// Both reads are a get, which Forge storage answers with what is stored at that moment (reference
// of kvs.get); a query does not.
export async function ensureStillConnected(kv: Readable, { connectionId, generation }: ConnectionOfARun): Promise<void> {
  const live = await liveConnection(kv, connectionId);
  if (live?.generation !== generation) {
    throw new ConnectionGone();
  }
}
