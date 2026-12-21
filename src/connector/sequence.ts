import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { ensureStillConnected, type ConnectionOfARun } from "./connection";
import { runSequenceKey } from "./keys";
import type { GraphDocumentContent } from "./map";
import { storedAs } from "./stored";

// Production 3.0.0 stored the record with shardsChecked: true, which no later version writes or
// needs.
const RunSequenceSchema = z.union([z.strictObject({ lastRunSequence: z.number().int() }), z.strictObject({ lastRunSequence: z.number().int(), shardsChecked: z.literal(true) })]);

// Teamwork Graph treats the document with the greater number as the newer one. A document's content
// can change without a new stored time: a check read before its evidence, another evaluator
// version, the site's host. And two functions have two clocks. So every run sends every document
// with one number above every earlier run's number, which replaces whatever Teamwork Graph holds.
// The clock and the latest change only raise it. So it stays near the time and never below a
// document's last stored change.
export function sequenceOfTheRun(startedAt: string, contents: readonly GraphDocumentContent[], lastRunSequence: number | undefined): number {
  const fromTheTimes = contents.reduce((greatest, content) => Math.max(greatest, Date.parse(content.lastUpdatedAt)), Date.parse(startedAt));
  return lastRunSequence === undefined ? fromTheTimes : Math.max(fromTheTimes, lastRunSequence + 1);
}

// Stored before the first batch, so the next run counts up from every number that Teamwork Graph
// may have taken. That holds even when this run stops right after an answer. A run whose number
// cannot be stored throws, and has sent nothing. The lease keeps other runs out between the read
// and the write. The record outlives a generation. A recreated connection keeps its documents in
// Teamwork Graph, so its numbers count up from theirs.
export async function reserveSequenceOfTheRun(kv: Pick<KvLike, "get" | "set">, connection: ConnectionOfARun, contents: readonly GraphDocumentContent[], startedAt: string): Promise<number> {
  const key = runSequenceKey(connection.connectionId);
  const stored = await kv.get(key);
  const last = stored === undefined ? undefined : storedAs(RunSequenceSchema, key, stored).lastRunSequence;
  const sequence = sequenceOfTheRun(startedAt, contents, last);
  await ensureStillConnected(kv, connection);
  await kv.set(key, { lastRunSequence: sequence });
  return sequence;
}
