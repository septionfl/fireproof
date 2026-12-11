import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { InputError, NotFoundError, getAssessmentView, importBundle, runAssessment, type Actor, type AppDeps } from "../../src/app/assessment";
import { CURRENT_VERSIONS } from "../../src/app/evaluate";
import { MemoryRepository } from "../../src/app/memory-repo";
import { LimitError, UnstorableValueError, type Repository } from "../../src/app/repository";
import { closedByCheckAfterWorkItem, getFindingState, runCheck } from "../../src/app/revalidate";
import { KNOWN_EVALUATOR } from "../../src/app/trust";
import type { CheckRun, Finding, FindingState, LiveVerdict, Remediation } from "../../src/app/types";
import { hashJson } from "../../src/engine/canonical";
import { runTargetedCheck } from "../../src/engine/check";
import { constraintHash } from "../../src/engine/constraint";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import { EVALUATOR_VERSION } from "../../src/engine/versions";
import { CASE_T } from "../../src/sample/case-t";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { checkRun, evidenceRecord, finding, historyEntry, recorded } from "../helpers/app-records";
import { DOSAGE, PRACTITIONER, REQUESTER, SYNTHETIC, US_CORE, checkSeed, mapping, medicationRequest, syntheticPair, usCorePair } from "../helpers/bundles";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook, observedKv } from "../helpers/observed-kv";
import { failingOnce, observedRepo, repoWithWriteHook } from "../helpers/observed-repo";
import { D2 } from "../helpers/sample-constraints";

const ACTOR: Actor = { accountId: "synthetic-account-1" };
const SECOND_ACTOR: Actor = { accountId: "synthetic-account-2" };
const SD2_HASH = normalizeSnapshot(syntheticV2).hash;
const S610_HASH = normalizeSnapshot(raw610).hash;

// A clock that moves one second at every reading, so that what happens later has a later time.
function tickingClock(): () => string {
  let seconds = 0;
  return () => {
    seconds += 1;
    const minute = String(Math.floor(seconds / 60)).padStart(2, "0");
    const second = String(seconds % 60).padStart(2, "0");
    return `2026-12-10T04:${minute}:${second}.000Z`;
  };
}

type Imported = { repo: MemoryRepository; deps: AppDeps; assessmentId: string; findingOf: (artifactName: string) => string };

// Every test starts from the sample, imported as the bundled sample is.
async function importedBundle(bundle: unknown, origin: "BUNDLED" | "CUSTOM"): Promise<Imported> {
  const repo = new MemoryRepository();
  const deps = { repo, now: tickingClock() };
  const { assessmentId } = await importBundle(deps, bundle, ACTOR, origin);
  const mappings = (await repo.getAssessment(assessmentId))?.mappings ?? [];
  const findingOf = (artifactName: string): string => {
    const found = mappings.find((candidate) => candidate.artifactName === artifactName);
    if (found === undefined) {
      throw new Error(`there is no mapping for ${artifactName}`);
    }
    return found.findingId;
  };
  return { repo, deps, assessmentId, findingOf };
}

function importedSample(): Promise<Imported> {
  return importedBundle(buildSampleBundle(), "BUNDLED");
}

function verdictOf(state: FindingState): { verdict: string; reasonCode: string; basis: string | null } {
  return { verdict: state.live.verdict, reasonCode: state.live.reasonCode, basis: state.live.basis };
}

async function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
}

async function storedFinding(repo: Repository, findingId: string): Promise<Finding> {
  const stored = await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error(`there is no finding ${findingId}`);
  }
  return stored;
}

function sampleRevisionsOf(artifactName: string): unknown[] {
  return buildSampleBundle().artifacts.find((artifact) => artifact.name === artifactName)?.revisions ?? [];
}

