import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { StorageError, StoredValueError, openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import {
  ConcurrencyError,
  ImmutableRecordError,
  LimitError,
  RepositoryError,
  UnstorableValueError,
  type Repository,
} from "../../src/app/repository";
import type { EvidenceRecord } from "../../src/app/types";
import { ELEMENT, artifactRevision, assessment, checkRun, evidenceRecord, finding, recorded, specSnapshot } from "../helpers/app-records";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { jsonKv } from "../helpers/json-kv";
import { kvWithSetHook, observedKv } from "../helpers/observed-kv";

// Every key starts with v1:p:{projectId}:g{generation}:, and the generation is kept
// outside that prefix. A project whose generation key was never written is in "initial".
const GENERATION_KEY = "v1:p:10000:generation";
const INITIAL = "v1:p:10000:ginitial:";
const FIRST_RESET = "v1:p:10000:g00000000000000000000000000000001:";

// The two messages of a LimitError.
const LIMIT_REACHED = "Limit reached. Reset demo data to continue.";
const TOO_LARGE = "Too large to store.";

// One call stands for one request: a resolver opens the repository once for each invocation.
function openRequest(kv: KvLike, projectId = "10000"): Promise<Repository> {
  return openKvsRepository(kv, projectId, seqGen());
}

async function expectLimitError(attempt: Promise<unknown>, message: string): Promise<void> {
  const rejection: unknown = await attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", message);
}

test("every record is stored under the key that the plan gives it", async () => {
  const kv = fakeKv();
  const repo = await openRequest(kv);
  await repo.putSpec(specSnapshot("spec-1"));
  await repo.putArtifact(artifactRevision("artifact-1"));
  await repo.putEvidence(evidenceRecord("e_1"));
  await repo.putFinding(finding("f_1"), null);
  await repo.putAssessment(assessment("a_1"), null);
  await repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));

  expect(await kv.get(`${INITIAL}spec:spec-1`)).toEqual(specSnapshot("spec-1"));
  expect(await kv.get(`${INITIAL}artifact:artifact-1`)).toEqual(artifactRevision("artifact-1"));
  expect(await kv.get(`${INITIAL}evidence:e_1`)).toEqual(evidenceRecord("e_1"));
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:1`)).toBe("e_1");
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:head`)).toBe(1);
  expect(await kv.get(`${INITIAL}finding:f_1:r:1`)).toEqual({ ...finding("f_1"), revision: 1 });
  expect(await kv.get(`${INITIAL}finding:f_1:head`)).toBe(1);
  expect(await kv.get(`${INITIAL}log:findings:a_1:1`)).toBe("f_1");
  expect(await kv.get(`${INITIAL}log:findings:a_1:head`)).toBe(1);
  expect(await kv.get(`${INITIAL}assessment:a_1:r:1`)).toEqual({ ...assessment("a_1"), revision: 1 });
  expect(await kv.get(`${INITIAL}assessment:a_1:head`)).toBe(1);
  expect(await kv.get(`${INITIAL}log:assessments:1`)).toBe("a_1");
  expect(await kv.get(`${INITIAL}log:assessments:head`)).toBe(1);
  expect(await kv.get(`${INITIAL}checkruns:f_1:1`)).toEqual(checkRun("2026-12-10T01:00:00.000Z"));
  expect(await kv.get(`${INITIAL}checkruns:f_1:head`)).toBe(1);
});

// Plan refinement 40: each revision has a key of its own and is never written over.
test("a new revision is written beside the earlier one, and the head points at it", async () => {
  const kv = fakeKv();
  const repo = await openRequest(kv);
  const created = await repo.putFinding(finding("f_1"), null);
  const verified = { ...created, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) };
  await repo.putFinding(verified, 1);

  expect(await kv.get(`${INITIAL}finding:f_1:r:1`)).toEqual({ ...finding("f_1"), revision: 1 });
  expect(await kv.get(`${INITIAL}finding:f_1:r:2`)).toEqual({ ...verified, revision: 2 });
  expect(await kv.get(`${INITIAL}finding:f_1:head`)).toBe(2);
  expect(await kv.get(`${INITIAL}log:findings:a_1:2`)).toBeUndefined();
});

test("R01: a writer that is behind cannot put the state back", async () => {
  const kv = fakeKv();
  const writer = await openRequest(kv);
  const first = await writer.putFinding(finding("f_1"), null);
  const second = await writer.putFinding(first, 1);
  const third = await writer.putFinding({ ...second, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) }, 2);
  expect(await kv.get(`${INITIAL}finding:f_1:head`)).toBe(3);

  // A slow writer of revision 1 writes its head last.
  await kv.set(`${INITIAL}finding:f_1:head`, 1);

  const request = await openRequest(kv);
  expect(await request.getFinding("f_1")).toEqual(third);
  await expect(request.putFinding(first, 1)).rejects.toBeInstanceOf(ConcurrencyError);
  expect((await (await openRequest(kv)).getFinding("f_1"))?.revision).toBe(3);
});

test("R02: a revision 1 without a head, as a crash leaves it, is found and can be updated", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}finding:f_1:r:1`, { ...finding("f_1"), revision: 1 });

  const request = await openRequest(kv);
  expect(await request.getFinding("f_1")).toEqual({ ...finding("f_1"), revision: 1 });
  expect((await request.putFinding(finding("f_1"), 1)).revision).toBe(2);
  expect((await (await openRequest(kv)).getFinding("f_1"))?.revision).toBe(2);
});

// V12-13: there is no read repair.
test("reading writes nothing", async () => {
  const store = fakeKv();
  const writer = await openRequest(store);
  await writer.putSpec(specSnapshot("spec-1"));
  await writer.putArtifact(artifactRevision("artifact-1"));
  await writer.putEvidence(evidenceRecord("e_1"));
  const created = await writer.putFinding(finding("f_1"), null);
  await writer.putFinding(created, 1);
  await writer.putAssessment(assessment("a_1"), null);
  await writer.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
  // A head that is behind and a log entry without a record must not be repaired either.
  await store.set(`${INITIAL}finding:f_1:head`, 1);
  await store.set(`${INITIAL}log:findings:a_1:2`, "f_crashed");

  const observed = observedKv(store);
  const reader = await openRequest(observed.kv);
  expect((await reader.getFinding("f_1"))?.revision).toBe(2);
  expect(await reader.listFindings("a_1")).toHaveLength(1);
  expect(await reader.listEvidence("a_1", "order-d")).toHaveLength(1);
  expect(await reader.listAssessments()).toHaveLength(1);
  expect((await reader.getAssessment("a_1"))?.revision).toBe(1);
  expect(await reader.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
  expect(await reader.getArtifact("artifact-1")).toEqual(artifactRevision("artifact-1"));
  expect(await reader.listCheckRuns("f_1")).toHaveLength(1);
  expect(await reader.getFinding("f_missing")).toBeUndefined();
  expect(await reader.listEvidence("a_1", "plan-a")).toEqual([]);

  expect(observed.sets).toEqual([]);
});

test("a log entry without a record, as a crash leaves it, is not listed, and the record can still be created", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}log:findings:a_1:1`, "f_1");

  const request = await openRequest(kv);
  expect(await request.listFindings("a_1")).toEqual([]);
  await request.putFinding(finding("f_1"), null);
  expect(await request.listFindings("a_1")).toEqual([{ ...finding("f_1"), revision: 1 }]);
  // The id is in the log already, so the create takes no second slot.
  expect(await kv.get(`${INITIAL}log:findings:a_1:2`)).toBeUndefined();
  expect(await (await openRequest(kv)).listFindings("a_1")).toHaveLength(1);
});

