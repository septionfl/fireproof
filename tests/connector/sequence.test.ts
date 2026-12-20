import fc from "fast-check";
import { expect, test } from "vitest";

import { ConnectionGone } from "../../src/connector/connection";
import type { GraphDocumentContent } from "../../src/connector/map";
import { reserveSequenceOfTheRun, sequenceOfTheRun } from "../../src/connector/sequence";
import { connectionKeyOf, runSequenceKeyOf, shardKeyOfVersion5Of, shardKeysOfVersion5Of, tombstoneKeyOf } from "../helpers/connector-keys";
import { fakeKv } from "../helpers/fake-kv";
import { observedKv } from "../helpers/observed-kv";

// 1797552000000 in milliseconds.
const MIDNIGHT = "2026-12-18T00:00:00.000Z";
const FIVE_PAST = "2026-12-18T00:05:00.000Z";
const FIVE_TO = "2026-12-17T23:55:00.000Z";
const IMPORTED = "2026-12-10T01:00:00.000Z";

const GENERATION = "00000000-0000-4000-9000-000000000001";
const CONNECTION = { connectionId: "connection-1", generation: GENERATION };

// A document as the mapper gives it, without its number.
function content(lastUpdatedAt = IMPORTED, id = "10000-f_000"): GraphDocumentContent {
  return {
    schemaVersion: "1.0",
    id,
    displayName: "ContextGuard: Who requested the medication — Confirmed conflict",
    url: "https://example.atlassian.net",
    createdAt: IMPORTED,
    lastUpdatedAt,
    permissions: [{ accessControls: [{ principals: [{ type: "EVERYONE" }] }] }],
    "atlassian:document": { type: { category: "DOCUMENT", mimeType: "text/plain" }, content: { mimeType: "text/plain", text: "Verdict: Confirmed conflict" } },
  };
}

// The number of a run is the greatest of
// the start of the run, the last change of every document of the run, and the number of the run
// before plus one.
test.each([
  { what: "the start of the run, when no run stored a number and every change is before it", at: MIDNIGHT, changes: [IMPORTED], last: undefined, number: 1797552000000 },
  { what: "the latest last change of a document, when it is ahead of the clock", at: MIDNIGHT, changes: [IMPORTED, "2026-12-18T00:00:05.000Z", "2026-12-18T00:00:02.000Z"], last: undefined, number: 1797552005000 },
  { what: "the start of the run, when it is later than the number of the run before", at: FIVE_PAST, changes: [IMPORTED], last: 1797552000000, number: 1797552300000 },
  { what: "the number of the run before plus one, when the clock did not move", at: MIDNIGHT, changes: [IMPORTED], last: 1797552000000, number: 1797552000001 },
  { what: "the number of the run before plus one, when the clock is behind", at: FIVE_TO, changes: [IMPORTED], last: 1797552000000, number: 1797552000001 },
])("the number of a run is $what", ({ at, changes, last, number }) => {
  expect(sequenceOfTheRun(at, changes.map((change, index) => content(change, `10000-f_${String(index)}`)), last)).toBe(number);
});

const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }).map((milliseconds) => new Date(milliseconds).toISOString());

// Whatever the clocks of the runs and the stored times of the findings are, and in
// whatever order they come, every run has a greater number than the run before, and no document
// gets a number below its last change.
test("whatever the clocks and the stored times are, every run has a greater number than the run before, and not below any last change", () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(instant, fc.array(instant, { minLength: 1, maxLength: 4 })), { minLength: 2, maxLength: 6 }), (runs) => {
      let last: number | undefined;
      for (const [startedAt, changes] of runs) {
        const number = sequenceOfTheRun(
          startedAt,
          changes.map((change) => content(change)),
          last,
        );
        expect(number).toBeGreaterThan(last ?? Number.NEGATIVE_INFINITY);
        expect(number).toBeGreaterThanOrEqual(Math.max(Date.parse(startedAt), ...changes.map((change) => Date.parse(change))));
        last = number;
      }
    }),
    { numRuns: 300 },
  );
});

// A storage with connection-1 stored, as after Connect.
function connectedStorage(): Map<string, unknown> {
  return new Map<string, unknown>([[connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: "00000000-0000-4000-8000-000000000001", generation: GENERATION, createdAt: 1797552000000, tombstonesSeen: 0 }]]);
}