// AT13. case-t has no dosage instruction, and the target rule of Case T asks for at least one. The
// basis of both verdicts is the check itself. Trigger says what made each entry.
test("case-t: failing check, then fixed revision passes, history preserved", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();

  const failed = await runCheck(deps, findingOf("case-t"), ACTOR);
  expect(verdictOf(failed)).toEqual({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" });

  const passed = await runCheck(deps, findingOf("case-t"), ACTOR, CASE_T.artifactFixed);
  expect(verdictOf(passed)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  expect(passed.stale).toBe(false);
  expect(passed.live.artifactHash).toBe(hashJson(CASE_T.artifactFixed));
  expect(passed.finding.history.map((entry) => entry.verdict)).toEqual(["REVALIDATE", "CONFLICT", "VERIFIED"]);
  expect(passed.finding.history.map((entry) => [entry.trigger, entry.from, entry.actor])).toEqual([
    ["IMPORT", undefined, "synthetic-account-1"],
    ["CHECK", "REVALIDATE", "synthetic-account-1"],
    ["CHECK", "CONFLICT", "synthetic-account-1"],
  ]);
  expect(passed.finding.history.at(-1)).toMatchObject({ versions: CURRENT_VERSIONS, artifactHash: hashJson(CASE_T.artifactFixed) });
  expect(passed.finding.revision).toBe(3);
  expect(await storedFinding(repo, findingOf("case-t"))).toEqual(passed.finding);
  expect(await repo.listEvidence(assessmentId, "case-t")).toHaveLength(3);
});

// The evidence of a check is a server check by the known evaluator, bound to
// the target spec and to the constraint that it ran against.
test("a check stores its observation as evidence of a server check against the target", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const state = await runCheck(deps, findingOf("case-t"), ACTOR);

  const checked = (await repo.listEvidence(assessmentId, "case-t")).at(-1);
  expect(checked).toMatchObject({
    assessmentId,
    artifactName: "case-t",
    profileCanonical: SYNTHETIC,
    elementId: DOSAGE,
    artifactHash: hashJson(CASE_T.artifactMissing),
    specHash: SD2_HASH,
    constraintHash: constraintHash(D2),
    proven: { kind: "EXACT", count: 0, intent: "order" },
    evaluator: KNOWN_EVALUATOR,
    provenance: { origin: "SERVER_CHECK" },
    createdBy: "synthetic-account-1",
  });
  expect(checked?.id).toMatch(/^e_[0-9a-f]{32}$/);
  expect(state.live.evidenceIds).toEqual([checked?.id]);
});

// Every execution of a check is recorded with what was checked, against what, by which
// version of the evaluator, and how the observation relates to the target rule.
test("a check appends a check run that says what was checked and what came of it", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  await runCheck(deps, findingOf("case-t"), ACTOR);
  await runCheck(deps, findingOf("case-t"), SECOND_ACTOR, CASE_T.artifactFixed);

  const evidence = await repo.listEvidence(assessmentId, "case-t");
  const missingEvidence = evidence.at(1);
  const fixedEvidence = evidence.at(2);
  const runs = await repo.listCheckRuns(findingOf("case-t"));
  expect(runs).toEqual([
    {
      // The run and the evidence of one check have the time of that check.
      at: missingEvidence?.createdAt,
      actor: "synthetic-account-1",
      evidenceId: missingEvidence?.id,
      artifactHash: hashJson(CASE_T.artifactMissing),
      specHash: SD2_HASH,
      constraintHash: constraintHash(D2),
      evaluatorVersion: EVALUATOR_VERSION,
      result: "DISJOINT",
    },
    {
      at: fixedEvidence?.createdAt,
      actor: "synthetic-account-2",
      evidenceId: fixedEvidence?.id,
      artifactHash: hashJson(CASE_T.artifactFixed),
      specHash: SD2_HASH,
      constraintHash: constraintHash(D2),
      evaluatorVersion: EVALUATOR_VERSION,
      result: "ENTAILS",
    },
  ]);
  expect((fixedEvidence?.createdAt ?? "") > (missingEvidence?.createdAt ?? "")).toBe(true);
  expect(await repo.listCheckRuns(findingOf("plan-a"))).toEqual([]);
});

// plan-a of the sample, with its properties in another order.
const PLAN_A_REFORMATTED = {
  requester: { reference: "Practitioner/synthetic-1" },
  subject: { reference: "Patient/synthetic-1" },
  medicationCodeableConcept: { text: "Synthetic drug" },
  intent: "plan",
  status: "active",
  resourceType: "MedicationRequest",
};

test("reformatted revision keeps artifact hash", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const [planA] = sampleRevisionsOf("plan-a");
  const reformatted = structuredClone(PLAN_A_REFORMATTED);
  expect(reformatted).toEqual(planA);
  expect(JSON.stringify(reformatted)).not.toBe(JSON.stringify(planA));

  const state = await runCheck(deps, findingOf("plan-a"), ACTOR, reformatted);

  expect(state.live.artifactHash).toBe(hashJson(planA));
  expect(verdictOf(state)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  // The hash did not change, so the assessment was not written again.
  expect((await repo.getAssessment(assessmentId))?.revision).toBe(1);
});