test("R04: a request that was open before a reset writes into the old generation, which no later request sees", async () => {
  const kv = fakeKv();
  const importing = await openRequest(kv);
  const resetting = await openRequest(kv);
  await importing.putFinding(finding("f_1"), null);

  await resetting.reset();
  await importing.putAssessment(assessment("a_1"), null);

  const later = await openRequest(kv);
  expect(await later.listAssessments()).toEqual([]);
  expect(await later.getAssessment("a_1")).toBeUndefined();
  expect(await later.listFindings("a_1")).toEqual([]);
  expect(await resetting.listAssessments()).toEqual([]);
  // The request that was open still sees what it wrote.
  expect((await importing.getAssessment("a_1"))?.revision).toBe(1);
});

test("D-08: a reset writes the new generation id, later requests work under it, and the old records are not deleted", async () => {
  const kv = fakeKv();
  const repo = await openRequest(kv);
  await repo.putSpec(specSnapshot("spec-1"));
  expect(await kv.get(GENERATION_KEY)).toBeUndefined();

  await repo.reset();

  expect(await kv.get(GENERATION_KEY)).toBe("00000000000000000000000000000001");
  await repo.putSpec(specSnapshot("spec-2"));
  expect(await kv.get(`${FIRST_RESET}spec:spec-2`)).toEqual(specSnapshot("spec-2"));
  expect(await kv.get(`${INITIAL}spec:spec-1`)).toEqual(specSnapshot("spec-1"));

  const later = await openRequest(kv);
  expect(await later.getSpec("spec-2")).toEqual(specSnapshot("spec-2"));
  expect(await later.getSpec("spec-1")).toBeUndefined();
});

test("R06: two first requests at the same time both work in the generation initial and write no generation key", async () => {
  const observed = observedKv(fakeKv());
  const [first, second] = await Promise.all([openRequest(observed.kv), openRequest(observed.kv)]);
  await Promise.all([first.putAssessment(assessment("a_1"), null), second.putAssessment(assessment("a_2"), null)]);

  const later = await openRequest(observed.kv);
  expect((await later.listAssessments()).map((stored) => stored.id).sort()).toEqual(["a_1", "a_2"]);
  expect(observed.sets.filter((key) => key === GENERATION_KEY)).toEqual([]);
  expect(observed.sets.every((key) => key.startsWith(INITIAL))).toBe(true);
});

// The active generation is read once, at the start of the request.
test("a request reads the generation key once", async () => {
  const observed = observedKv(fakeKv());
  const request = await openRequest(observed.kv);
  await request.putFinding(finding("f_1"), null);
  await request.listFindings("a_1");
  await request.putAssessment(assessment("a_1"), null);
  expect(observed.gets.filter((key) => key === GENERATION_KEY)).toHaveLength(1);
});

test("the data of one project is not visible from another project", async () => {
  const kv = fakeKv();
  const ours = await openRequest(kv, "10000");
  await ours.putSpec(specSnapshot("spec-1"));
  await ours.putArtifact(artifactRevision("artifact-1"));
  await ours.putEvidence(evidenceRecord("e_1"));
  await ours.putFinding(finding("f_1"), null);
  await ours.putAssessment(assessment("a_1"), null);
  await ours.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));

  const theirs = await openRequest(kv, "20000");
  expect(await theirs.getSpec("spec-1")).toBeUndefined();
  expect(await theirs.getArtifact("artifact-1")).toBeUndefined();
  expect(await theirs.listEvidence("a_1", "order-d")).toEqual([]);
  expect(await theirs.getFinding("f_1")).toBeUndefined();
  expect(await theirs.listFindings("a_1")).toEqual([]);
  expect(await theirs.listAssessments()).toEqual([]);
  expect(await theirs.listCheckRuns("f_1")).toEqual([]);
  expect((await theirs.putAssessment(assessment("a_1"), null)).revision).toBe(1);
  expect(await kv.get("v1:p:20000:ginitial:assessment:a_1:r:1")).toEqual({ ...assessment("a_1"), revision: 1 });
});

test("a reset in one project leaves another project as it was", async () => {
  const kv = fakeKv();
  const ours = await openRequest(kv, "10000");
  const theirs = await openRequest(kv, "20000");
  await ours.putAssessment(assessment("a_1"), null);
  await theirs.putAssessment(assessment("a_2"), null);

  await ours.reset();

  expect(await (await openRequest(kv, "10000")).listAssessments()).toEqual([]);
  expect((await (await openRequest(kv, "20000")).listAssessments()).map((stored) => stored.id)).toEqual(["a_2"]);
  expect(await kv.get("v1:p:20000:generation")).toBeUndefined();
});

// The frame is what JSON adds around the resource text of an artifact with this hash.
const FRAME_BYTES = Buffer.byteLength(JSON.stringify({ hash: "artifact-1", resource: "" }), "utf8");

test("a value of exactly 230,000 bytes is stored", async () => {
  const repo = await openRequest(fakeKv());
  const resource = "x".repeat(230_000 - FRAME_BYTES);
  await repo.putArtifact({ hash: "artifact-1", resource });
  expect((await repo.getArtifact("artifact-1"))?.resource).toHaveLength(230_000 - FRAME_BYTES);
});

test("a value of 230,001 bytes is too large to store", async () => {
  const kv = fakeKv();
  const repo = await openRequest(kv);
  await expectLimitError(repo.putArtifact({ hash: "artifact-1", resource: "x".repeat(230_001 - FRAME_BYTES) }), TOO_LARGE);
  expect(await kv.get(`${INITIAL}artifact:artifact-1`)).toBeUndefined();
});

// Plan, Global Constraints: sizes are counted in UTF-8 bytes. Each "é" is one character and two bytes.
test("the size of a value is counted in bytes, not in characters", async () => {
  const repo = await openRequest(fakeKv());
  const resource = "é".repeat(115_000);
  expect(JSON.stringify({ hash: "artifact-1", resource }).length).toBeLessThan(230_000);
  await expectLimitError(repo.putArtifact({ hash: "artifact-1", resource }), TOO_LARGE);
});

test("a finding that is too large is refused before its log entry is written", async () => {
  const kv = fakeKv();
  const repo = await openRequest(kv);
  const large = finding("f_1", { artifactName: "x".repeat(230_000) });
  await expectLimitError(repo.putFinding(large, null), TOO_LARGE);
  expect(await kv.get(`${INITIAL}log:findings:a_1:1`)).toBeUndefined();
});

test("R07: an import that crashes after its log entry, five times, leaves the id in the log once, and the next import succeeds", async () => {
  const store = fakeKv();
  let crashesLeft = 5;
  const crashing = kvWithSetHook(store, (key) => {
    if (key === `${INITIAL}assessment:a_1:r:1` && crashesLeft > 0) {
      crashesLeft -= 1;
      return Promise.reject(new Error("synthetic crash"));
    }
    return Promise.resolve();
  });

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const request = await openRequest(crashing);
    // A failure of KVS reaches the caller as the cause of a StorageError.
    await expect(request.putAssessment(assessment("a_1"), null)).rejects.toHaveProperty("cause.message", "synthetic crash");
  }
  expect(await store.get(`${INITIAL}log:assessments:1`)).toBe("a_1");
  expect(await store.get(`${INITIAL}log:assessments:2`)).toBeUndefined();
  expect(await (await openRequest(store)).listAssessments()).toEqual([]);

  const request = await openRequest(crashing);
  expect((await request.putAssessment(assessment("a_1"), null)).revision).toBe(1);
  expect(await store.get(`${INITIAL}log:assessments:2`)).toBeUndefined();
  expect(await (await openRequest(store)).listAssessments()).toHaveLength(1);
});