test("the number of a run is stored in one record of its connection, and the next run counts up from it", async () => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);

  expect(await reserveSequenceOfTheRun(kv, CONNECTION, [content()], MIDNIGHT)).toBe(1797552000000);
  expect(stored.get(runSequenceKeyOf("connection-1"))).toEqual({ lastRunSequence: 1797552000000, shardsChecked: true });
  expect(await reserveSequenceOfTheRun(kv, CONNECTION, [content()], FIVE_TO)).toBe(1797552000001);

  expect(stored.get(runSequenceKeyOf("connection-1"))).toEqual({ lastRunSequence: 1797552000001, shardsChecked: true });
});

// The record is read with a get, and the connection is read again before the
// write (review of e461949, M5). While no record is stored, the 16 shards of
// development 5.0.0 are read too.
test("the record is read with a get, and the record of the connection and the place of its next tombstone are read before it is written", async () => {
  const observed = observedKv(fakeKv(connectedStorage()));

  await reserveSequenceOfTheRun(observed.kv, CONNECTION, [content()], MIDNIGHT);

  expect(observed.gets).toEqual([runSequenceKeyOf("connection-1"), ...shardKeysOfVersion5Of("connection-1"), connectionKeyOf("connection-1"), tombstoneKeyOf("connection-1")]);
  expect(observed.sets).toEqual([runSequenceKeyOf("connection-1")]);
});

// The shards are read once, by the first run that stores a record with the mark
// that they were read.
test("once a record with the mark of the shards is stored, the shards of 5.0.0 are not read", async () => {
  const stored = connectedStorage();
  stored.set(runSequenceKeyOf("connection-1"), { lastRunSequence: 1797552000000, shardsChecked: true });
  const observed = observedKv(fakeKv(stored));

  await reserveSequenceOfTheRun(observed.kv, CONNECTION, [content()], MIDNIGHT);

  expect(observed.gets).toEqual([runSequenceKeyOf("connection-1"), connectionKeyOf("connection-1"), tombstoneKeyOf("connection-1")]);
});

// What development 5.0.0 stored for these documents: for each the digest of what it sent and the
// number that it gave, in the shard of the document.
function shardsOfVersion5(connectionId: string, numbers: Record<string, number>): Map<string, unknown> {
  const shards = new Map<string, Record<string, { digest: string; sequence: number }>>();
  for (const [documentId, sequence] of Object.entries(numbers)) {
    const key = shardKeyOfVersion5Of(connectionId, documentId);
    shards.set(key, { ...shards.get(key), [documentId]: { digest: `digest of ${documentId}`, sequence } });
  }
  return shards;
}

// Review of 796b835, Minor 1 (new): development 5.0.0 sent documents with numbers that it kept
// per document, and the first run of a later version stored no record yet. In 796b835 that run
// could send a document with the number that 5.0.0 had sent it with, and Teamwork Graph kept the
// document of 5.0.0. While no record is stored, the greatest number
// in the shards of 5.0.0 is the number of the run before.
test("the first run after development 5.0.0 has a number above every number in the shards of that version", async () => {
  const stored = new Map([
    ...connectedStorage(),
    ...shardsOfVersion5("connection-1", { "10000-f_001": 1797552000000, "10000-f_002": 1797552010000, "10001-f_003": 1797552004000, "10001-f_004": 1797552009000 }),
    ...shardsOfVersion5("connection-2", { "10000-f_001": 1797559999999 }),
  ]);
  const kv = fakeKv(stored);

  expect(await reserveSequenceOfTheRun(kv, CONNECTION, [content("2026-12-18T00:00:10.000Z")], "2026-12-18T00:00:09.000Z")).toBe(1797552010001);

  expect(stored.get(runSequenceKeyOf("connection-1"))).toEqual({ lastRunSequence: 1797552010001, shardsChecked: true });
});