test("order-e: running the check clears the revalidation", async () => {
  const { deps, findingOf } = await importedSample();
  const state = await runCheck(deps, findingOf("order-e"), ACTOR);
  expect(verdictOf(state)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  expect(state.finding.history.map((entry) => entry.verdict)).toEqual(["REVALIDATE", "VERIFIED"]);
});

function deeplyNested(levels: number): unknown {
  let value: unknown = "synthetic";
  for (let level = 0; level < levels; level += 1) {
    value = { nested: value };
  }
  return value;
}

// A revision is a resource of the type that the claim is about, of at most
// 100,000 bytes, that passes the complexity check. The plan gives one text for all of these.
test.each([
  { name: "a resource of another type", revision: { resourceType: "Patient" } },
  { name: "a value that is no object", revision: "MedicationRequest" },
  { name: "an array of resources", revision: [medicationRequest({ intent: "order" })] },
  { name: "an object without a resource type", revision: { status: "active" } },
  { name: "null", revision: null },
  { name: "a resource of more than 100,000 bytes", revision: medicationRequest({ intent: "order", note: [{ text: "x".repeat(100_000) }] }) },
  { name: "a resource that is nested 30 levels deep", revision: medicationRequest({ intent: "order", extension: [deeplyNested(30)] }) },
  { name: "a resource with a number that is not finite", revision: medicationRequest({ intent: "order", extension: [{ valueDecimal: Number.POSITIVE_INFINITY }] }) },
])("rejects a revision that is $name, and writes nothing", async ({ revision }) => {
  const { repo, findingOf } = await importedSample();
  const observed = observedRepo(repo);
  const rejection = await rejectionOf(runCheck({ repo: observed.repo, now: tickingClock() }, findingOf("case-t"), ACTOR, revision));
  expect(rejection).toBeInstanceOf(InputError);
  expect(rejection).toHaveProperty("message", "Revision must be a MedicationRequest resource.");
  expect(observed.writes).toEqual([]);
});

function dosedRequestOfBytes(bytes: number): Record<string, unknown> {
  const withEmptyText = medicationRequest({ intent: "order", dosageInstruction: [{ text: "" }] });
  const padding = bytes - new TextEncoder().encode(JSON.stringify(withEmptyText)).length;
  return medicationRequest({ intent: "order", dosageInstruction: [{ text: "x".repeat(padding) }] });
}

test("a revision of exactly 100,000 bytes is checked, and one byte more is not", async () => {
  const { deps, findingOf } = await importedSample();
  expect((await runCheck(deps, findingOf("case-t"), ACTOR, dosedRequestOfBytes(100_000))).live.verdict).toBe("VERIFIED");
  await expect(runCheck(deps, findingOf("case-t"), ACTOR, dosedRequestOfBytes(100_001))).rejects.toBeInstanceOf(InputError);
});

test("unknown finding", async () => {
  const { deps } = await importedSample();
  await expect(runCheck(deps, "f_00000000000000000000000000000000", ACTOR)).rejects.toBeInstanceOf(NotFoundError);
  expect(await getFindingState(deps, "f_00000000000000000000000000000000")).toBeUndefined();
});

// IMP-07: the evidence is addressed by what it says, so the same check gives the same
// record, and its verdict gives no new history entry. The execution itself is recorded each time.
test("repeated identical check is a no-op", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const first = await runCheck(deps, findingOf("case-t"), ACTOR);
  const evidenceAfterFirst = await repo.listEvidence(assessmentId, "case-t");

  const observed = observedRepo(repo);
  const second = await runCheck({ repo: observed.repo, now: deps.now }, findingOf("case-t"), SECOND_ACTOR);

  expect(await repo.listEvidence(assessmentId, "case-t")).toEqual(evidenceAfterFirst);
  expect(second.finding.history).toHaveLength(first.finding.history.length);
  expect(second.finding).toEqual(first.finding);
  expect(verdictOf(second)).toEqual({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" });
  // The stored record is used again, so the first actor stays on it.
  expect(evidenceAfterFirst.at(-1)?.createdBy).toBe("synthetic-account-1");
  expect(observed.writes).toEqual(["appendCheckRun"]);
  const runs = await repo.listCheckRuns(findingOf("case-t"));
  expect(runs.map((run) => [run.actor, run.evidenceId, run.result])).toEqual([
    ["synthetic-account-1", evidenceAfterFirst.at(-1)?.id, "DISJOINT"],
    ["synthetic-account-2", evidenceAfterFirst.at(-1)?.id, "DISJOINT"],
  ]);
});

test("reverting to an earlier revision is allowed", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const [earlier, current] = sampleRevisionsOf("order-e");
  const onCurrent = await runCheck(deps, findingOf("order-e"), ACTOR);
  expect(onCurrent.live.artifactHash).toBe(hashJson(current));

  const reverted = await runCheck(deps, findingOf("order-e"), ACTOR, earlier);

  expect(reverted.live.artifactHash).toBe(hashJson(earlier));
  expect(verdictOf(reverted)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  expect((await repo.getAssessment(assessmentId))?.mappings.find((candidate) => candidate.artifactName === "order-e")?.artifactHash).toBe(hashJson(earlier));
});

test("getFindingState performs no writes", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  await runCheck(deps, findingOf("order-d"), ACTOR);
  const observed = observedRepo(repo);
  const readOnly = { repo: observed.repo, now: deps.now };

  const found = await getFindingState(readOnly, findingOf("order-d"));
  const view = await getAssessmentView(readOnly, assessmentId);

  expect(observed.writes).toEqual([]);
  expect(found?.state).toEqual(view?.findings.find((state) => state.finding.artifactName === "order-d"));
  expect(found?.state.live.verdict).toBe("CONFLICT");
  expect(found?.assessment).toEqual(view?.assessment);
  expect(found?.mapping).toEqual(view?.assessment.mappings.find((candidate) => candidate.artifactName === "order-d"));
  expect([found?.source.version, found?.target.version, found?.target.hash]).toEqual(["3.1.1", "6.1.0", S610_HASH]);
});

// R03 (V12-06): the verdict that is shown comes from the committed assessment and the stored
// evidence, so a crash before the history is written leaves a view that is right and marked stale.
test("crash after the assessment update keeps the view consistent", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const crashing = observedRepo(repo, failingOnce("putFinding"));

  await expect(runCheck({ repo: crashing.repo, now: deps.now }, findingOf("case-t"), ACTOR, CASE_T.artifactFixed)).rejects.toThrow("synthetic crash");

  // The order of the writes, with the check run ahead of its evidence.
  expect(crashing.writes).toEqual(["putArtifact", "appendCheckRun", "putEvidence", "putAssessment", "putFinding"]);
  const stale = (await getAssessmentView(deps, assessmentId))?.findings.find((state) => state.finding.artifactName === "case-t");
  expect(stale?.live).toMatchObject({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", artifactHash: hashJson(CASE_T.artifactFixed) });
  expect(stale?.stale).toBe(true);
  expect(stale?.finding.recorded.verdict).toBe("REVALIDATE");

  const reassessed = (await runAssessment(deps, assessmentId, ACTOR, "case-t")).at(0);
  expect(reassessed?.stale).toBe(false);
  expect(reassessed?.finding.history.map((entry) => [entry.verdict, entry.trigger])).toEqual([
    ["REVALIDATE", "IMPORT"],
    ["VERIFIED", "REASSESS"],
  ]);
});

// V12-04: a value that the evaluator cannot read is stored as evidence too, and counts for nothing.
test("a check of a revision whose value has no shape that can be evaluated is stored, and its run says INVALID_SHAPE", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const state = await runCheck(deps, findingOf("order-b"), ACTOR, medicationRequest({ intent: "order", requester: false }));

  expect(verdictOf(state)).toEqual({ verdict: "UNKNOWN", reasonCode: "INVALID_SHAPE", basis: null });
  expect((await repo.listEvidence(assessmentId, "order-b")).at(-1)?.proven.kind).toBe("INVALID_SHAPE");
  expect((await repo.listCheckRuns(findingOf("order-b"))).map((run) => run.result)).toEqual(["INVALID_SHAPE"]);
});

function twoClaims(): Record<string, unknown> {
  return {
    name: "Synthetic two claims",
    specPairs: [usCorePair(), syntheticPair()],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order", requester: PRACTITIONER, dosageInstruction: [{ text: "Synthetic: once daily" }] })] }],
    evidence: [checkSeed("x", "TARGET", US_CORE, REQUESTER), checkSeed("x", "TARGET", SYNTHETIC, DOSAGE)],
    mappings: [mapping("x", US_CORE, REQUESTER), mapping("x", SYNTHETIC, DOSAGE)],
  };
}

// A new revision is the revision of every claim about the artifact. The
// claim that was not checked has evidence for the earlier revision only, so it has to be checked
// again, and its history says that a check made the entry.
test("a new revision moves every mapping of the artifact, and the claim that was not checked needs a check again", async () => {
  const { repo, deps, assessmentId } = await importedBundle(twoClaims(), "CUSTOM");
  const claims = (await repo.getAssessment(assessmentId))?.mappings ?? [];
  const requesterClaim = claims.at(0);
  const dosageClaim = claims.at(1);
  const withoutDosage = medicationRequest({ intent: "order", requester: PRACTITIONER });

  const checked = await runCheck(deps, requesterClaim?.findingId ?? "", SECOND_ACTOR, withoutDosage);

  expect(verdictOf(checked)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  const after = await repo.getAssessment(assessmentId);
  expect(after?.mappings.map((candidate) => candidate.artifactHash)).toEqual([hashJson(withoutDosage), hashJson(withoutDosage)]);
  expect(after?.revision).toBe(2);
  const notChecked = await storedFinding(repo, dosageClaim?.findingId ?? "");
  expect(notChecked.recorded).toMatchObject({ verdict: "REVALIDATE", reasonCode: "ARTIFACT_REVISION_CHANGED", basis: null, artifactHash: hashJson(withoutDosage) });
  expect(notChecked.history.map((entry) => [entry.verdict, entry.trigger, entry.from, entry.actor])).toEqual([
    ["VERIFIED", "IMPORT", undefined, "synthetic-account-1"],
    ["REVALIDATE", "CHECK", "VERIFIED", "synthetic-account-2"],
  ]);
  expect(await repo.listCheckRuns(dosageClaim?.findingId ?? "")).toEqual([]);
  const view = await getAssessmentView(deps, assessmentId);
  expect(view?.findings.map((state) => state.stale)).toEqual([false, false]);
});

// MedicationRequest.intent is in the synthetic profile and not in the registry, so the rule of this
// claim is one that the engine does not evaluate.
function unsupportedClaim(): Record<string, unknown> {
  return {
    name: "Synthetic unsupported claim",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [],
    mappings: [mapping("x", SYNTHETIC, "MedicationRequest.intent")],
  };
}

// A check runs when the target rule is one that the engine evaluates.
// the reviewer's decision on the review: without a new revision there is nothing that such
// a check could do, so it is refused with this text, and nothing is written.
test("a check without a new revision on a claim whose rule is not supported is refused, and writes nothing", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedBundle(unsupportedClaim(), "CUSTOM");
  const observed = observedRepo(repo);

  const rejection = await rejectionOf(runCheck({ repo: observed.repo, now: deps.now }, findingOf("x"), ACTOR));

  expect(rejection).toBeInstanceOf(InputError);
  expect(rejection).toHaveProperty("message", "This rule is not supported, so ContextGuard cannot check it.");
  expect(observed.writes).toEqual([]);
  expect(await repo.listEvidence(assessmentId, "x")).toEqual([]);
  expect(await repo.listCheckRuns(findingOf("x"))).toEqual([]);
});

// A check would be recorded under rules that the assessment was not made with.
test("a check on an assessment of other rules is refused, and writes nothing", async () => {
  const repo = new MemoryRepository();
  const now = tickingClock();
  const { assessmentId } = await importBundle({ repo, now, versions: { ...CURRENT_VERSIONS, registry: "0.9.0" } }, buildSampleBundle(), ACTOR, "BUNDLED");
  const caseT = (await repo.getAssessment(assessmentId))?.mappings.find((candidate) => candidate.artifactName === "case-t")?.findingId ?? "";
  const observed = observedRepo(repo);

  const rejection = await rejectionOf(runCheck({ repo: observed.repo, now }, caseT, ACTOR, CASE_T.artifactFixed));

  expect(rejection).toBeInstanceOf(InputError);
  expect(rejection).toHaveProperty("message", "Re-import this assessment to use the current rules.");
  expect(observed.writes).toEqual([]);
});

// The check works on a copy of its own, so what is stored is what was hashed and
// checked, whatever the caller does to its object while the check waits for the repository.
test("a revision that changes while the check waits for the repository does not change what is stored", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const revision = medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] });
  const changingTheInput: Repository = {
    ...observedRepo(repo).repo,
    getFinding: (id) => {
      delete revision.dosageInstruction;
      return repo.getFinding(id);
    },
  };

  const state = await runCheck({ repo: changingTheInput, now: deps.now }, findingOf("case-t"), ACTOR, revision);

  const stored = await repo.getArtifact(state.live.artifactHash);
  expect(hashJson(stored?.resource)).toBe(stored?.hash);
  const checked = (await repo.listEvidence(assessmentId, "case-t")).at(-1);
  expect(checked?.artifactHash).toBe(stored?.hash);
  expect(checked?.proven).toEqual(runTargetedCheck(stored?.resource, D2));
  expect(checked?.proven).toEqual({ kind: "EXACT", count: 1, intent: "order" });
  expect(state.live.verdict).toBe("VERIFIED");
});