// One id may be in two slots of a log. Since the earlier fix a writer
// that finds its id in the slot it reached for takes no other slot, so the two slots are written
// here, as an earlier version or a crash could have left them.
test("R07b: an id that is in two slots of a log is listed once and counted once", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}log:assessments:1`, "a_1");
  await kv.set(`${INITIAL}log:assessments:2`, "a_1");
  const repo = await openRequest(kv);
  await repo.putAssessment(assessment("a_1"), null);
  expect(await kv.get(`${INITIAL}log:assessments:3`)).toBeUndefined();

  expect((await repo.listAssessments()).map((stored) => stored.id)).toEqual(["a_1"]);
  for (let count = 2; count <= 10; count += 1) {
    await repo.putAssessment(assessment(`a_${String(count)}`), null);
  }
  expect(await repo.listAssessments()).toHaveLength(10);
  await expectLimitError(repo.putAssessment(assessment("a_11"), null), LIMIT_REACHED);
});

// The limit counts the ids that have a record. An id that a failed import left in the log
// has none, so it is one more record like any other id.
test("an id that a failed import left in the log gets no record once the list is full", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}log:assessments:1`, "a_crashed");
  const repo = await openRequest(kv);
  for (let count = 1; count <= 10; count += 1) {
    await repo.putAssessment(assessment(`a_${String(count)}`), null);
  }
  await expectLimitError(repo.putAssessment(assessment("a_crashed"), null), LIMIT_REACHED);
  expect(await kv.get(`${INITIAL}assessment:a_crashed:r:1`)).toBeUndefined();
  expect(await repo.listAssessments()).toHaveLength(10);
});

// Capacity counts the ids that have a record, and a log has twice as many slots as records.
test("the assessment log takes 20 slots and no more, and slots without a record use up no capacity", async () => {
  const kv = fakeKv();
  for (let slot = 1; slot <= 19; slot += 1) {
    await kv.set(`${INITIAL}log:assessments:${String(slot)}`, `a_crashed-${String(slot)}`);
  }
  const repo = await openRequest(kv);
  expect((await repo.putAssessment(assessment("a_1"), null)).revision).toBe(1);
  expect(await kv.get(`${INITIAL}log:assessments:20`)).toBe("a_1");

  await expectLimitError(repo.putAssessment(assessment("a_2"), null), LIMIT_REACHED);
  expect(await kv.get(`${INITIAL}log:assessments:21`)).toBeUndefined();
  expect((await repo.listAssessments()).map((stored) => stored.id)).toEqual(["a_1"]);
});

// An artifact keeps 10 evidence records, so its log has 20 slots.
test("the evidence log of one artifact takes 20 slots and no more", async () => {
  const kv = fakeKv();
  for (let slot = 1; slot <= 19; slot += 1) {
    await kv.set(`${INITIAL}log:evidence:a_1:order-d:${String(slot)}`, `e_crashed-${String(slot)}`);
  }
  const repo = await openRequest(kv);
  await repo.putEvidence(evidenceRecord("e_1"));
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:20`)).toBe("e_1");

  await expectLimitError(repo.putEvidence(evidenceRecord("e_2")), LIMIT_REACHED);
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:21`)).toBeUndefined();
  expect((await repo.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(["e_1"]);
});

// appendToLog: when the slot is taken, the next one is tried, at most five times.
// That is the first try and five more.
function kvWhereRivalsTakeLogSlots(store: KvLike, rivals: number): KvLike {
  let rivalsLeft = rivals;
  return kvWithSetHook(store, async (key) => {
    if (/:log:assessments:\d+$/.test(key) && rivalsLeft > 0) {
      rivalsLeft -= 1;
      await store.set(key, `a_rival-${String(rivalsLeft)}`);
    }
  });
}

test("a log entry whose slot another request takes first goes to the next free slot", async () => {
  const store = fakeKv();
  const repo = await openRequest(kvWhereRivalsTakeLogSlots(store, 5));
  await repo.putAssessment(assessment("a_1"), null);
  expect(await store.get(`${INITIAL}log:assessments:6`)).toBe("a_1");
  expect(await store.get(`${INITIAL}log:assessments:head`)).toBe(6);
  expect((await (await openRequest(store)).listAssessments()).map((stored) => stored.id)).toEqual(["a_1"]);
});

test("an append that finds six slots in a row taken gives up, and writes no record", async () => {
  const store = fakeKv();
  const repo = await openRequest(kvWhereRivalsTakeLogSlots(store, 6));
  await expect(repo.putAssessment(assessment("a_1"), null)).rejects.toBeInstanceOf(ConcurrencyError);
  expect(await store.get(`${INITIAL}log:assessments:7`)).toBeUndefined();
  expect(await store.get(`${INITIAL}assessment:a_1:r:1`)).toBeUndefined();
});

test("of two requests that write the same next revision, one wins and the other gets a ConcurrencyError", async () => {
  const kv = fakeKv();
  const created = await (await openRequest(kv)).putFinding(finding("f_1"), null);
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([
    first.putFinding({ ...created, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) }, 1),
    second.putFinding({ ...created, recorded: recorded({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" }) }, 1),
  ]);
  const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
  expect(fulfilled).toHaveLength(1);
  expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ConcurrencyError);
  expect(await (await openRequest(kv)).getFinding("f_1")).toEqual(fulfilled[0]?.value);
});

test("two requests that put evidence for one artifact at the same time lose no entry", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  await Promise.all([first.putEvidence(evidenceRecord("e_1")), second.putEvidence(evidenceRecord("e_2"))]);
  expect((await (await openRequest(kv)).listEvidence("a_1", "order-d")).map((record) => record.id).sort()).toEqual(["e_1", "e_2"]);
});

// IMP-07: evidence is addressed by its content, so a check that runs twice at the same time puts
// one id from two requests.
test("two requests that put the same evidence at the same time both get the record that was written first", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const [fromFirst, fromSecond] = await Promise.all([
    first.putEvidence(evidenceRecord("e_1", { createdBy: "synthetic-account-1" })),
    second.putEvidence(evidenceRecord("e_1", { createdBy: "synthetic-account-2" })),
  ]);
  const stored = await kv.get(`${INITIAL}evidence:e_1`);
  expect(fromFirst).toEqual(stored);
  expect(fromSecond).toEqual(stored);
  expect(await (await openRequest(kv)).listEvidence("a_1", "order-d")).toEqual([stored]);
});

