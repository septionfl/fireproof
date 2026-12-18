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
const ConnectionSchema = z.strictObject({ connectionId: z.string(), taskId: z.string().regex(UUID), generation: z.string() });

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

type Readable = Pick<KvLike, "get">;

export async function storedConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  const key = connectionKey(connectionId);
  const stored = await kv.get(key);
  return stored === undefined ? undefined : storedAs(ConnectionSchema, key, stored);
}

// The connection as it is stored, unless it has a tombstone. DELETED writes the
// tombstone before it deletes anything, so from that write on the connection is gone for every
// reader, also when DELETED gets no further. The tombstone is read first: a connection that is
// deleted and created again between the two reads is then read with its new generation.
export async function liveConnection(kv: Readable, connectionId: string): Promise<Connection | undefined> {
  if ((await kv.get(tombstoneKey(connectionId))) !== undefined) {
    return undefined;
  }
  return storedConnection(kv, connectionId);
}

// Both reads are a get, which Forge storage answers with what is stored at that moment (reference
// of kvs.get); a query does not.
export async function ensureStillConnected(kv: Readable, { connectionId, generation }: ConnectionOfARun): Promise<void> {
  const live = await liveConnection(kv, connectionId);
  if (live?.generation !== generation) {
    throw new ConnectionGone();
  }
}