type LimitSetup = { repo: MemoryRepository; assessmentId: string; findingId: string };

// Every limit that the reads of a check show is checked before its first write. Each
// row brings one record or list to its limit, and names the revision that is checked and the key
// of the error.
const LIMITS_BEFORE_THE_FIRST_WRITE: {
  name: string;
  fill: (setup: LimitSetup) => Promise<void>;
  revision?: unknown;
  key: (setup: LimitSetup) => string;
}[] = [
  {
    name: "the 26th evidence record of the artifact",
    fill: async ({ repo, assessmentId }) => {
      for (let count = 1; count <= 24; count += 1) {
        await repo.putEvidence(evidenceRecord(`e_earlier-${String(count)}`, { assessmentId, artifactName: "case-t" }));
      }
    },
    key: ({ assessmentId }) => `log:evidence:${assessmentId}:case-t`,
  },
  {
    name: "the 201st check run of the finding",
    fill: async ({ repo, findingId }) => {
      for (let count = 1; count <= 200; count += 1) {
        await repo.appendCheckRun(findingId, checkRun("2026-12-10T03:00:00.000Z"));
      }
    },
    key: ({ findingId }) => `checkruns:${findingId}`,
  },
  {
    name: "the 201st history entry of the finding",
    fill: async ({ repo, findingId }) => {
      const stored = await storedFinding(repo, findingId);
      const history = Array.from({ length: 200 }, (_, index) => historyEntry(`2026-12-10T03:00:00.${String(index).padStart(3, "0")}Z`));
      await repo.putFinding({ ...stored, history }, stored.revision);
    },
    key: ({ findingId }) => `finding:${findingId}`,
  },
  {
    name: "the 301st revision of the finding",
    fill: async ({ repo, findingId }) => {
      let latest = await storedFinding(repo, findingId);
      while (latest.revision < 300) {
        latest = await repo.putFinding(latest, latest.revision);
      }
    },
    key: ({ findingId }) => `finding:${findingId}`,
  },
  {
    name: "the 301st revision of the assessment",
    fill: async ({ repo, assessmentId }) => {
      for (let revision = 1; revision < 300; revision += 1) {
        const latest = await repo.getAssessment(assessmentId);
        if (latest !== undefined) {
          await repo.putAssessment(latest, revision);
        }
      }
    },
    revision: CASE_T.artifactFixed,
    key: ({ assessmentId }) => `assessment:${assessmentId}`,
  },
];