test("D-11: within one request a record is read from KVS once, and the next request reads it again", async () => {
  const store = fakeKv();
  await (await openRequest(store)).putSpec(specSnapshot("spec-1"));
  const observed = observedKv(store);
  const readsOfTheSpec = (): number => observed.gets.filter((key) => key === `${INITIAL}spec:spec-1`).length;

  const request = await openRequest(observed.kv);
  expect(await request.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
  expect(await request.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
  expect(readsOfTheSpec()).toBe(1);

  expect(await (await openRequest(observed.kv)).getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
  expect(readsOfTheSpec()).toBe(2);
});

test("D-11: a request does not read back what it has written", async () => {
  const observed = observedKv(fakeKv());
  const request = await openRequest(observed.kv);
  await request.putArtifact(artifactRevision("artifact-1"));
  expect(await request.getArtifact("artifact-1")).toEqual(artifactRevision("artifact-1"));
  expect(observed.gets.filter((key) => key === `${INITIAL}artifact:artifact-1`)).toEqual([]);
});

// Only a value that is there is kept: another request can write a key that was absent.
test("a record that was absent earlier in the request is found once another request has written it", async () => {
  const kv = fakeKv();
  const request = await openRequest(kv);
  expect(await request.getFinding("f_1")).toBeUndefined();
  expect(await request.listEvidence("a_1", "order-d")).toEqual([]);

  const other = await openRequest(kv);
  await other.putFinding(finding("f_1"), null);
  await other.putEvidence(evidenceRecord("e_1"));

  expect((await request.getFinding("f_1"))?.revision).toBe(1);
  expect(await request.listEvidence("a_1", "order-d")).toEqual([evidenceRecord("e_1")]);
});

const EVIDENCE_LOG = `${INITIAL}log:evidence:a_1:order-d`;
const TEN_IDS = Array.from({ length: 10 }, (_, index) => `e_${String(index + 1)}`);

// An artifact keeps 10 evidence records, and its log has 20 slots. Ten writers that
// crashed took the first ten slots, so this log is as long as a log of evidence gets.
async function storeWithAFullEvidenceLog(): Promise<KvLike> {
  const store = fakeKv();
  for (let slot = 1; slot <= 10; slot += 1) {
    await store.set(`${EVIDENCE_LOG}:${String(slot)}`, `e_crashed-${String(slot)}`);
  }
  const writer = await openRequest(store);
  for (const id of TEN_IDS) {
    await writer.putEvidence(evidenceRecord(id));
  }
  return store;
}

function isEvidenceLogSlot(key: string): boolean {
  return key.startsWith(`${EVIDENCE_LOG}:`) && key !== `${EVIDENCE_LOG}:head`;
}

// The slots of a log are read ten at a time. The head says how long the log is, so a log
// of 20 entries costs 21 slot reads: one more shows that the log ends there.
test("D-11: a log of 20 entries is read in groups of ten, with one slot read past its head", async () => {
  const observed = observedKv(await storeWithAFullEvidenceLog(), isEvidenceLogSlot);
  const request = await openRequest(observed.kv);
  expect((await request.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(TEN_IDS);
  expect(observed.mostWatchedGetsAtOnce()).toBe(10);
  expect(observed.gets.filter(isEvidenceLogSlot)).toHaveLength(21);
});

// The head is a hint that a slow or crashed writer can leave behind. Readers go on past it.
test.each([
  { name: "is missing", head: undefined },
  { name: "points at slot 1", head: 1 },
  { name: "points at slot 12", head: 12 },
  { name: "points at slot 19", head: 19 },
])("a log whose head $name is still read to its end, ten slots at a time at most", async ({ head }) => {
  const store = await storeWithAFullEvidenceLog();
  if (head === undefined) {
    await store.delete(`${EVIDENCE_LOG}:head`);
  } else {
    await store.set(`${EVIDENCE_LOG}:head`, head);
  }
  const observed = observedKv(store, isEvidenceLogSlot);
  const request = await openRequest(observed.kv);
  expect((await request.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(TEN_IDS);
  expect(observed.mostWatchedGetsAtOnce()).toBeLessThanOrEqual(10);
  expect(observed.sets).toEqual([]);
});

test("an append to a log whose head is behind or missing goes after the last entry", async () => {
  const kv = fakeKv();
  const writer = await openRequest(kv);
  for (const id of ["e_1", "e_2", "e_3"]) {
    await writer.putEvidence(evidenceRecord(id));
  }
  await writer.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
  await writer.appendCheckRun("f_1", checkRun("2026-12-10T01:10:00.000Z"));
  await kv.set(`${EVIDENCE_LOG}:head`, 1);
  await kv.delete(`${INITIAL}checkruns:f_1:head`);

  const request = await openRequest(kv);
  await request.putEvidence(evidenceRecord("e_4"));
  await request.appendCheckRun("f_1", checkRun("2026-12-10T01:20:00.000Z"));

  expect(await kv.get(`${EVIDENCE_LOG}:4`)).toBe("e_4");
  expect(await kv.get(`${EVIDENCE_LOG}:head`)).toBe(4);
  expect(await kv.get(`${INITIAL}checkruns:f_1:3`)).toEqual(checkRun("2026-12-10T01:20:00.000Z"));
  expect(await kv.get(`${INITIAL}checkruns:f_1:head`)).toBe(3);
});

// A value read from KVS is not trusted until it has passed its schema.
test("a stored value that is not a finding is refused when it is read", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}finding:f_1:r:1`, { id: "f_1", revision: 1 });
  await expect((await openRequest(kv)).getFinding("f_1")).rejects.toBeInstanceOf(StoredValueError);
});

test("a stored finding with a field that a finding does not have is refused when it is read", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}finding:f_1:r:1`, { ...finding("f_1"), revision: 1, trusted: true });
  await expect((await openRequest(kv)).getFinding("f_1")).rejects.toBeInstanceOf(StoredValueError);
});

test("a log slot that holds no id is refused when the list is read", async () => {
  const kv = fakeKv();
  await kv.set(`${INITIAL}log:assessments:1`, { id: "a_1" });
  await expect((await openRequest(kv)).listAssessments()).rejects.toBeInstanceOf(StoredValueError);
});

test("a generation key that holds no string is refused when the repository is opened", async () => {
  const kv = fakeKv();
  await kv.set(GENERATION_KEY, 7);
  await expect(openRequest(kv)).rejects.toBeInstanceOf(StoredValueError);
});

// Two creates of one id for two lists both log the id before either
// writes the record. The create that loses leaves its log entry behind, and the record that the
// entry then points at belongs to the other list.
test("evidence that two requests put under one id for two artifacts at the same time is listed for the artifact of the record only", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([
    first.putEvidence(evidenceRecord("e_1", { artifactName: "order-d" })),
    second.putEvidence(evidenceRecord("e_1", { artifactName: "plan-a" })),
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ImmutableRecordError);
  // This is the case the test is about: the id is in the log of both artifacts.
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:1`)).toBe("e_1");
  expect(await kv.get(`${INITIAL}log:evidence:a_1:plan-a:1`)).toBe("e_1");

  const later = await openRequest(kv);
  expect(await later.listEvidence("a_1", "order-d")).toEqual([evidenceRecord("e_1", { artifactName: "order-d" })]);
  expect(await later.listEvidence("a_1", "plan-a")).toEqual([]);
});

test("a finding that two requests create under one id for two assessments at the same time is listed for the assessment of the record only", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([
    first.putFinding(finding("f_1", { assessmentId: "a_1" }), null),
    second.putFinding(finding("f_1", { assessmentId: "a_2" }), null),
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ConcurrencyError);
  expect(await kv.get(`${INITIAL}log:findings:a_1:1`)).toBe("f_1");
  expect(await kv.get(`${INITIAL}log:findings:a_2:1`)).toBe("f_1");

  const later = await openRequest(kv);
  expect(await later.listFindings("a_1")).toEqual([{ ...finding("f_1", { assessmentId: "a_1" }), revision: 1 }]);
  expect(await later.listFindings("a_2")).toEqual([]);
});

// The limit counts the ids that have a record. A record of another list is no record of this list.
test("a log entry whose evidence belongs to another artifact uses no capacity", async () => {
  const kv = fakeKv();
  await (await openRequest(kv)).putEvidence(evidenceRecord("e_other", { artifactName: "order-d" }));
  await kv.set(`${INITIAL}log:evidence:a_1:plan-a:1`, "e_other");

  const repo = await openRequest(kv);
  for (let count = 1; count <= 10; count += 1) {
    await repo.putEvidence(evidenceRecord(`e_${String(count)}`, { artifactName: "plan-a" }));
  }
  expect(await repo.listEvidence("a_1", "plan-a")).toHaveLength(10);
  await expectLimitError(repo.putEvidence(evidenceRecord("e_11", { artifactName: "plan-a" })), LIMIT_REACHED);
});

test("a log entry whose finding belongs to another assessment uses no capacity", async () => {
  const kv = fakeKv();
  await (await openRequest(kv)).putFinding(finding("f_other", { assessmentId: "a_1" }), null);
  await kv.set(`${INITIAL}log:findings:a_2:1`, "f_other");

  const repo = await openRequest(kv);
  for (let count = 1; count <= 16; count += 1) {
    await repo.putFinding(finding(`f_${String(count)}`, { assessmentId: "a_2" }), null);
  }
  expect(await repo.listFindings("a_2")).toHaveLength(16);
  await expectLimitError(repo.putFinding(finding("f_17", { assessmentId: "a_2" }), null), LIMIT_REACHED);
});

// An operation works in the generation that was active when it
// began, also when the same repository is reset before the operation has written everything.
test("a reset that comes between a new revision and its head leaves both in the old generation", async () => {
  const store = fakeKv();
  const created = await (await openRequest(store)).putFinding(finding("f_1"), null);
  let resetTheRepository = (): Promise<void> => Promise.resolve();
  const repo = await openRequest(
    kvWithSetHook(store, async (key) => {
      if (key === `${INITIAL}finding:f_1:r:2`) {
        await resetTheRepository();
      }
    }),
  );
  resetTheRepository = () => repo.reset();

  const updated = await repo.putFinding(created, 1);

  expect(await store.get(GENERATION_KEY)).toBe("00000000000000000000000000000001");
  expect(await store.get(`${INITIAL}finding:f_1:r:2`)).toEqual(updated);
  expect(await store.get(`${INITIAL}finding:f_1:head`)).toBe(2);
  expect(await store.get(`${FIRST_RESET}finding:f_1:r:2`)).toBeUndefined();
  expect(await store.get(`${FIRST_RESET}finding:f_1:head`)).toBeUndefined();
  // The repository itself went on to the new generation.
  expect(await repo.getFinding("f_1")).toBeUndefined();
});

test("a reset that comes while a finding is being created leaves its log entry, its record and both heads in the old generation", async () => {
  let resetTheRepository = (): Promise<void> => Promise.resolve();
  const observed = observedKv(
    kvWithSetHook(fakeKv(), async (key) => {
      if (key === `${INITIAL}log:findings:a_1:1`) {
        await resetTheRepository();
      }
    }),
  );
  const repo = await openRequest(observed.kv);
  resetTheRepository = () => repo.reset();

  await repo.putFinding(finding("f_1"), null);

  expect(observed.sets).toEqual([
    `${INITIAL}log:findings:a_1:1`,
    GENERATION_KEY,
    `${INITIAL}log:findings:a_1:head`,
    `${INITIAL}finding:f_1:r:1`,
    `${INITIAL}finding:f_1:head`,
  ]);
});

// Two requests that put the same evidence both reach for the same
// slot. The one that comes second finds its own id there, so the id is logged and it needs no
// other slot, also when no other slot is left.
test("two requests that put the same evidence when one slot is left both get the record", async () => {
  const kv = fakeKv();
  for (let slot = 1; slot <= 19; slot += 1) {
    await kv.set(`${EVIDENCE_LOG}:${String(slot)}`, `e_crashed-${String(slot)}`);
  }
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([first.putEvidence(evidenceRecord("e_1")), second.putEvidence(evidenceRecord("e_1"))]);

  expect(outcomes).toEqual([
    { status: "fulfilled", value: evidenceRecord("e_1") },
    { status: "fulfilled", value: evidenceRecord("e_1") },
  ]);
  expect(await kv.get(`${EVIDENCE_LOG}:20`)).toBe("e_1");
  expect(await kv.get(`${EVIDENCE_LOG}:21`)).toBeUndefined();
  expect((await (await openRequest(kv)).listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(["e_1"]);
});

test("two requests that create one assessment at the same time log its id in one slot, and one of them wins", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([first.putAssessment(assessment("a_1"), null), second.putAssessment(assessment("a_1"), null)]);

  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ConcurrencyError);
  expect(await kv.get(`${INITIAL}log:assessments:1`)).toBe("a_1");
  expect(await kv.get(`${INITIAL}log:assessments:2`)).toBeUndefined();
  expect((await (await openRequest(kv)).listAssessments()).map((stored) => stored.id)).toEqual(["a_1"]);
});

// What a put stores is the JSON form of the record,
// and a record whose JSON form could not be read back is refused before anything is written.
const EVIDENCE_WITH_A_FIELD_TOO_MANY = { ...evidenceRecord("e_1"), trusted: true };

const NOT_STORABLE: { name: string; put: (repo: Repository) => Promise<unknown> }[] = [
  { name: "an artifact whose resource is undefined", put: (repo) => repo.putArtifact({ hash: "artifact-1", resource: undefined }) },
  {
    name: "an artifact whose resource holds NaN",
    put: (repo) => repo.putArtifact({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", extension: [{ valueDecimal: Number.NaN }] } }),
  },
  {
    name: "an artifact whose resource holds Infinity",
    put: (repo) =>
      repo.putArtifact({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", extension: [{ valueDecimal: Number.POSITIVE_INFINITY }] } }),
  },
  { name: "evidence whose count is NaN", put: (repo) => repo.putEvidence(evidenceRecord("e_1", { proven: { kind: "EXACT", count: Number.NaN } })) },
  { name: "evidence with a field that evidence does not have", put: (repo) => repo.putEvidence(EVIDENCE_WITH_A_FIELD_TOO_MANY) },
];

test.each(NOT_STORABLE)("$name is refused, and no slot and no record is written", async ({ put }) => {
  const observed = observedKv(jsonKv());
  const repo = await openRequest(observed.kv);
  await expect(put(repo)).rejects.toBeInstanceOf(UnstorableValueError);
  expect(observed.sets).toEqual([]);
});

function exactCountOf(record: EvidenceRecord | undefined): number | undefined {
  return record?.proven.kind === "EXACT" ? record.proven.count : undefined;
}

test("a count of -0 is 0 in what the put gives back, in what the same request reads and in what a later request reads", async () => {
  const kv = jsonKv();
  const request = await openRequest(kv);
  const returned = await request.putEvidence(evidenceRecord("e_1", { proven: { kind: "EXACT", count: -0 } }));
  const [fromCache] = await request.listEvidence("a_1", "order-d");
  const [fromKvs] = await (await openRequest(kv)).listEvidence("a_1", "order-d");
  expect([returned, fromCache, fromKvs].map((record) => Object.is(exactCountOf(record), 0))).toEqual([true, true, true]);
});

test("an optional property that is undefined is in no copy of the record: not in what the put gives back, nor in what either request reads", async () => {
  const kv = jsonKv();
  const request = await openRequest(kv);
  await request.putArtifact({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", status: "active", note: undefined } });
  const returned = await request.putEvidence(
    evidenceRecord("e_1", {
      provenance: { origin: "ADMIN_ATTESTED", approvedBy: undefined, executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
    }),
  );
  const stored = evidenceRecord("e_1", {
    provenance: { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  });
  const later = await openRequest(kv);

  expect(returned).toStrictEqual(stored);
  expect(await request.listEvidence("a_1", "order-d")).toStrictEqual([stored]);
  expect(await later.listEvidence("a_1", "order-d")).toStrictEqual([stored]);
  expect(await request.getArtifact("artifact-1")).toStrictEqual({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", status: "active" } });
  expect(await later.getArtifact("artifact-1")).toStrictEqual({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", status: "active" } });
});

// A value that is read under a key has to be the record of that key.
// The schedule: revision 1 of a finding says that it is revision 27, so an update that trusts the
// record would write revision 28 and leave a gap that no reader crosses.
test("a finding that is stored as revision 1 and says it is revision 27 is refused, and an update writes nothing", async () => {
  const store = fakeKv();
  await store.set(`${INITIAL}finding:f_1:r:1`, { ...finding("f_1"), revision: 27 });
  const observed = observedKv(store);
  const repo = await openRequest(observed.kv);

  await expect(repo.getFinding("f_1")).rejects.toBeInstanceOf(StoredValueError);
  await expect(repo.putFinding(finding("f_1"), 27)).rejects.toBeInstanceOf(StoredValueError);
  expect(observed.sets).toEqual([]);
  expect(await store.get(`${INITIAL}finding:f_1:r:28`)).toBeUndefined();
  expect(await store.get(`${INITIAL}finding:f_1:head`)).toBeUndefined();
});

test.each<{ name: string; key: string; value: unknown; read: (repo: Repository) => Promise<unknown> }>([
  {
    name: "a finding under the key of another finding",
    key: "finding:f_1:r:1",
    value: { ...finding("f_2"), revision: 1 },
    read: (repo) => repo.getFinding("f_1"),
  },
  {
    name: "an assessment under the key of another assessment",
    key: "assessment:a_1:r:1",
    value: { ...assessment("a_2"), revision: 1 },
    read: (repo) => repo.getAssessment("a_1"),
  },
  {
    name: "an assessment under the key of another revision",
    key: "assessment:a_1:r:1",
    value: { ...assessment("a_1"), revision: 2 },
    read: (repo) => repo.getAssessment("a_1"),
  },
  { name: "a spec under the key of another hash", key: "spec:spec-1", value: specSnapshot("spec-2"), read: (repo) => repo.getSpec("spec-1") },
  {
    name: "an artifact under the key of another hash",
    key: "artifact:artifact-1",
    value: artifactRevision("artifact-2"),
    read: (repo) => repo.getArtifact("artifact-1"),
  },
  {
    name: "evidence under the key of another id",
    key: "evidence:e_1",
    value: evidenceRecord("e_2"),
    read: (repo) => repo.putEvidence(evidenceRecord("e_1")),
  },
])("$name is refused when it is read", async ({ key, value, read }) => {
  const kv = fakeKv();
  await kv.set(INITIAL + key, value);
  await expect(read(await openRequest(kv))).rejects.toBeInstanceOf(StoredValueError);
});

// A generation is "initial" or the 32 hexadecimal digits that
// a reset writes, in lower case as randomBytes(16).toString("hex") gives them.
test.each(["g1", "Initial", "0000000000000000000000000000001", "000000000000000000000000000000001", "0000000000000000000000000000000g", "0000000000000000000000000000000A"])(
  "a generation key that holds %j is refused when the repository is opened",
  async (generation) => {
    const kv = fakeKv();
    await kv.set(GENERATION_KEY, generation);
    await expect(openRequest(kv)).rejects.toBeInstanceOf(StoredValueError);
  },
);

// For the one value that a reset writes: a generation id that no later request
// could read would lock the project out of its data, and out of the next reset as well.
test("a reset does not write a generation id that could not be read back", async () => {
  const kv = fakeKv();
  const repo = await openKvsRepository(kv, "10000", () => "0000abcd");
  await repo.putSpec(specSnapshot("spec-1"));

  await expect(repo.reset()).rejects.toBeInstanceOf(UnstorableValueError);
  expect(await kv.get(GENERATION_KEY)).toBeUndefined();
  expect(await repo.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
});

test("a stored spec with an element whose min is greater than its max is refused when it is read", async () => {
  const kv = fakeKv();
  const inverted = specSnapshot("spec-1", {
    elements: [{ id: ELEMENT, min: 2, max: 1, types: ["Reference"], condition: [], sliced: false, otherHash: "other-requester" }],
  });
  await kv.set(`${INITIAL}spec:spec-1`, inverted);
  await expect((await openRequest(kv)).getSpec("spec-1")).rejects.toBeInstanceOf(StoredValueError);
});

// Reads of one key that are under way at the same time share one
// read of KVS, and the end of a log is searched for ten slots at a time, as readLog reads.
test("two reads of one record that are under way at the same time cost one read of KVS", async () => {
  const store = fakeKv();
  await (await openRequest(store)).putSpec(specSnapshot("spec-1"));
  const observed = observedKv(store);
  const request = await openRequest(observed.kv);

  expect(await Promise.all([request.getSpec("spec-1"), request.getSpec("spec-1")])).toEqual([specSnapshot("spec-1"), specSnapshot("spec-1")]);
  expect(observed.gets.filter((key) => key === `${INITIAL}spec:spec-1`)).toHaveLength(1);
});

// A read that was shared says nothing about later: a key that was absent is asked for again.
test("two reads of an absent key at the same time cost one read of KVS, and a later read asks again", async () => {
  const store = fakeKv();
  const observed = observedKv(store);
  const request = await openRequest(observed.kv);
  const readsOfTheSpec = (): number => observed.gets.filter((key) => key === `${INITIAL}spec:spec-1`).length;

  expect(await Promise.all([request.getSpec("spec-1"), request.getSpec("spec-1")])).toEqual([undefined, undefined]);
  expect(readsOfTheSpec()).toBe(1);

  await (await openRequest(store)).putSpec(specSnapshot("spec-1"));
  expect(await request.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
  expect(readsOfTheSpec()).toBe(2);
});

const CHECK_RUN_LOG = `${INITIAL}checkruns:f_1`;

function isCheckRunSlot(key: string): boolean {
  return key.startsWith(`${CHECK_RUN_LOG}:`) && key !== `${CHECK_RUN_LOG}:head`;
}

async function storeWithCheckRuns(count: number): Promise<KvLike> {
  const store = fakeKv();
  const writer = await openRequest(store);
  for (let appended = 0; appended < count; appended += 1) {
    await writer.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
  }
  return store;
}

// One slot after the head shows that the head is right. When that slot is taken the head was
// behind, and the search goes on ten slots at a time: slot 1, then 2 to 11, 12 to 21 and 22 to 31.
test("the end of a log whose head is missing is searched for ten slots at a time", async () => {
  const store = await storeWithCheckRuns(25);
  await store.delete(`${CHECK_RUN_LOG}:head`);
  const observed = observedKv(store, isCheckRunSlot);

  await (await openRequest(observed.kv)).appendCheckRun("f_1", checkRun("2026-12-10T02:00:00.000Z"));

  expect(await store.get(`${CHECK_RUN_LOG}:26`)).toEqual(checkRun("2026-12-10T02:00:00.000Z"));
  expect(await store.get(`${CHECK_RUN_LOG}:head`)).toBe(26);
  expect(observed.mostWatchedGetsAtOnce()).toBe(10);
  expect(observed.gets.filter(isCheckRunSlot)).toHaveLength(31);
});

test("the end of a log whose head is right costs one slot read", async () => {
  const observed = observedKv(await storeWithCheckRuns(3), isCheckRunSlot);

  await (await openRequest(observed.kv)).appendCheckRun("f_1", checkRun("2026-12-10T02:00:00.000Z"));

  expect(observed.gets.filter(isCheckRunSlot)).toEqual([`${CHECK_RUN_LOG}:4`]);
});

// A reset writes the new generation id and does not read the old one, so it does not
// depend on what the generation key holds. openKvsRepository cannot do that: it reads the key
// first. After its write, the reset reads the key once.
test("resetKvsRepository reads nothing before its write, so it works when the generation key cannot be read", async () => {
  const store = fakeKv();
  await (await openRequest(store)).putSpec(specSnapshot("spec-1"));
  await store.set(GENERATION_KEY, 7);
  await expect(openRequest(store)).rejects.toBeInstanceOf(StoredValueError);

  const observed = observedKv(store);
  const getsBeforeTheWrite: string[][] = [];
  const noting = kvWithSetHook(observed.kv, () => {
    getsBeforeTheWrite.push([...observed.gets]);
    return Promise.resolve();
  });
  await resetKvsRepository(noting, "10000", seqGen());

  expect(getsBeforeTheWrite).toEqual([[]]);
  expect(observed.gets).toEqual([GENERATION_KEY]);
  expect(observed.sets).toEqual([GENERATION_KEY]);
  expect(await store.get(GENERATION_KEY)).toBe("00000000000000000000000000000001");
  const later = await openRequest(store);
  expect(await later.getSpec("spec-1")).toBeUndefined();
  await later.putSpec(specSnapshot("spec-2"));
  expect(await store.get(`${FIRST_RESET}spec:spec-2`)).toEqual(specSnapshot("spec-2"));
});

test("resetKvsRepository leaves another project as it was", async () => {
  const kv = fakeKv();
  await (await openRequest(kv, "20000")).putSpec(specSnapshot("spec-1"));

  await resetKvsRepository(kv, "10000", seqGen());

  expect(await kv.get("v1:p:20000:generation")).toBeUndefined();
  expect(await (await openRequest(kv, "20000")).getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
});

// As for a reset through the repository.
test("resetKvsRepository does not write a generation id that could not be read back", async () => {
  const kv = fakeKv();
  await expect(resetKvsRepository(kv, "10000", () => "0000abcd")).rejects.toBeInstanceOf(UnstorableValueError);
  expect(await kv.get(GENERATION_KEY)).toBeUndefined();
});

// For the errors that only the KVS repository gives. The key of a value that cannot
// be read is the whole KVS key, because that is where the value has to be looked at. The other
// keys are the names of the contract.
async function storeWithLogSlotsTaken(slots: number): Promise<KvLike> {
  const kv = fakeKv();
  for (let slot = 1; slot <= slots; slot += 1) {
    await kv.set(`${INITIAL}log:assessments:${String(slot)}`, `a_crashed-${String(slot)}`);
  }
  return kv;
}

const KVS_ERRORS_WITH_THEIR_KEY: { name: string; error: abstract new (...args: never[]) => RepositoryError; key: string; refused: () => Promise<unknown> }[] = [
  {
    name: "a stored value that is no finding",
    error: StoredValueError,
    key: `${INITIAL}finding:f_1:r:1`,
    refused: async () => {
      const kv = fakeKv();
      await kv.set(`${INITIAL}finding:f_1:r:1`, { id: "f_1", revision: 1 });
      return (await openRequest(kv)).getFinding("f_1");
    },
  },
  {
    name: "a finding under the key of another finding",
    error: StoredValueError,
    key: `${INITIAL}finding:f_1:r:1`,
    refused: async () => {
      const kv = fakeKv();
      await kv.set(`${INITIAL}finding:f_1:r:1`, { ...finding("f_2"), revision: 1 });
      return (await openRequest(kv)).getFinding("f_1");
    },
  },
  {
    name: "a generation key that holds no generation",
    error: StoredValueError,
    key: GENERATION_KEY,
    refused: async () => {
      const kv = fakeKv();
      await kv.set(GENERATION_KEY, 7);
      return openRequest(kv);
    },
  },
  {
    name: "an artifact that is too large",
    error: LimitError,
    key: "artifact:artifact-1",
    refused: async () => (await openRequest(fakeKv())).putArtifact({ hash: "artifact-1", resource: "x".repeat(230_001) }),
  },
  {
    name: "a finding that is too large",
    error: LimitError,
    key: "finding:f_1",
    refused: async () => (await openRequest(fakeKv())).putFinding(finding("f_1", { artifactName: "x".repeat(230_000) }), null),
  },
  {
    name: "evidence that is too large",
    error: LimitError,
    key: "evidence:e_1",
    refused: async () => (await openRequest(fakeKv())).putEvidence(evidenceRecord("e_1", { elementId: "x".repeat(230_000) })),
  },
  {
    name: "a check run that is too large",
    error: LimitError,
    key: "checkruns:f_1",
    refused: async () =>
      (await openRequest(fakeKv())).appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z", { evidenceId: "x".repeat(230_000) })),
  },
  {
    name: "a log whose slots are used up",
    error: LimitError,
    key: "log:assessments",
    refused: async () => (await openRequest(await storeWithLogSlotsTaken(20))).putAssessment(assessment("a_1"), null),
  },
  {
    name: "a log that other writers take six slots of in a row",
    error: ConcurrencyError,
    key: "log:assessments",
    refused: async () => (await openRequest(kvWhereRivalsTakeLogSlots(fakeKv(), 6))).putAssessment(assessment("a_1"), null),
  },
  {
    name: "a revision that another request wrote first",
    error: ConcurrencyError,
    key: "finding:f_1",
    refused: async () => {
      const kv = fakeKv();
      const created = await (await openRequest(kv)).putFinding(finding("f_1"), null);
      const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
      return Promise.all([first.putFinding(created, 1), second.putFinding(created, 1)]);
    },
  },
  {
    name: "a reset with an id that is no generation",
    error: UnstorableValueError,
    key: GENERATION_KEY,
    refused: async () => (await openKvsRepository(fakeKv(), "10000", () => "0000abcd")).reset(),
  },
  {
    name: "resetKvsRepository with an id that is no generation",
    error: UnstorableValueError,
    key: GENERATION_KEY,
    refused: () => resetKvsRepository(fakeKv(), "10000", () => "0000abcd"),
  },
];

test.each(KVS_ERRORS_WITH_THEIR_KEY)("the error for $name has the key $key", async ({ refused, error, key }) => {
  const rejection: unknown = await refused().then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
  expect(rejection).toHaveProperty("key", key);
  expect(rejection).toBeInstanceOf(error);
  expect(rejection).toBeInstanceOf(RepositoryError);
});

// Review, finding 6. An error of KVS itself says nothing about the key
// it was for. The repository wraps it in an error of its own that has the key, and keeps the
// first error as the cause.
const OUTAGE = new Error("synthetic outage");

function kvThatFails(inner: KvLike, call: "get" | "set", failingKey: string): KvLike {
  return {
    get: (key) => (call === "get" && key === failingKey ? Promise.reject(OUTAGE) : inner.get(key)),
    set: (key, value, opts) => (call === "set" && key === failingKey ? Promise.reject(OUTAGE) : inner.set(key, value, opts)),
    delete: (key) => inner.delete(key),
  };
}

test.each<{ name: string; call: "get" | "set"; key: string; attempt: (kv: KvLike) => Promise<unknown> }>([
  { name: "the read of the generation", call: "get", key: GENERATION_KEY, attempt: (kv) => openRequest(kv) },
  { name: "the read of a record", call: "get", key: `${INITIAL}spec:spec-1`, attempt: async (kv) => (await openRequest(kv)).getSpec("spec-1") },
  { name: "the read of a log slot", call: "get", key: `${INITIAL}log:assessments:1`, attempt: async (kv) => (await openRequest(kv)).listAssessments() },
  {
    name: "the write of a record",
    call: "set",
    key: `${INITIAL}spec:spec-1`,
    attempt: async (kv) => (await openRequest(kv)).putSpec(specSnapshot("spec-1")),
  },
  {
    name: "the write of a head",
    call: "set",
    key: `${INITIAL}finding:f_1:head`,
    attempt: async (kv) => (await openRequest(kv)).putFinding(finding("f_1"), null),
  },
  { name: "the write of the generation by a reset", call: "set", key: GENERATION_KEY, attempt: async (kv) => (await openRequest(kv)).reset() },
  {
    name: "the write of the generation by resetKvsRepository",
    call: "set",
    key: GENERATION_KEY,
    attempt: (kv) => resetKvsRepository(kv, "10000", seqGen()),
  },
])("a failure of KVS at $name is a StorageError with the key and the cause", async ({ call, key, attempt }) => {
  const rejection: unknown = await attempt(kvThatFails(fakeKv(), call, key)).then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
  expect(rejection).toHaveProperty("key", key);
  expect(rejection).toHaveProperty("cause", OUTAGE);
  expect(rejection).toBeInstanceOf(StorageError);
  expect(rejection).toBeInstanceOf(RepositoryError);
});

// The storage model gives a log two slots for each record that it may
// list, and a write that failed keeps its slot. Whether a create fits is therefore a question of
// the slots too, and it is asked without a write.
async function storeWithEvidenceSlotsTaken(slots: number): Promise<KvLike> {
  const kv = fakeKv();
  for (let slot = 1; slot <= slots; slot += 1) {
    await kv.set(`${EVIDENCE_LOG}:${String(slot)}`, `e_crashed-${String(slot)}`);
  }
  return kv;
}

test("there is no room for an assessment when every slot of the log is taken, although no assessment is stored", async () => {
  const observed = observedKv(await storeWithLogSlotsTaken(20));
  const repo = await openRequest(observed.kv);
  expect(await repo.listAssessments()).toEqual([]);

  await expectLimitError(repo.assertRoomForAssessment("a_1"), LIMIT_REACHED);
  await expect(repo.assertRoomForAssessment("a_1")).rejects.toHaveProperty("key", "log:assessments");
  expect(observed.sets).toEqual([]);
});

test("an assessment whose id a failed write left in the log needs no slot, and one slot that is free is room for a new id", async () => {
  const full = await openRequest(await storeWithLogSlotsTaken(20));
  await expect(full.assertRoomForAssessment("a_crashed-7")).resolves.toBeUndefined();

  const oneFree = await openRequest(await storeWithLogSlotsTaken(19));
  await expect(oneFree.assertRoomForAssessment("a_1")).resolves.toBeUndefined();
});

test("there is room for as much evidence as the log has slots left, also when the records are far from their limit", async () => {
  const observed = observedKv(await storeWithEvidenceSlotsTaken(19));
  const repo = await openRequest(observed.kv);
  expect(await repo.listEvidence("a_1", "order-d")).toEqual([]);

  await expect(repo.assertRoomForEvidence("a_1", "order-d", ["e_1"])).resolves.toBeUndefined();
  await expect(repo.assertRoomForEvidence("a_1", "order-d", ["e_1", "e_crashed-3"])).resolves.toBeUndefined();
  await expectLimitError(repo.assertRoomForEvidence("a_1", "order-d", ["e_1", "e_2"]), LIMIT_REACHED);
  await expect(repo.assertRoomForEvidence("a_1", "order-d", ["e_1", "e_2"])).rejects.toHaveProperty("key", "log:evidence:a_1:order-d");
  expect(observed.sets).toEqual([]);
});

function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => undefined,
    (reason: unknown) => reason,
  );
}

// A write operation asks, after its last write, whether the generation that it works
// in is still the one of the project. The answer is read from the generation key each time.
test("a request is in the active generation until another request resets the project", async () => {
  const store = fakeKv();
  const observed = observedKv(store);
  const first = await openRequest(observed.kv);
  await first.putSpec(specSnapshot("spec-1"));

  await expect(first.assertGenerationIsActive()).resolves.toBeUndefined();
  expect(observed.gets.filter((key) => key === GENERATION_KEY)).toHaveLength(2);

  await resetKvsRepository(store, "10000", seqGen());
  const rejection = await rejectionOf(first.assertGenerationIsActive());
  expect(rejection).toBeInstanceOf(ConcurrencyError);
  expect(rejection).toHaveProperty("key", GENERATION_KEY);
  await expect((await openRequest(store)).assertGenerationIsActive()).resolves.toBeUndefined();
});

test("a request that reset the project itself is in the active generation, and a request that was open before is not", async () => {
  const store = fakeKv();
  const [first, second] = await Promise.all([openRequest(store), openRequest(store)]);

  await first.reset();

  await expect(first.assertGenerationIsActive()).resolves.toBeUndefined();
  await expect(second.assertGenerationIsActive()).rejects.toBeInstanceOf(ConcurrencyError);
});

test("a reset in another project leaves a request in the active generation", async () => {
  const store = fakeKv();
  const first = await openRequest(store);
  await resetKvsRepository(store, "20000", seqGen());
  await expect(first.assertGenerationIsActive()).resolves.toBeUndefined();
});

// The generation that it is bound to is the one that it wrote.
test("resetKvsRepository is a ConcurrencyError when another reset replaced its generation before it ended", async () => {
  const store = fakeKv();
  const newGeneration = seqGen();
  let otherResetRan = false;
  const whileTheResetReadsBack: KvLike = {
    ...store,
    async get(key) {
      if (!otherResetRan) {
        otherResetRan = true;
        await resetKvsRepository(store, "10000", newGeneration);
      }
      return store.get(key);
    },
  };

  const rejection = await rejectionOf(resetKvsRepository(whileTheResetReadsBack, "10000", newGeneration));

  expect(rejection).toBeInstanceOf(ConcurrencyError);
  expect(rejection).toHaveProperty("key", GENERATION_KEY);
  expect(await store.get(GENERATION_KEY)).toBe("00000000000000000000000000000002");
});
