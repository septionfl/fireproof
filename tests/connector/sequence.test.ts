import fc from "fast-check";
import { expect, test } from "vitest";

import { ConnectionGone } from "../../src/connector/connection";
import type { GraphDocumentContent } from "../../src/connector/map";
import { numbered, rememberAccepted, rememberedOf, rememberedSequences, type NumberedDocument } from "../../src/connector/sequence";
import { connectionKeyOf, sequenceKeyOf, sha256, tombstoneKeyOf } from "../helpers/connector-keys";
import { fakeKv } from "../helpers/fake-kv";
import { observedKv } from "../helpers/observed-kv";

// 1797552000000 in milliseconds.
const MIDNIGHT = "2026-12-18T00:00:00.000Z";
const FIVE_PAST = "2026-12-18T00:05:00.000Z";
const FIVE_TO = "2026-12-17T23:55:00.000Z";
const IMPORTED = "2026-12-10T01:00:00.000Z";

const GENERATION = "00000000-0000-4000-9000-000000000001";
const CONNECTION = { connectionId: "connection-1", generation: GENERATION };

// A document as the mapper gives it, without its number. verdict is what changes in the examples.
function content(verdict: string, lastUpdatedAt = IMPORTED, id = "10000-f_000"): GraphDocumentContent {
  return {
    schemaVersion: "1.0",
    id,
    displayName: `ContextGuard: Who requested the medication — ${verdict}`,
    url: "https://example.atlassian.net",
    createdAt: IMPORTED,
    lastUpdatedAt,
    permissions: [{ accessControls: [{ principals: [{ type: "EVERYONE" }] }] }],
    "atlassian:document": { type: { category: "DOCUMENT", mimeType: "text/plain" }, content: { mimeType: "text/plain", text: `Verdict: ${verdict}` } },
  };
}

function numberOf(sent: NumberedDocument): number {
  return sent.document.updateSequenceNumber;
}

function asRemembered(sent: NumberedDocument): { digest: string; sequence: number } {
  return { digest: sent.digest, sequence: numberOf(sent) };
}

// The number of a document that changed is the greatest of the number before
// it plus one, the clock and the time of its last change. A document that was never sent has no
// number before it.
test("a document that was never sent gets the start of the sync as its number", () => {
  expect(numberOf(numbered(content("Confirmed conflict"), undefined, MIDNIGHT))).toBe(1797552000000);
});

test("a document that was never sent and whose last change is ahead of the clock gets the time of that change", () => {
  expect(numberOf(numbered(content("Confirmed conflict", "2026-12-18T00:00:05.000Z"), undefined, MIDNIGHT))).toBe(1797552005000);
});

test("a numbered document is its content and its number, and nothing else", () => {
  const given = content("Confirmed conflict");

  expect(numbered(given, undefined, MIDNIGHT).document).toEqual({ ...given, updateSequenceNumber: 1797552000000 });
});

// The digest is of the document as the allowlist of the mapper leaves it.
test("the digest of a document is the SHA-256 of its content as JSON", () => {
  const given = content("Confirmed conflict");

  expect(numbered(given, undefined, MIDNIGHT).digest).toBe(sha256(JSON.stringify(given)));
  expect(numbered(structuredClone(given), undefined, FIVE_PAST).digest).toBe(numbered(given, undefined, MIDNIGHT).digest);
  expect(numbered(content("Insufficient context"), undefined, MIDNIGHT).digest).not.toBe(numbered(given, undefined, MIDNIGHT).digest);
});

test.each([
  { clock: "later", at: FIVE_PAST },
  { clock: "the same", at: MIDNIGHT },
  { clock: "earlier", at: FIVE_TO },
])("a document that did not change keeps its number when the clock of the next sync is $clock", ({ at }) => {
  const first = numbered(content("Confirmed conflict"), undefined, MIDNIGHT);

  expect(numberOf(numbered(content("Confirmed conflict"), asRemembered(first), at))).toBe(1797552000000);
});