test.each(LIMITS_BEFORE_THE_FIRST_WRITE)("a check that would need $name is refused before its first write", async ({ fill, revision, key }) => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const setup = { repo, assessmentId, findingId: findingOf("case-t") };
  await fill(setup);
  const observed = observedRepo(repo);

  const rejection = await rejectionOf(runCheck({ repo: observed.repo, now: deps.now }, setup.findingId, ACTOR, revision));

  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
  expect(rejection).toHaveProperty("key", key(setup));
  expect(observed.writes).toEqual([]);
});

// A finding whose history is full can still be checked as long as the verdict stays what it is:
// no entry is needed then.
test("a check that changes no verdict runs although the history of the finding is full", async () => {
  const { repo, deps, findingOf } = await importedSample();
  const failed = await runCheck(deps, findingOf("case-t"), ACTOR);
  const history = Array.from({ length: 200 }, (_, index) => historyEntry(`2026-12-10T03:00:00.${String(index).padStart(3, "0")}Z`));
  await repo.putFinding({ ...failed.finding, history }, failed.finding.revision);

  const again = await runCheck(deps, findingOf("case-t"), ACTOR);

  expect(again.live.verdict).toBe("CONFLICT");
  expect(again.finding.history).toHaveLength(200);
  expect(await repo.listCheckRuns(findingOf("case-t"))).toHaveLength(2);
});

const WORK_ITEM_CREATED_AT = "2026-12-10T05:00:00.000Z";
const CREATED: Remediation = {
  state: "CREATED",
  correlationKey: "000000000000",
  issueId: "10001",
  issueKey: "SYN-1",
  createdAt: WORK_ITEM_CREATED_AT,
  forArtifactHash: "artifact-0",
};
const LIVE_VERIFIED: LiveVerdict = {
  ...recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }),
  explanation: "",
  scope: "",
  limitations: [],
  sourceConstraint: D2,
  targetConstraint: D2,
};
// A run that closes the work item of LIVE_VERIFIED: later than the work item, a pass, and bound to
// the current artifact, the target spec, the target constraint and this version of the evaluator.
const CLOSING_RUN: CheckRun = {
  at: "2026-12-10T05:00:01.000Z",
  actor: "synthetic-account-1",
  evidenceId: "e_1",
  artifactHash: "artifact-1",
  specHash: "spec-target",
  constraintHash: "constraint-1",
  evaluatorVersion: EVALUATOR_VERSION,
  result: "ENTAILS",
};

function stateWith(remediation: Remediation | undefined, live: LiveVerdict = LIVE_VERIFIED): FindingState {
  return { finding: finding("f_1", { remediation }), live, stale: false };
}

