import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { ensureStillConnected, type ConnectionOfARun } from "./connection";
import { forEachKey, runSequenceKey, sequenceShardKeysOfVersion5 } from "./keys";
import type { GraphDocumentContent } from "./map";
import { storedAs } from "./stored";

// The number of the last run of a
// connection that stored one.
// shardsChecked marks a record whose run read the shards of 5.0.0. Development 5.2.0 (796b835)
// stored the record without it, and read no shard.
const RunSequenceSchema = z.union([z.strictObject({ lastRunSequence: z.number().int(), shardsChecked: z.literal(true) }), z.strictObject({ lastRunSequence: z.number().int() })]);

// Teamwork Graph takes the document with the greater number for the newer one. What a document
// shows also changes without a new stored time (a check run that is read before its evidence,
// another version of the evaluator, the host of the site), and the clocks of two functions are not
// the same clock. So every run sends every document with one number, which is above the number of
// every run before: a document that Teamwork Graph may hold from an earlier run is replaced by the
// document of this run, whatever its content and whatever any clock says. The clock and the last
// change of a finding can only raise the number, which keeps it near the time and never below the
// last stored change of a document.
export function sequenceOfTheRun(startedAt: string, contents: readonly GraphDocumentContent[], lastRunSequence: number | undefined): number {
  const fromTheTimes = contents.reduce((greatest, content) => Math.max(greatest, Date.parse(content.lastUpdatedAt)), Date.parse(startedAt));
  return lastRunSequence === undefined ? fromTheTimes : Math.max(fromTheTimes, lastRunSequence + 1);
}

// Development 5.0.0 (7a9eef4) kept, for each document, the digest of what it sent and the number
// that it gave, in 16 shards of the connection (src/connector/keys.ts).
const ShardOfVersion5Schema = z.record(z.string(), z.strictObject({ digest: z.string(), sequence: z.number().int() }));

// A connection that 5.0.0 synced has
// documents in Teamwork Graph with the numbers in these shards. The greatest of them is the number
// of a run before.
async function greatestSequenceOfVersion5(kv: Pick<KvLike, "get">, connectionId: string): Promise<number | undefined> {
  let greatest: number | undefined;
  await forEachKey(sequenceShardKeysOfVersion5(connectionId), async (key) => {
    const stored = await kv.get(key);
    if (stored === undefined) {
      return;
    }
    for (const { sequence } of Object.values(storedAs(ShardOfVersion5Schema, key, stored))) {
      greatest = Math.max(greatest ?? sequence, sequence);
    }
  });
  return greatest;
}

// The number is stored before the first batch, so the next run counts up from
// every number that Teamwork Graph may have taken, also when this run ends after Teamwork Graph
// answered and before anything else was stored. A run whose number could not be stored throws,
// and has sent nothing. The lease lets no other run of the connection write between the read and
// the write (src/connector/lease.ts), and the connection is read again before the write (review
// of e461949, M5). The record is not of one generation: a connection that is created again keeps
// the documents that Teamwork Graph holds, so its numbers count up from them. The
// shards of 5.0.0 are read until a record with the mark is stored, which is once.
export async function reserveSequenceOfTheRun(kv: Pick<KvLike, "get" | "set">, connection: ConnectionOfARun, contents: readonly GraphDocumentContent[], startedAt: string): Promise<number> {
  const key = runSequenceKey(connection.connectionId);
  const stored = await kv.get(key);
  const record = stored === undefined ? undefined : storedAs(RunSequenceSchema, key, stored);
  const last = record !== undefined && "shardsChecked" in record ? record.lastRunSequence : greaterOf(record?.lastRunSequence, await greatestSequenceOfVersion5(kv, connection.connectionId));
  const sequence = sequenceOfTheRun(startedAt, contents, last);
  await ensureStillConnected(kv, connection);
  await kv.set(key, { lastRunSequence: sequence, shardsChecked: true });
  return sequence;
}

function greaterOf(one: number | undefined, other: number | undefined): number | undefined {
  if (one === undefined) {
    return other;
  }
  return other === undefined ? one : Math.max(one, other);
}