// Review of e461949, M1: two syncs can read the same clock, and the clock of one function can be
// behind that of another.
test.each([
  { what: "the clock of the next sync is later", at: FIVE_PAST, lastUpdatedAt: IMPORTED, number: 1797552300000 },
  { what: "the clock did not move", at: MIDNIGHT, lastUpdatedAt: IMPORTED, number: 1797552000001 },
  { what: "the clock is behind", at: FIVE_TO, lastUpdatedAt: IMPORTED, number: 1797552000001 },
  { what: "its last change is ahead of the clock and of its number", at: FIVE_PAST, lastUpdatedAt: "2026-12-18T00:06:00.000Z", number: 1797552360000 },
])("a document that changed gets a greater number when $what", ({ at, lastUpdatedAt, number }) => {
  const first = numbered(content("Revalidation required"), undefined, MIDNIGHT);

  expect(numberOf(numbered(content("Confirmed conflict", lastUpdatedAt), asRemembered(first), at))).toBe(number);
});

const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }).map((milliseconds) => new Date(milliseconds).toISOString());
const verdictText = fc.constantFrom("Evidence retained", "Selected check passed", "Revalidation required", "Confirmed conflict", "Insufficient context", "Out of scope");

// Review of e461949, M1: the property of the earlier version held only while no stored time was
// ahead of the clock of the first sync. This one has no such condition: the clocks and the stored
// times are any instants, in any order.
test("whatever the clocks and the stored times are, a document that changed gets a greater number and one that did not keeps its own", () => {
  fc.assert(
    fc.property(verdictText, verdictText, instant, instant, instant, instant, (verdictBefore, verdictAfter, changedBefore, changedAfter, firstClock, secondClock) => {
      const first = numbered(content(verdictBefore, changedBefore), undefined, firstClock);
      const second = numbered(content(verdictAfter, changedAfter), asRemembered(first), secondClock);
      if (verdictBefore === verdictAfter && changedBefore === changedAfter) {
        expect(numberOf(second)).toBe(numberOf(first));
      } else {
        expect(numberOf(second)).toBeGreaterThan(numberOf(first));
      }
    }),
    { numRuns: 300 },
  );
});

// A storage with connection-1 stored, as after Connect.
function connectedStorage(): Map<string, unknown> {
  return new Map<string, unknown>([[connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: "00000000-0000-4000-8000-000000000001", generation: GENERATION }]]);
}

// One record for each connection, in shards so that it stays below the
// limit of a value of Forge storage. The shard of a document is the first hex digit of the
// SHA-256 of its id.
test("the numbers of accepted documents are stored in the shard of each document, by the id of the document", async () => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);
  const one = numbered(content("Confirmed conflict", IMPORTED, "10000-f_000"), undefined, MIDNIGHT);
  const other = numbered(content("Confirmed conflict", IMPORTED, "10000-f_001"), undefined, MIDNIGHT);
  expect(sequenceKeyOf("connection-1", "10000-f_000")).toBe(`v1:twg:sequence:${sha256("connection-1")}:${sha256("10000-f_000").slice(0, 1)}`);
  expect(sequenceKeyOf("connection-1", "10000-f_000")).not.toBe(sequenceKeyOf("connection-1", "10000-f_001"));

  await rememberAccepted(kv, CONNECTION, await rememberedSequences(kv, "connection-1", ["10000-f_000", "10000-f_001"]), [one, other]);

  expect(stored.get(sequenceKeyOf("connection-1", "10000-f_000"))).toEqual({ "10000-f_000": { digest: one.digest, sequence: 1797552000000 } });
  expect(stored.get(sequenceKeyOf("connection-1", "10000-f_001"))).toEqual({ "10000-f_001": { digest: other.digest, sequence: 1797552000000 } });
});

test("what one sync remembered is what the next sync reads", async () => {
  const kv = fakeKv(connectedStorage());
  const sent = numbered(content("Confirmed conflict"), undefined, MIDNIGHT);
  await rememberAccepted(kv, CONNECTION, await rememberedSequences(kv, "connection-1", ["10000-f_000"]), [sent]);

  const memory = await rememberedSequences(kv, "connection-1", ["10000-f_000", "10000-f_001"]);

  expect(rememberedOf(memory, "connection-1", "10000-f_000")).toEqual({ digest: sent.digest, sequence: 1797552000000 });
  expect(rememberedOf(memory, "connection-1", "10000-f_001")).toBeUndefined();
});

test("a document that is remembered beside others of its shard leaves the others", async () => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);
  const key = sequenceKeyOf("connection-1", "10000-f_000");
  await kv.set(key, { "synthetic-other-document": { digest: "synthetic-digest", sequence: 7 } });
  const sent = numbered(content("Confirmed conflict"), undefined, MIDNIGHT);

  await rememberAccepted(kv, CONNECTION, await rememberedSequences(kv, "connection-1", ["10000-f_000"]), [sent]);

  expect(stored.get(key)).toEqual({ "synthetic-other-document": { digest: "synthetic-digest", sequence: 7 }, "10000-f_000": { digest: sent.digest, sequence: 1797552000000 } });
});