// The definition of closedByCheckAfterWorkItem, one condition in each row.
test.each<{ name: string; state: FindingState; runs: CheckRun[]; closed: boolean }>([
  { name: "a passing run on the current artifact, spec, constraint and evaluator, after the work item", state: stateWith(CREATED), runs: [CLOSING_RUN], closed: true },
  { name: "such a run among others", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, result: "DISJOINT" }, CLOSING_RUN], closed: true },
  { name: "no run", state: stateWith(CREATED), runs: [], closed: false },
  { name: "a run at the time of the work item", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, at: WORK_ITEM_CREATED_AT }], closed: false },
  { name: "a run before the work item", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, at: "2026-12-10T04:59:59.000Z" }], closed: false },
  { name: "a run that did not pass", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, result: "OVERLAPS" }], closed: false },
  { name: "a run on another revision of the artifact", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, artifactHash: "artifact-0" }], closed: false },
  { name: "a run against another spec", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, specHash: "spec-source" }], closed: false },
  { name: "a run against another constraint", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, constraintHash: "constraint-0" }], closed: false },
  { name: "a run by another version of the evaluator", state: stateWith(CREATED), runs: [{ ...CLOSING_RUN, evaluatorVersion: "0.9.0" }], closed: false },
  {
    name: "a finding that still needs action",
    state: stateWith(CREATED, { ...LIVE_VERIFIED, verdict: "REVALIDATE", reasonCode: "ARTIFACT_REVISION_CHANGED" }),
    runs: [CLOSING_RUN],
    closed: false,
  },
  { name: "a finding without a work item", state: stateWith(undefined), runs: [CLOSING_RUN], closed: false },
  {
    name: "a work item that is still being created",
    state: stateWith({ state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: WORK_ITEM_CREATED_AT, forArtifactHash: "artifact-0" }),
    runs: [CLOSING_RUN],
    closed: false,
  },
])("closedByCheckAfterWorkItem is $closed for $name", ({ state, runs, closed }) => {
  expect(closedByCheckAfterWorkItem(state, runs)).toBe(closed);
});

