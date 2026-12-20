import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { ensureStillConnected, type ConnectionOfARun } from "./connection";
import { forEachKey, runSequenceKey, sequenceShardKeysOfVersion5 } from "./keys";
import type { GraphDocumentContent } from "./map";
import { storedAs } from "./stored";

// shardsChecked marks a record whose run read the shards of development 5.0.0. Development 5.2.0
// stored the record without it, and read no shard.
const RunSequenceSchema = z.union([z.strictObject({ lastRunSequence: z.number().int(), shardsChecked: z.literal(true) }), z.strictObject({ lastRunSequence: z.number().int() })]);

// Teamwork Graph takes the document with the greater number for the newer one. What
// a document shows can change without a new stored time (a check read before its evidence, another
// version of the evaluator, the host of the site), and two functions have two clocks. So every run
// sends every document with one number above that of every run before, which replaces whatever
// Teamwork Graph holds. The clock and the latest change only raise it, so it stays near the time
// and never below the last stored change of a document.
export function sequenceOfTheRun(startedAt: string, contents: readonly GraphDocumentContent[], lastRunSequence: number | undefined): number {
  const fromTheTimes = contents.reduce((greatest, content) => Math.max(greatest, Date.parse(content.lastUpdatedAt)), Date.parse(startedAt));
  return lastRunSequence === undefined ? fromTheTimes : Math.max(fromTheTimes, lastRunSequence + 1);
}

// Development 5.0.0 kept a digest and a number for each document in 16 shards (keys.ts).
const ShardOfVersion5Schema = z.record(z.string(), z.strictObject({ digest: z.string(), sequence: z.number().int() }));

// The documents that 5.0.0 sent carry these numbers, so the greatest is that of a run before.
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

// Stored before the first batch, so the next run counts up from every number that Teamwork Graph
// may have taken, also when this run stops right after an answer. A run whose number cannot be
// stored throws, and has sent nothing. The lease keeps other runs out between the read and the
// write. The record outlives a generation: a connection created again keeps its documents in
// Teamwork Graph, so its numbers count up from theirs.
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