// The record is read with a get, which Forge storage answers with what is stored at that moment.
test("only the shards of the documents of the sync are read, each with one get", async () => {
  const observed = observedKv(fakeKv(connectedStorage()));

  await rememberedSequences(observed.kv, "connection-1", ["10000-f_000", "10000-f_001", "10000-f_000"]);

  expect([...observed.gets].sort()).toEqual([sequenceKeyOf("connection-1", "10000-f_000"), sequenceKeyOf("connection-1", "10000-f_001")].sort());
});

test("a shard in which nothing changed is not written", async () => {
  const kv = fakeKv(connectedStorage());
  const sent = numbered(content("Confirmed conflict"), undefined, MIDNIGHT);
  await rememberAccepted(kv, CONNECTION, await rememberedSequences(kv, "connection-1", ["10000-f_000"]), [sent]);
  const observed = observedKv(kv);
  const memory = await rememberedSequences(observed.kv, "connection-1", ["10000-f_000"]);

  await rememberAccepted(observed.kv, CONNECTION, memory, [numbered(content("Confirmed conflict"), rememberedOf(memory, "connection-1", "10000-f_000"), FIVE_PAST)]);

  expect(observed.sets).toEqual([]);
});

// The generation is read again before every write of state.
test("the tombstone and the record of the connection are read before every write of a shard", async () => {
  const observed = observedKv(fakeKv(connectedStorage()));
  const memory = await rememberedSequences(observed.kv, "connection-1", ["10000-f_000", "10000-f_001"]);
  const sent = ["10000-f_000", "10000-f_001"].map((id) => numbered(content("Confirmed conflict", IMPORTED, id), undefined, MIDNIGHT));
  observed.gets.length = 0;

  await rememberAccepted(observed.kv, CONNECTION, memory, sent);

  expect(observed.sets).toHaveLength(2);
  expect(observed.gets).toEqual([tombstoneKeyOf("connection-1"), connectionKeyOf("connection-1"), tombstoneKeyOf("connection-1"), connectionKeyOf("connection-1")]);
});

test.each([
  { what: "has a tombstone", change: (kv: ReturnType<typeof fakeKv>) => kv.set(tombstoneKeyOf("connection-1"), true) },
  { what: "is not stored", change: (kv: ReturnType<typeof fakeKv>) => kv.delete(connectionKeyOf("connection-1")) },
  {
    what: "is stored with another generation",
    change: (kv: ReturnType<typeof fakeKv>) => kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: "00000000-0000-4000-8000-000000000001", generation: "00000000-0000-4000-9000-000000000002" }),
  },
])("no shard is written for a connection that $what", async ({ change }) => {
  const stored = connectedStorage();
  const kv = fakeKv(stored);
  const memory = await rememberedSequences(kv, "connection-1", ["10000-f_000"]);
  await change(kv);

  await expect(rememberAccepted(kv, CONNECTION, memory, [numbered(content("Confirmed conflict"), undefined, MIDNIGHT)])).rejects.toBeInstanceOf(ConnectionGone);

  expect([...stored.keys()].filter((key) => key.startsWith("v1:twg:sequence:"))).toEqual([]);
});

test("a stored shard that is not what the connector writes fails the read with its key", async () => {
  const kv = fakeKv(connectedStorage());
  const key = sequenceKeyOf("connection-1", "10000-f_000");
  await kv.set(key, { "10000-f_000": { digest: "synthetic-digest", sequence: "not a number" } });

  await expect(rememberedSequences(kv, "connection-1", ["10000-f_000"])).rejects.toMatchObject({ name: "ConnectorStateUnreadable", key });
});

test("the numbers of one connection are not those of another", async () => {
  const kv = fakeKv(connectedStorage());
  await rememberAccepted(kv, CONNECTION, await rememberedSequences(kv, "connection-1", ["10000-f_000"]), [numbered(content("Confirmed conflict"), undefined, MIDNIGHT)]);

  const ofAnother = await rememberedSequences(kv, "connection-10", ["10000-f_000"]);

  expect(rememberedOf(ofAnother, "connection-10", "10000-f_000")).toBeUndefined();
});