// F49. The values come from these sources:
// - fixed gives VERIFIED and missing gives CONFLICT; the third run has the evidence id of
//   the first and adds no evidence; there are three check runs; closedByCheckAfterWorkItem is true.
// - sample table: case-t is CASE_T.artifactMissing with one simulated attestation,
//   mapped as APPLICABLE to CASE_T.elementId, so it starts at REVALIDATE / EVIDENCE_INSUFFICIENT.
// - steps 8 and 9, with a server check against the target that entails the
//   rule is VERIFIED / CURRENT_CHECK_PASSED, one that is disjoint is CONFLICT /
//   CURRENT_CHECK_FAILED, both on the basis SERVER_CHECK and resting on that check alone.
// - The synthetic target (1..*): the fixed revision has one dosage instruction
//   (ENTAILS) and the missing one has none (DISJOINT).
// - runAssessment: the remediation stays as it is. VERIFIED is
//   in "Evidence still valid".
// createRemediation comes later. Here the work item is a CREATED remediation that is written
// through the repository, with createdAt between the second and the third run.
test("F49: fixed, missing, work item, fixed again: the third run uses the evidence of the first, is a run of its own, and closes the work item", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedSample();
  const caseT = findingOf("case-t");

  const first = await runCheck(deps, caseT, ACTOR, CASE_T.artifactFixed);
  expect(verdictOf(first)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  const [firstEvidenceId] = first.live.evidenceIds;
  expect(first.live.evidenceIds).toHaveLength(1);

  const second = await runCheck(deps, caseT, ACTOR, CASE_T.artifactMissing);
  expect(verdictOf(second)).toEqual({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" });
  expect(second.live.artifactHash).toBe(hashJson(CASE_T.artifactMissing));
  expect(await repo.listEvidence(assessmentId, "case-t")).toHaveLength(3);

  const workItem: Remediation = {
    state: "CREATED",
    correlationKey: "000000000000",
    issueId: "10001",
    issueKey: "SYN-1",
    createdAt: deps.now(),
    forArtifactHash: second.live.artifactHash,
  };
  const withWorkItem = await repo.putFinding({ ...second.finding, remediation: workItem }, second.finding.revision);
  // The first run passed, on the fixed revision, but before the work item and for another revision
  // than the current one, and the finding needs action.
  expect(closedByCheckAfterWorkItem({ ...second, finding: withWorkItem }, await repo.listCheckRuns(caseT))).toBe(false);

  const third = await runCheck(deps, caseT, ACTOR, CASE_T.artifactFixed);

  expect(verdictOf(third)).toEqual({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" });
  expect(third.live.evidenceIds).toEqual([firstEvidenceId]);
  expect(await repo.listEvidence(assessmentId, "case-t")).toHaveLength(3);
  const runs = await repo.listCheckRuns(caseT);
  expect(runs).toHaveLength(3);
  expect(runs.map((run) => [run.result, run.artifactHash])).toEqual([
    ["ENTAILS", hashJson(CASE_T.artifactFixed)],
    ["DISJOINT", hashJson(CASE_T.artifactMissing)],
    ["ENTAILS", hashJson(CASE_T.artifactFixed)],
  ]);
  expect(runs[2]?.evidenceId).toBe(firstEvidenceId);
  expect(runs[0]?.evidenceId).toBe(firstEvidenceId);
  expect(runs.map((run) => run.at > workItem.createdAt)).toEqual([false, false, true]);
  expect(third.finding.remediation).toEqual(workItem);
  expect(third.finding.history.map((entry) => entry.verdict)).toEqual(["REVALIDATE", "VERIFIED", "CONFLICT", "VERIFIED"]);
  expect(closedByCheckAfterWorkItem(third, runs)).toBe(true);
});

type ImportedOverKvs = { store: KvLike; now: () => string; assessmentId: string; findingOf: (artifactName: string) => string };

function openRequest(kv: KvLike): Promise<Repository> {
  return openKvsRepository(kv, "10000", seqGen());
}

// The sample over the fake KVS. Every call of the app gets a request of its own, as in the resolver.
async function importedSampleOverKvs(): Promise<ImportedOverKvs> {
  const store = fakeKv();
  const now = tickingClock();
  const { assessmentId } = await importBundle({ repo: await openRequest(store), now }, buildSampleBundle(), ACTOR, "BUNDLED");
  const mappings = (await (await openRequest(store)).getAssessment(assessmentId))?.mappings ?? [];
  const findingOf = (artifactName: string): string => {
    const found = mappings.find((candidate) => candidate.artifactName === artifactName);
    if (found === undefined) {
      throw new Error(`there is no mapping for ${artifactName}`);
    }
    return found.findingId;
  };
  return { store, now, assessmentId, findingOf };
}

function failingAt(store: KvLike, key: RegExp): KvLike {
  return kvWithSetHook(store, (written) => (key.test(written) ? Promise.reject(new Error("synthetic crash")) : Promise.resolve()));
}

// Request A repeats a check, so it has nothing to write
// but its run. Before that write, request B checks the fixed revision and finishes: the mapping
// points at another revision, the verdict is another one and the finding has another revision.
// What A answers is what is stored when A ends, and a third request reads the same.
test("the answer of a check is the state that is stored when the check ends, also when another request changed the finding meanwhile", async () => {
  const { store, now, findingOf } = await importedSampleOverKvs();
  const caseT = findingOf("case-t");
  await runCheck({ repo: await openRequest(store), now }, caseT, ACTOR);

  let otherRequestRan = false;
  const whileTheCheckWaits = kvWithSetHook(store, async () => {
    if (!otherRequestRan) {
      otherRequestRan = true;
      await runCheck({ repo: await openRequest(store), now }, caseT, SECOND_ACTOR, CASE_T.artifactFixed);
    }
  });
  const answer = await runCheck({ repo: await openRequest(whileTheCheckWaits), now }, caseT, ACTOR);

  const stored = (await getFindingState({ repo: await openRequest(store), now }, caseT))?.state;
  expect([stored?.live.artifactHash, stored?.live.verdict, stored?.finding.revision]).toEqual([hashJson(CASE_T.artifactFixed), "VERIFIED", 3]);
  expect([answer.live.artifactHash, answer.live.verdict, answer.finding.revision]).toEqual([hashJson(CASE_T.artifactFixed), "VERIFIED", 3]);
  expect(answer).toEqual(stored);
  // Both executions are recorded, and the run of A says what A checked.
  expect((await (await openRequest(store)).listCheckRuns(caseT)).map((run) => [run.actor, run.result])).toEqual([
    ["synthetic-account-1", "DISJOINT"],
    ["synthetic-account-2", "ENTAILS"],
    ["synthetic-account-1", "DISJOINT"],
  ]);
});

// The same finding in the reviewer's own order.
// case-t is VERIFIED on the fixed revision. Request A asks for a check of the
// fixed revision and is held before putArtifact. Request B checks the revision without a
// requester and finishes: the mapping moves to that revision, and the finding is CONFLICT at
// revision 3. A goes on. Its answer is the state that a third request reads, and B's run is
// recorded before the run of A.
test("a check that is held before putArtifact answers with the state that another check stored meanwhile", async () => {
  const { store, now, findingOf } = await importedSampleOverKvs();
  const caseT = findingOf("case-t");
  const verified = await runCheck({ repo: await openRequest(store), now }, caseT, ACTOR, CASE_T.artifactFixed);
  expect(verified.live.verdict).toBe("VERIFIED");

  let otherRequestRan = false;
  const heldBeforePutArtifact = repoWithWriteHook(await openRequest(store), async (write) => {
    if (write === "putArtifact" && !otherRequestRan) {
      otherRequestRan = true;
      await runCheck({ repo: await openRequest(store), now }, caseT, SECOND_ACTOR, CASE_T.artifactMissing);
    }
  });
  const answer = await runCheck({ repo: heldBeforePutArtifact, now }, caseT, ACTOR, CASE_T.artifactFixed);

  expect(otherRequestRan).toBe(true);
  const stored = (await getFindingState({ repo: await openRequest(store), now }, caseT))?.state;
  expect([stored?.live.artifactHash, stored?.live.verdict, stored?.finding.revision]).toEqual([hashJson(CASE_T.artifactMissing), "CONFLICT", 3]);
  expect([answer.live.artifactHash, answer.live.verdict, answer.finding.revision]).toEqual([hashJson(CASE_T.artifactMissing), "CONFLICT", 3]);
  expect(answer).toEqual(stored);
  expect((await (await openRequest(store)).listCheckRuns(caseT)).map((run) => [run.actor, run.result])).toEqual([
    ["synthetic-account-1", "ENTAILS"],
    ["synthetic-account-2", "DISJOINT"],
    ["synthetic-account-1", "ENTAILS"],
  ]);
});

// The run is written before its evidence. A check that
// stops between the two leaves a run without evidence, and that cannot make a finding VERIFIED.
// order-e needs a check on its current revision, and that check would pass.
test.each([
  { name: "the write of the evidence fails after the run is stored", failing: /:evidence:e_[0-9a-f]{32}$/, runs: 1 },
  { name: "the write of the run fails", failing: /:checkruns:f_[0-9a-f]{32}:1$/, runs: 0 },
])("when $name, the finding is not VERIFIED without a check run, also after a reassessment", async ({ failing, runs }) => {
  const { store, now, assessmentId, findingOf } = await importedSampleOverKvs();
  const orderE = findingOf("order-e");

  const failed = runCheck({ repo: await openRequest(failingAt(store, failing)), now }, orderE, ACTOR);
  await expect(failed).rejects.toHaveProperty("cause.message", "synthetic crash");

  const later = await openRequest(store);
  expect(await later.listCheckRuns(orderE)).toHaveLength(runs);
  expect(await later.listEvidence(assessmentId, "order-e")).toHaveLength(1);
  expect((await getFindingState({ repo: later, now }, orderE))?.state.live).toMatchObject({ verdict: "REVALIDATE", reasonCode: "ARTIFACT_REVISION_CHANGED" });
  const reassessed = (await runAssessment({ repo: later, now }, assessmentId, ACTOR, "order-e")).at(0);
  expect(reassessed?.live.verdict).toBe("REVALIDATE");
  expect(reassessed?.finding.recorded.verdict).toBe("REVALIDATE");
});

// The evidence log of an artifact has 50 slots for 25
// records. The import took one, and each check whose evidence could not be written keeps
// one more: after 49 of them the log has one record and no slot.
test("a check is refused before its first write when every slot of the evidence log is taken by checks that failed", async () => {
  const { store, now, assessmentId, findingOf } = await importedSampleOverKvs();
  const caseT = findingOf("case-t");
  const failingAtTheEvidence = failingAt(store, /:evidence:e_[0-9a-f]{32}$/);
  const revisionOf = (attempt: number): Record<string, unknown> =>
    medicationRequest({ intent: "order", dosageInstruction: [{ text: `Synthetic: attempt ${String(attempt)}` }] });
  for (let attempt = 1; attempt <= 49; attempt += 1) {
    const failed = runCheck({ repo: await openRequest(failingAtTheEvidence), now }, caseT, ACTOR, revisionOf(attempt));
    await expect(failed).rejects.toHaveProperty("cause.message", "synthetic crash");
  }
  expect(await (await openRequest(store)).listEvidence(assessmentId, "case-t")).toHaveLength(1);

  const observed = observedKv(store);
  const rejection = await rejectionOf(runCheck({ repo: await openRequest(observed.kv), now }, caseT, ACTOR, revisionOf(50)));

  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
  expect(rejection).toHaveProperty("key", `log:evidence:${assessmentId}:case-t`);
  expect(observed.sets).toHaveLength(0);
});

// One instant, written in 25 ways: with and without a
// fraction of a second, in UTC and in five other zones.
const ONE_INSTANT_IN_25_SPELLINGS = [
  ...[
    ["2025-11-03T00:00:00", "Z"],
    ["2025-11-03T00:00:00", "+00:00"],
    ["2025-11-03T00:00:00", "-00:00"],
    ["2025-11-03T07:00:00", "+07:00"],
    ["2025-11-02T19:00:00", "-05:00"],
    ["2025-11-03T05:30:00", "+05:30"],
  ].flatMap(([time, zone]) => ["", ".0", ".00", ".000"].map((fraction) => `${time}${fraction}${zone}`)),
  "2025-11-03T12:00:00+12:00",
];

test("25 seeds that give one run with its time in 25 spellings are one evidence record, and a check can follow", async () => {
  expect(new Set(ONE_INSTANT_IN_25_SPELLINGS).size).toBe(25);
  const bundle = {
    name: "Synthetic one run in 25 spellings",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "y", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: ONE_INSTANT_IN_25_SPELLINGS.map((executedAt) => ({
      kind: "IMPORT",
      artifactName: "y",
      revision: 0,
      profileCanonical: SYNTHETIC,
      elementId: DOSAGE,
      result: "PASS",
      evaluator: { name: "partner-test-harness", version: "2.3" },
      executionRef: "sample:partner-run-0042",
      executedAt,
      approved: true,
    })),
    mappings: [mapping("y", SYNTHETIC, DOSAGE)],
  };
  const { repo, deps, assessmentId, findingOf } = await importedBundle(bundle, "CUSTOM");

  expect((await repo.listEvidence(assessmentId, "y")).map((record) => record.provenance)).toEqual([
    { origin: "ADMIN_ATTESTED", approvedBy: "synthetic-account-1", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  ]);
  const state = await runCheck(deps, findingOf("y"), ACTOR);
  expect(verdictOf(state)).toEqual({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" });
  expect(await repo.listEvidence(assessmentId, "y")).toHaveLength(2);
});

// A time that is finer than a millisecond is no
// stored time, so a check whose clock gives one is refused before anything is stored. With that,
// the two times that closedByCheckAfterWorkItem compares are always in the canonical form, where
// a later instant is a greater text and the same instant is the same text.
test("a check whose clock is finer than a millisecond is refused before anything is stored", async () => {
  const { repo, findingOf } = await importedSample();
  const observed = observedRepo(repo);
  const rejection = await rejectionOf(runCheck({ repo: observed.repo, now: () => "2026-12-10T05:00:01.000001Z" }, findingOf("case-t"), ACTOR, CASE_T.artifactFixed));
  expect(rejection).toBeInstanceOf(UnstorableValueError);
  expect(observed.writes).toEqual([]);
  expect(await repo.listCheckRuns(findingOf("case-t"))).toEqual([]);
});

// Review, the original addition to appendix C5, point 2. Without a new revision
// such a check has nothing to do, and says so. With a new revision the artifact moves, and no
// check runs: no evidence, and no check run.
test("a new revision for a claim whose rule is not supported moves the artifact, and gives no evidence and no check run", async () => {
  const { repo, deps, assessmentId, findingOf } = await importedBundle(unsupportedClaim(), "CUSTOM");
  const revision = medicationRequest({ intent: "plan" });
  const observed = observedRepo(repo);

  const state = await runCheck({ repo: observed.repo, now: deps.now }, findingOf("x"), ACTOR, revision);

  expect(verdictOf(state)).toEqual({ verdict: "UNKNOWN", reasonCode: "UNSUPPORTED_RULE", basis: null });
  expect(state.live.artifactHash).toBe(hashJson(revision));
  expect(state.finding.recorded.artifactHash).toBe(hashJson(revision));
  expect(observed.writes).toEqual(["putArtifact", "putAssessment", "putFinding"]);
  expect(await repo.listEvidence(assessmentId, "x")).toEqual([]);
  expect(await repo.listCheckRuns(findingOf("x"))).toEqual([]);
});
