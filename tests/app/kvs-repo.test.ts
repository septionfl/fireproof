import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { StoredValueError, openKvsRepository } from "../../src/adapters/kvs-repo";
import { ConcurrencyError, LimitError, type Repository } from "../../src/app/repository";
import { artifactRevision, assessment, checkRun, evidenceRecord, finding, recorded, specSnapshot } from "../helpers/app-records";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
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
    await expect(request.putAssessment(assessment("a_1"), null)).rejects.toThrow("synthetic crash");
  }
  expect(await store.get(`${INITIAL}log:assessments:1`)).toBe("a_1");
  expect(await store.get(`${INITIAL}log:assessments:2`)).toBeUndefined();
  expect(await (await openRequest(store)).listAssessments()).toEqual([]);

  const request = await openRequest(crashing);
  expect((await request.putAssessment(assessment("a_1"), null)).revision).toBe(1);
  expect(await store.get(`${INITIAL}log:assessments:2`)).toBeUndefined();
  expect(await (await openRequest(store)).listAssessments()).toHaveLength(1);
});

test("R07b: two requests that create one assessment at the same time may take two slots, and it is listed and counted once", async () => {
  const kv = fakeKv();
  const [first, second] = await Promise.all([openRequest(kv), openRequest(kv)]);
  const outcomes = await Promise.allSettled([first.putAssessment(assessment("a_1"), null), second.putAssessment(assessment("a_1"), null)]);
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ConcurrencyError);
  // The log allows two slots and does not ask for them. This line shows that the test reaches the
  // case it is about: with the fake, both requests find the log empty, so the id is in two slots.
  expect([await kv.get(`${INITIAL}log:assessments:1`), await kv.get(`${INITIAL}log:assessments:2`)]).toEqual(["a_1", "a_1"]);

  const later = await openRequest(kv);
  expect((await later.listAssessments()).map((stored) => stored.id)).toEqual(["a_1"]);
  for (let count = 2; count <= 10; count += 1) {
    await later.putAssessment(assessment(`a_${String(count)}`), null);
  }
  expect(await later.listAssessments()).toHaveLength(10);
  await expectLimitError(later.putAssessment(assessment("a_11"), null), LIMIT_REACHED);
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

test("the evidence log of one artifact takes 50 slots and no more", async () => {
  const kv = fakeKv();
  for (let slot = 1; slot <= 49; slot += 1) {
    await kv.set(`${INITIAL}log:evidence:a_1:order-d:${String(slot)}`, `e_crashed-${String(slot)}`);
  }
  const repo = await openRequest(kv);
  await repo.putEvidence(evidenceRecord("e_1"));
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:50`)).toBe("e_1");

  await expectLimitError(repo.putEvidence(evidenceRecord("e_2")), LIMIT_REACHED);
  expect(await kv.get(`${INITIAL}log:evidence:a_1:order-d:51`)).toBeUndefined();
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
const TWENTY_FIVE_IDS = Array.from({ length: 25 }, (_, index) => `e_${String(index + 1)}`);

async function storeWithAnEvidenceLogOf25(): Promise<KvLike> {
  const store = fakeKv();
  const writer = await openRequest(store);
  for (const id of TWENTY_FIVE_IDS) {
    await writer.putEvidence(evidenceRecord(id));
  }
  return store;
}

function isEvidenceLogSlot(key: string): boolean {
  return key.startsWith(`${EVIDENCE_LOG}:`) && key !== `${EVIDENCE_LOG}:head`;
}

// The slots of a log are read ten at a time. The head says how long the log is, so a log
// of 25 entries costs 26 slot reads: one more shows that the log ends there.
test("D-11: a log of 25 entries is read in groups of ten, with one slot read past its head", async () => {
  const observed = observedKv(await storeWithAnEvidenceLogOf25(), isEvidenceLogSlot);
  const request = await openRequest(observed.kv);
  expect((await request.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(TWENTY_FIVE_IDS);
  expect(observed.mostWatchedGetsAtOnce()).toBe(10);
  expect(observed.gets.filter(isEvidenceLogSlot)).toHaveLength(26);
});

// The head is a hint that a slow or crashed writer can leave behind. Readers go on past it.
test.each([
  { name: "is missing", head: undefined },
  { name: "points at slot 1", head: 1 },
  { name: "points at slot 12", head: 12 },
  { name: "points at slot 24", head: 24 },
])("a log whose head $name is still read to its end, ten slots at a time at most", async ({ head }) => {
  const store = await storeWithAnEvidenceLogOf25();
  if (head === undefined) {
    await store.delete(`${EVIDENCE_LOG}:head`);
  } else {
    await store.set(`${EVIDENCE_LOG}:head`, head);
  }
  const observed = observedKv(store, isEvidenceLogSlot);
  const request = await openRequest(observed.kv);
  expect((await request.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(TWENTY_FIVE_IDS);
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