// Review of 8bb186e, Minor 3 (new): development 5.2.0 (796b835) stored a record of its runs and
// read no shard of 5.0.0. Its clock can have been behind, so its record can hold a number below
// the greatest of 5.0.0, and in 8bb186e the next run counted up from the record only.
// A record without the mark has the shards read once, and the greater of the two
// counts; the record is then stored with the mark.
test.each([
  { what: "the greatest number of the shards, when the record of 5.2.0 is below it", recordOf52: 1797552005000, number: 1797552012001 },
  { what: "the number of the record of 5.2.0, when it is above the shards", recordOf52: 1797552020000, number: 1797552020001 },
])("the first run after 5.0.0 and then 5.2.0 counts up from $what, and marks the record", async ({ recordOf52, number }) => {
  const stored = new Map([...connectedStorage(), ...shardsOfVersion5("connection-1", { "10000-f_001": 1797552012000, "10000-f_002": 1797552000000 })]);
  stored.set(runSequenceKeyOf("connection-1"), { lastRunSequence: recordOf52 });
  const kv = fakeKv(stored);

  expect(await reserveSequenceOfTheRun(kv, CONNECTION, [content()], "2026-12-18T00:00:07.000Z")).toBe(number);

  expect(stored.get(runSequenceKeyOf("connection-1"))).toEqual({ lastRunSequence: number, shardsChecked: true });
});

test("a shard of 5.0.0 that is not what that version wrote fails the run with its key before anything is stored", async () => {
  const stored = connectedStorage();
  const key = shardKeyOfVersion5Of("connection-1", "10000-f_001");
  stored.set(key, { "10000-f_001": { sequence: 1797552000000 } });
  const kv = fakeKv(stored);

  await expect(reserveSequenceOfTheRun(kv, CONNECTION, [content()], MIDNIGHT)).rejects.toMatchObject({ name: "ConnectorStateUnreadable", key });

  expect(stored.has(runSequenceKeyOf("connection-1"))).toBe(false);
});

test.each([
  { what: "has a tombstone", change: (kv: ReturnType<typeof fakeKv>) => kv.set(tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: 1797552000000 }) },
  { what: "is not stored", change: (kv: ReturnType<typeof fakeKv>) => kv.delete(connectionKeyOf("connection-1")) },
  {
    what: "is stored with another generation",
    change: (kv: ReturnType<typeof fakeKv>) => kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: "00000000-0000-4000-8000-000000000001", generation: "00000000-0000-4000-9000-000000000002", createdAt: 1797552000000, tombstonesSeen: 0 }),
  },
])("no number is stored for a connection that $what", async ({ change }) => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);
  await change(kv);

  await expect(reserveSequenceOfTheRun(kv, CONNECTION, [content()], MIDNIGHT)).rejects.toBeInstanceOf(ConnectionGone);

  expect(stored.has(runSequenceKeyOf("connection-1"))).toBe(false);
});

test.each([
  { what: "a number that is not whole", value: { lastRunSequence: 1797552000000.5 } },
  { what: "a text", value: { lastRunSequence: "1797552000000" } },
  { what: "a field more", value: { lastRunSequence: 1797552000000, generation: GENERATION } },
  { what: "a mark of the shards that is not true", value: { lastRunSequence: 1797552000000, shardsChecked: false } },
])("a stored record with $what is not what the connector writes, and fails the run with its key before anything is stored", async ({ value }) => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);
  await kv.set(runSequenceKeyOf("connection-1"), value);

  await expect(reserveSequenceOfTheRun(kv, CONNECTION, [content()], MIDNIGHT)).rejects.toMatchObject({ name: "ConnectorStateUnreadable", key: runSequenceKeyOf("connection-1") });

  expect(stored.get(runSequenceKeyOf("connection-1"))).toEqual(value);
});

test("the number of one connection is not that of another", async () => {
  const stored = new Map([...connectedStorage(), [connectionKeyOf("connection-10"), { connectionId: "connection-10", taskId: "00000000-0000-4000-8000-000000000002", generation: GENERATION, createdAt: 1797552000000, tombstonesSeen: 0 }]]);
  const kv = fakeKv(stored);
  await reserveSequenceOfTheRun(kv, CONNECTION, [content()], FIVE_PAST);

  expect(await reserveSequenceOfTheRun(kv, { connectionId: "connection-10", generation: GENERATION }, [content()], MIDNIGHT)).toBe(1797552000000);
});
