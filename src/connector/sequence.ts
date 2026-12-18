import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { ensureStillConnected, type ConnectionOfARun } from "./connection";
import { digestOf, forEachKey, sequenceKey } from "./keys";
import type { GraphDocument, GraphDocumentContent } from "./map";
import { storedAs } from "./stored";

// What the connector remembers of a document that Teamwork
// Graph accepted: the digest of what was sent, and the number that it was sent with.
const RememberedSchema = z.strictObject({ digest: z.string(), sequence: z.number().int() });

export type Remembered = z.infer<typeof RememberedSchema>;

// One shard as it is stored: the documents whose id falls into it, by their id.
const ShardSchema = z.record(z.string(), RememberedSchema);

// The shards that a sync read, by their key, each by the id of a document.
export type SequenceMemory = Map<string, Map<string, Remembered>>;

export type NumberedDocument = { document: GraphDocument; digest: string };

// Teamwork Graph takes the document with the greater
// number for the newer one. What a document shows also changes without a new stored time (a check
// run that is read before its evidence, another version of the evaluator, the host of the site, a
// try of a work item that is deleted), and two functions do not share a clock. So the number does
// not rest on a clock: a document that changed gets a number above the one that it was last
// accepted with, and a document that did not change keeps its number. The clock and the time of
// the last change can only raise the number, which keeps it near the time and never below the
// last change of the document.
export function numbered(content: GraphDocumentContent, remembered: Remembered | undefined, now: string): NumberedDocument {
  // The mapper builds every document with its fields in one order, so the same content is the
  // same JSON.
  const digest = digestOf(JSON.stringify(content));
  const sequence =
    remembered?.digest === digest
      ? remembered.sequence
      : Math.max(...(remembered === undefined ? [] : [remembered.sequence + 1]), Date.parse(now), Date.parse(content.lastUpdatedAt));
  return { digest, document: { ...content, updateSequenceNumber: sequence } };
}

// One get for each shard that holds a document of the sync. Forge storage answers a get with what
// is stored at that moment (reference of kvs.get), and the lease lets no other run write between
// this read and the writes of the sync (src/connector/lease.ts).
export async function rememberedSequences(kv: Pick<KvLike, "get">, connectionId: string, documentIds: readonly string[]): Promise<SequenceMemory> {
  const memory: SequenceMemory = new Map();
  await forEachKey([...new Set(documentIds.map((id) => sequenceKey(connectionId, id)))], async (key) => {
    const stored = await kv.get(key);
    memory.set(key, new Map(stored === undefined ? [] : Object.entries(storedAs(ShardSchema, key, stored))));
  });
  return memory;
}

export function rememberedOf(memory: SequenceMemory, connectionId: string, documentId: string): Remembered | undefined {
  return memory.get(sequenceKey(connectionId, documentId))?.get(documentId);
}

// Only what Teamwork Graph accepted is remembered, after its batch. A shard in
// which nothing changed is not written, so a sync of documents that did not change writes
// nothing. Before every write the connection is read again (review of e461949, M5): a write whose
// read came before a DELETED still lands, and leaves one shard that the next DELETED deletes.
export async function rememberAccepted(kv: Pick<KvLike, "get" | "set">, connection: ConnectionOfARun, memory: SequenceMemory, accepted: readonly NumberedDocument[]): Promise<void> {
  const changed = new Set<string>();
  for (const { document, digest } of accepted) {
    const key = sequenceKey(connection.connectionId, document.id);
    const shard = memory.get(key) ?? new Map<string, Remembered>();
    const before = shard.get(document.id);
    if (before?.digest !== digest || before.sequence !== document.updateSequenceNumber) {
      shard.set(document.id, { digest, sequence: document.updateSequenceNumber });
      memory.set(key, shard);
      changed.add(key);
    }
  }
  for (const key of changed) {
    await ensureStillConnected(kv, connection);
    await kv.set(key, Object.fromEntries(memory.get(key) ?? []));
  }
}
