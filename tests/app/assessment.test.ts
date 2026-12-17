import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import {
  AssessmentBundleSchema,
  InputError,
  NotFoundError,
  getAssessmentView,
  importBundle,
  runAssessment,
  type Actor,
  type AppDeps,
} from "../../src/app/assessment";
import { CURRENT_VERSIONS } from "../../src/app/evaluate";
import { assessmentIdFor, evidenceIdFor } from "../../src/app/ids";
import { MemoryRepository } from "../../src/app/memory-repo";
import { LimitError, UnstorableValueError, type Repository } from "../../src/app/repository";
import { KNOWN_EVALUATOR } from "../../src/app/trust";
import type { AssessmentView, EvidenceRecord, FindingState } from "../../src/app/types";
import { hashJson } from "../../src/engine/canonical";
import { runTargetedCheck } from "../../src/engine/check";
import { constraintHash } from "../../src/engine/constraint";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import { CASE_T } from "../../src/sample/case-t";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import tighteningBundle from "../fixtures/bundles/synthetic-tightening.bundle.json";
import { evidenceRecord } from "../helpers/app-records";
import {
  DOSAGE,
  LARGE_PROFILE,
  PRACTITIONER,
  REQUESTER,
  SYNTHETIC,
  US_CORE,
  checkSeed,
  definitionWithElements,
  importSeed,
  mapping,
  medicationRequest,
  requesterBundle,
  syntheticPair,
  usCorePair,
} from "../helpers/bundles";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook, observedKv } from "../helpers/observed-kv";
import { failingOnce, observedRepo, repoWithWriteHook } from "../helpers/observed-repo";
import { D1, D2, R610 } from "../helpers/sample-constraints";

const ACTOR: Actor = { accountId: "synthetic-account-1" };
const NOW = "2026-12-10T03:00:00.000Z";

function depsOver(repo: Repository): AppDeps {
  return { repo, now: () => NOW };
}

async function viewOf(repo: Repository, assessmentId: string): Promise<AssessmentView> {
  const view = await getAssessmentView(depsOver(repo), assessmentId);
  if (view === undefined) {
    throw new Error(`there is no assessment ${assessmentId}`);
  }
  return view;
}

function stateOf(view: AssessmentView, artifactName: string): FindingState {
  const state = view.findings.find((candidate) => candidate.finding.artifactName === artifactName);
  if (state === undefined) {
    throw new Error(`there is no finding for ${artifactName}`);
  }
  return state;
}

function liveVerdictsOf(states: FindingState[]): { artifact: string; verdict: string; reasonCode: string; basis: string | null }[] {
  return states.map(({ finding, live }) => ({ artifact: finding.artifactName, verdict: live.verdict, reasonCode: live.reasonCode, basis: live.basis }));
}

// sample bundle. Where the table names no basis, it follows from the plan's
// reconcile algorithm: null for a verdict of steps 2 and 5, and a server check for
// VERIFIED and CONFLICT.
const SAMPLE_VERDICTS = [
  { artifact: "plan-a", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" },
  { artifact: "order-b", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" },
  { artifact: "plan-c", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" },
  { artifact: "order-d", verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" },
  { artifact: "order-e", verdict: "REVALIDATE", reasonCode: "ARTIFACT_REVISION_CHANGED", basis: null },
  { artifact: "integration-f", verdict: "UNKNOWN", reasonCode: "APPLICABILITY_UNRESOLVED", basis: null },
  { artifact: "case-t", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "SIMULATED" },
];

async function importedSample(repo: Repository): Promise<string> {
  const { assessmentId } = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");
  return assessmentId;
}

test("the sample bundle is the plan's: its name, seven artifacts, two spec pairs, eight seeds and seven mappings", () => {
  const bundle = buildSampleBundle();
  expect(bundle.name).toBe("Meridian sample migration");
  expect(bundle.artifacts.map((artifact) => [artifact.name, artifact.revisions.length])).toEqual([
    ["plan-a", 1],
    ["order-b", 1],
    ["plan-c", 1],
    ["order-d", 2],
    ["order-e", 2],
    ["integration-f", 1],
    ["case-t", 1],
  ]);
  expect(bundle.specPairs.map((pair) => [pair.synthetic, pair.source.sourceUrl, pair.target.sourceUrl])).toEqual([
    [false, "https://packages.fhir.org/hl7.fhir.us.core/3.1.1", "https://packages.fhir.org/hl7.fhir.us.core/6.1.0"],
    [true, "synthetic", "synthetic"],
  ]);
  expect(bundle.evidence).toEqual([
    { kind: "CHECK", artifactName: "plan-a", revision: 0, against: "SOURCE", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "order-b", revision: 0, against: "SOURCE", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "plan-c", revision: 0, against: "TARGET", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "order-d", revision: 0, against: "SOURCE", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "order-d", revision: 1, against: "TARGET", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "order-e", revision: 0, against: "SOURCE", profileCanonical: US_CORE, elementId: REQUESTER },
    { kind: "CHECK", artifactName: "integration-f", revision: 0, against: "SOURCE", profileCanonical: US_CORE, elementId: REQUESTER },
    {
      kind: "IMPORT",
      artifactName: "case-t",
      revision: 0,
      profileCanonical: SYNTHETIC,
      elementId: CASE_T.elementId,
      result: "PASS",
      evaluator: { name: "partner-test-harness", version: "2.3" },
      executionRef: "sample:partner-run-0042",
      // A UTC timestamp, where the plan has the date only.
      executedAt: "2025-11-03T00:00:00Z",
      approved: true,
    },
  ]);
  expect(bundle.mappings).toEqual([
    { artifactName: "plan-a", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "APPLICABLE" },
    { artifactName: "order-b", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "APPLICABLE" },
    { artifactName: "plan-c", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "APPLICABLE" },
    { artifactName: "order-d", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "APPLICABLE" },
    { artifactName: "order-e", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "APPLICABLE" },
    { artifactName: "integration-f", profileCanonical: US_CORE, elementId: REQUESTER, applicability: "UNRESOLVED" },
    { artifactName: "case-t", profileCanonical: SYNTHETIC, elementId: CASE_T.elementId, applicability: "APPLICABLE" },
  ]);
});

// Every sample artifact is synthetic and has these fields, and the requester where
// the table says that it is there.
test("the sample artifacts are the plan's synthetic medication requests", () => {
  const revisionsOf = (name: string): unknown[] => buildSampleBundle().artifacts.find((artifact) => artifact.name === name)?.revisions ?? [];
  expect(revisionsOf("plan-a")).toEqual([medicationRequest({ intent: "plan", requester: PRACTITIONER })]);
  expect(revisionsOf("order-b")).toEqual([medicationRequest({ intent: "order", requester: PRACTITIONER })]);
  expect(revisionsOf("plan-c")).toEqual([medicationRequest({ intent: "plan" })]);
  expect(revisionsOf("order-d")).toEqual([medicationRequest({ intent: "order", requester: PRACTITIONER }), medicationRequest({ intent: "order" })]);
  expect(revisionsOf("order-e")).toEqual([
    medicationRequest({ intent: "order", requester: PRACTITIONER }),
    medicationRequest({ intent: "order", requester: PRACTITIONER, note: [{ text: "Synthetic: dose adjusted" }] }),
  ]);
  expect(revisionsOf("integration-f")).toEqual([medicationRequest({ intent: "order", requester: PRACTITIONER })]);
  expect(revisionsOf("case-t")).toEqual([CASE_T.artifactMissing]);
});

test("sample bundle produces the expected verdicts", async () => {
  const repo = new MemoryRepository();
  const imported = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");
  expect(imported.created).toBe(true);
  // 128 bits behind a prefix (V12-07).
  expect(imported.assessmentId).toMatch(/^a_[0-9a-f]{32}$/);

  const view = await viewOf(repo, imported.assessmentId);
  expect(liveVerdictsOf(view.findings)).toEqual(SAMPLE_VERDICTS);
  expect(view.summary).toEqual({ STILL_VALID: 3, NEEDS_ACTION: 3, NEEDS_CONTEXT: 1, EXCLUDED: 0 });
  expect(view.findings.every((state) => !state.stale)).toBe(true);
  expect(view.findings.every((state) => /^f_[0-9a-f]{32}$/.test(state.finding.id))).toBe(true);
  expect(view.specs).toEqual([
    { profileCanonical: US_CORE, sourceVersion: "3.1.1", targetVersion: "6.1.0", label: "PUBLISHED" },
    { profileCanonical: SYNTHETIC, sourceVersion: "1.0.0", targetVersion: "2.0.0", label: "SYNTHETIC" },
  ]);
});


test("the import records each finding with one history entry, and the assessment with its versions and provenance", async () => {
  const repo = new MemoryRepository();
  const view = await viewOf(repo, await importedSample(repo));

  expect(view.assessment).toMatchObject({
    name: "Meridian sample migration",
    origin: "BUNDLED",
    createdAt: NOW,
    createdBy: "synthetic-account-1",
    versions: CURRENT_VERSIONS,
    revision: 1,
  });
  expect(view.assessment.specPairs.map((pair) => [pair.label, pair.sourceProvenance, pair.targetProvenance])).toEqual([
    [
      "PUBLISHED",
      { sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/3.1.1", accessedAt: "2026-12-09" },
      { sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/6.1.0", accessedAt: "2026-12-09" },
    ],
    ["SYNTHETIC", { sourceUrl: "synthetic" }, { sourceUrl: "synthetic" }],
  ]);

  const orderD = stateOf(view, "order-d");
  const [, fixedRevision] = buildSampleBundle().artifacts.find((artifact) => artifact.name === "order-d")?.revisions ?? [];
  expect(orderD.finding.recorded).toMatchObject({
    verdict: "CONFLICT",
    reasonCode: "CURRENT_CHECK_FAILED",
    basis: "SERVER_CHECK",
    // The mapping points at the last revision of the artifact.
    artifactHash: hashJson(fixedRevision),
    targetSpecHash: normalizeSnapshot(raw610).hash,
    constraintHash: constraintHash(R610),
  });
  expect(orderD.finding.history).toEqual([
    { ...orderD.finding.recorded, at: NOW, actor: "synthetic-account-1", versions: CURRENT_VERSIONS, trigger: "IMPORT" },
  ]);
  expect(orderD.finding.revision).toBe(1);
  expect(orderD.finding.remediation).toBeUndefined();
});

test("the evidence of a CHECK seed is a server check by the known evaluator, bound to the spec and the constraint it ran against", async () => {
  const repo = new MemoryRepository();
  const assessmentId = await importedSample(repo);
  const evidence = await repo.listEvidence(assessmentId, "order-d");
  const [firstRevision, secondRevision] = buildSampleBundle().artifacts.find((artifact) => artifact.name === "order-d")?.revisions ?? [];

  expect(evidence.map((record) => [record.artifactHash, record.specHash, record.proven, record.provenance, record.evaluator])).toEqual([
    [hashJson(firstRevision), normalizeSnapshot(raw311).hash, { kind: "EXACT", count: 1, intent: "order" }, { origin: "SERVER_CHECK" }, KNOWN_EVALUATOR],
    [hashJson(secondRevision), normalizeSnapshot(raw610).hash, { kind: "EXACT", count: 0, intent: "order" }, { origin: "SERVER_CHECK" }, KNOWN_EVALUATOR],
  ]);
  expect(evidence[1]?.constraintHash).toBe(constraintHash(R610));
  expect(evidence.every((record) => /^e_[0-9a-f]{32}$/.test(record.id))).toBe(true);
  expect(evidence.every((record) => record.createdAt === NOW && record.createdBy === "synthetic-account-1")).toBe(true);
});

// The observation of an attested run is the whole range that the source rule
// allows, and from the sample it is simulated evidence.
test("the evidence of the sample's IMPORT seed is simulated and says what the source rule allows", async () => {
  const repo = new MemoryRepository();
  const assessmentId = await importedSample(repo);
  const [attested] = await repo.listEvidence(assessmentId, "case-t");
  expect(attested).toMatchObject({
    proven: { kind: "INTERVAL", min: 0, max: "*" },
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { origin: "SIMULATED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
    specHash: normalizeSnapshot(syntheticV1).hash,
    artifactHash: hashJson(CASE_T.artifactMissing),
  });
});

test("importing an identical bundle is idempotent", async () => {
  const repo = new MemoryRepository();
  const first = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");
  const evidenceBefore = await repo.listEvidence(first.assessmentId, "order-d");
  const findingsBefore = await repo.listFindings(first.assessmentId);

  const observed = observedRepo(repo);
  const second = await importBundle(depsOver(observed.repo), buildSampleBundle(), ACTOR, "BUNDLED");

  expect(second).toEqual({ assessmentId: first.assessmentId, created: false });
  expect(observed.writes).toEqual([]);
  expect(await repo.listAssessments()).toHaveLength(1);
  expect(await repo.listEvidence(first.assessmentId, "order-d")).toEqual(evidenceBefore);
  expect(await repo.listFindings(first.assessmentId)).toEqual(findingsBefore);
  expect(findingsBefore.map((finding) => finding.history.length)).toEqual([1, 1, 1, 1, 1, 1, 1]);
});

// R05 (V12-07).
test("same bundle as CUSTOM and BUNDLED stays separate", async () => {
  const repo = new MemoryRepository();
  const bundled = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");
  const custom = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "CUSTOM");

  expect(custom.created).toBe(true);
  expect(custom.assessmentId).not.toBe(bundled.assessmentId);
  expect(await repo.listAssessments()).toHaveLength(2);
  expect((await viewOf(repo, bundled.assessmentId)).specs.map((spec) => spec.label)).toEqual(["PUBLISHED", "SYNTHETIC"]);
  expect((await viewOf(repo, custom.assessmentId)).specs.map((spec) => spec.label)).toEqual(["CUSTOM", "CUSTOM"]);
  expect((await repo.listEvidence(bundled.assessmentId, "case-t")).map((record) => record.provenance.origin)).toEqual(["SIMULATED"]);
  expect((await repo.listEvidence(custom.assessmentId, "case-t")).map((record) => record.provenance)).toEqual([
    { origin: "ADMIN_ATTESTED", approvedBy: "synthetic-account-1", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  ]);
  // An attested run that an admin approved is trusted by policy, so the verdict is the same and
  // its basis is not.
  expect(liveVerdictsOf([stateOf(await viewOf(repo, custom.assessmentId), "case-t")])).toEqual([
    { artifact: "case-t", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "ADMIN_ATTESTED" },
  ]);
});

// AT07: the fixture is a bundle as a user would upload it, so it carries the two definitions.
test("the synthetic tightening bundle carries the bundled synthetic definitions", () => {
  expect(tighteningBundle.specPairs).toEqual([
    {
      synthetic: true,
      source: { structureDefinition: syntheticV1, sourceUrl: "synthetic" },
      target: { structureDefinition: syntheticV2, sourceUrl: "synthetic" },
    },
  ]);
});

test("synthetic tightening bundle yields a different mix without code changes", async () => {
  const repo = new MemoryRepository();
  const { assessmentId } = await importBundle(depsOver(repo), tighteningBundle, ACTOR, "CUSTOM");
  const view = await viewOf(repo, assessmentId);
  expect(liveVerdictsOf(view.findings)).toEqual([
    { artifact: "x", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" },
    { artifact: "y", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "ADMIN_ATTESTED" },
    { artifact: "z", verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK" },
  ]);
  expect(view.summary).toEqual({ STILL_VALID: 1, NEEDS_ACTION: 2, NEEDS_CONTEXT: 0, EXCLUDED: 0 });
});

function deeplyNested(levels: number): unknown {
  let value: unknown = "synthetic";
  for (let level = 0; level < levels; level += 1) {
    value = { nested: value };
  }
  return value;
}

function tighteningWith(changed: Record<string, unknown>): Record<string, unknown> {
  return { ...structuredClone(tighteningBundle), ...changed };
}

const X_REVISION = medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] });

// A valid bundle with the artifact x only, and what a row changes in it.
function xOnly(changed: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Synthetic tightening (x)",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "x", revisions: [X_REVISION] }],
    evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE)],
    mappings: [mapping("x", SYNTHETIC, DOSAGE)],
    ...changed,
  };
}


// Check both timestamps and the evidence limit per artifact. Each bundle differs from a valid one in the one thing that its name says.
const INVALID_BUNDLES: { name: string; bundle: unknown; message?: RegExp }[] = [
  { name: "a mapping to an artifact that is not in the bundle", bundle: tighteningWith({ mappings: [mapping("w", SYNTHETIC, DOSAGE)] }) },
  { name: "a mapping to a profile that is not in the bundle", bundle: tighteningWith({ mappings: [mapping("x", US_CORE, DOSAGE)] }) },
  { name: "a seed with a revision index that the artifact does not have", bundle: tighteningWith({ evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE, 1)] }) },
  { name: "a seed with a revision index that is no whole number", bundle: tighteningWith({ evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE, 0.5)] }) },
  { name: "a seed for an artifact that is not in the bundle", bundle: tighteningWith({ evidence: [checkSeed("w", "SOURCE", SYNTHETIC, DOSAGE)] }) },
  { name: "two spec pairs with one canonical", bundle: tighteningWith({ specPairs: [syntheticPair(), syntheticPair()] }) },
  { name: "no mapping", bundle: tighteningWith({ mappings: [] }) },
  {
    name: "a source and a target of different profiles",
    bundle: tighteningWith({ specPairs: [{ synthetic: false, source: syntheticPair().source, target: usCorePair().target }] }),
    // The text names neither canonical.
    message: /^Source and target profiles differ\.$/,
  },
  { name: "a seed with a property that a seed does not have", bundle: tighteningWith({ evidence: [{ ...checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE), trusted: true }] }) },
  { name: "an artifact name with a capital letter and a space", bundle: xOnly({ artifacts: [{ name: "Order D", revisions: [X_REVISION] }] }) },
  { name: "two artifacts with one name", bundle: xOnly({ artifacts: [{ name: "x", revisions: [X_REVISION] }, { name: "x", revisions: [X_REVISION] }] }) },
  { name: "two mappings of one artifact to one element", bundle: tighteningWith({ mappings: [mapping("x", SYNTHETIC, DOSAGE), mapping("x", SYNTHETIC, DOSAGE)] }) },
  { name: "an attested run without an execution reference", bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executionRef: undefined })] }) },
  { name: "an attested run whose time is a date only", bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt: "2025-11-03" })] }) },
  // An instant may have a zone and up to three digits of a second, and nothing finer.
  {
    name: "an attested run whose time is finer than a millisecond",
    bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt: "2025-11-03T00:00:00.0001Z" })] }),
    message: /^The bundle is not valid at evidence\.0\.executedAt\.$/,
  },
  { name: "an attested run whose time has no zone", bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt: "2025-11-03T00:00:00" })] }) },
  {
    name: "an attested run on a day that does not exist",
    bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt: "2025-02-30T00:00:00Z" })] }),
  },
  { name: "an attested run that did not pass", bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE, { result: "FAIL" })] }) },
  {
    name: "an attested run against a conditional source rule",
    bundle: {
      name: "Synthetic conditional bundle",
      specPairs: [{ synthetic: false, source: { structureDefinition: raw610, sourceUrl: "synthetic" }, target: { structureDefinition: raw610, sourceUrl: "synthetic" } }],
      artifacts: [{ name: "order-b", revisions: [medicationRequest({ intent: "order", requester: PRACTITIONER })] }],
      evidence: [importSeed("order-b", US_CORE, REQUESTER)],
      mappings: [mapping("order-b", US_CORE, REQUESTER)],
    },
    message: /^Attested evidence against a conditional rule is not supported\.$/,
  },
  { name: "a check seed for a rule that is not supported", bundle: tighteningWith({ evidence: [checkSeed("x", "SOURCE", SYNTHETIC, "MedicationRequest.intent")] }) },
  { name: "a revision that is no object", bundle: xOnly({ artifacts: [{ name: "x", revisions: ["MedicationRequest"] }] }) },
  { name: "a revision without a resource type", bundle: xOnly({ artifacts: [{ name: "x", revisions: [{ status: "active" }] }] }) },
  {
    name: "a check seed for a revision of another resource type than the rule is about",
    bundle: xOnly({
      artifacts: [
        { name: "x", revisions: [X_REVISION] },
        { name: "w", revisions: [{ resourceType: "Patient" }] },
      ],
      evidence: [checkSeed("w", "SOURCE", SYNTHETIC, DOSAGE)],
    }),
    message: /^Revision must be a MedicationRequest resource\.$/,
  },
  // The artifact of a mapping is a resource of the
  // type that the claim is about. An artifact is one resource through all its revisions, so every
  // revision has that type.
  {
    name: "a mapping of a Patient artifact to a claim about a MedicationRequest",
    bundle: xOnly({ artifacts: [{ name: "x", revisions: [{ resourceType: "Patient" }] }], evidence: [] }),
    message: /^The bundle is not valid at mappings\.0\.elementId\.$/,
  },
  {
    name: "a mapping of an artifact whose first revision is a resource of another type",
    bundle: xOnly({ artifacts: [{ name: "x", revisions: [{ resourceType: "Patient" }, X_REVISION] }], evidence: [] }),
    message: /^The bundle is not valid at mappings\.0\.elementId\.$/,
  },
  {
    name: "a revision of more than 100,000 bytes",
    bundle: xOnly({ artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order", note: [{ text: "x".repeat(100_000) }] })] }] }),
  },
  { name: "a bundle that is nested 30 levels deep", bundle: xOnly({ artifacts: [{ name: "x", revisions: [deeplyNested(30)] }] }), message: /nested too deeply/ },
  { name: "a StructureDefinition without a snapshot", bundle: tighteningWith({ specPairs: [{ ...syntheticPair(), target: { structureDefinition: { ...syntheticV2, snapshot: undefined }, sourceUrl: "synthetic" } }] }), message: /has no snapshot/ },
  // An artifact takes 10 seeds, as many as the evidence records that the repository keeps
  // for it, so the eleventh seed is the one that is refused.
  {
    name: "more evidence for one artifact than the repository keeps",
    bundle: tighteningWith({
      evidence: Array.from({ length: 11 }, (_, index) => importSeed("y", SYNTHETIC, DOSAGE, { executionRef: `sample:partner-run-${String(index)}` })),
    }),
    message: /^The bundle is not valid at evidence\.10\.$/,
  },
  // The id of evidence does not say who approved it, so a run that a bundle gives
  // once as approved and once as not would be one record with two contents.
  {
    name: "one attested run that is given once as approved and once as not approved",
    bundle: tighteningWith({ evidence: [importSeed("y", SYNTHETIC, DOSAGE), importSeed("y", SYNTHETIC, DOSAGE, { approved: false })] }),
    message: /^The bundle is not valid at evidence.1.$/,
  },
  // accessedAt is a valid calendar date, YYYY-MM-DD, and no instant.
  {
    name: "a spec that was accessed at an instant, not on a date",
    bundle: tighteningWith({ specPairs: [{ ...syntheticPair(), source: { ...syntheticPair().source, accessedAt: "2026-12-09T00:00:00.000Z" } }] }),
    message: /^The bundle is not valid at specPairs.0.source.accessedAt.$/,
  },
  { name: "a spec that was accessed on a day that does not exist", bundle: tighteningWith({ specPairs: [{ ...syntheticPair(), source: { ...syntheticPair().source, accessedAt: "2026-02-30" } }] }) },
  { name: "a spec whose date of access has the day first", bundle: tighteningWith({ specPairs: [{ ...syntheticPair(), source: { ...syntheticPair().source, accessedAt: "09-12-2026" } }] }) },
  {
    name: "a target spec whose date of access is free text",
    bundle: tighteningWith({ specPairs: [{ ...syntheticPair(), target: { ...syntheticPair().target, accessedAt: "last week" } }] }),
    message: /^The bundle is not valid at specPairs.0.target.accessedAt.$/,
  },
  { name: "a value that is no bundle", bundle: "Meridian sample migration" },
];

test.each(INVALID_BUNDLES)("a bundle with $name is rejected before any write", async ({ bundle, message }) => {
  const observed = observedRepo(new MemoryRepository());
  const rejection: unknown = await importBundle(depsOver(observed.repo), bundle, ACTOR, "CUSTOM").then(
    () => {
      throw new Error("the import was not refused");
    },
    (reason: unknown) => reason,
  );
  expect(rejection).toBeInstanceOf(InputError);
  if (message !== undefined) {
    expect(rejection).toHaveProperty("message", expect.stringMatching(message));
  }
  expect(observed.writes).toEqual([]);
});

// A bundle takes 8 artifacts, 16 mappings and 32 evidence seeds. A bundle of the three rows
// below is over one of these and within the other two, and none of its artifacts has more than
// the 10 seeds that one artifact takes.
const NINE_NAMES = Array.from({ length: 9 }, (_, index) => `sized-${String(index + 1)}`);
const EIGHT_NAMES = NINE_NAMES.slice(0, 8);

function sizedBundle(names: string[], mappings: Record<string, unknown>[], evidence: Record<string, unknown>[]): Record<string, unknown> {
  return { name: "Synthetic sized bundle", specPairs: [syntheticPair()], artifacts: names.map((name) => ({ name, revisions: [X_REVISION] })), evidence, mappings };
}

function dosageMappings(names: string[]): Record<string, unknown>[] {
  return names.map((name) => mapping(name, SYNTHETIC, DOSAGE));
}

function attestedRuns(artifactName: string, count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => importSeed(artifactName, SYNTHETIC, DOSAGE, { executionRef: `sample:${artifactName}:run-${String(index)}` }));
}

// The error of a bundle that fails its schema names the path of the first
// field that is wrong, and nothing that the bundle holds.
test.each([
  { name: "nine artifacts", bundle: sizedBundle(NINE_NAMES, dosageMappings(NINE_NAMES), []), path: "artifacts" },
  {
    name: "17 mappings",
    bundle: sizedBundle(EIGHT_NAMES, [...dosageMappings(EIGHT_NAMES), ...EIGHT_NAMES.map((name) => mapping(name, SYNTHETIC, "MedicationRequest.intent")), mapping("sized-1", SYNTHETIC, REQUESTER)], []),
    path: "mappings",
  },
  {
    name: "33 seeds, at most five of them for one artifact",
    bundle: sizedBundle(EIGHT_NAMES, dosageMappings(EIGHT_NAMES), [...EIGHT_NAMES.flatMap((name) => attestedRuns(name, 4)), importSeed("sized-1", SYNTHETIC, DOSAGE, { executionRef: "sample:sized-1:run-4" })]),
    path: "evidence",
  },
  { name: "a seed property that is not allowed", bundle: tighteningWith({ evidence: [{ ...checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE), trusted: true }] }), path: "evidence.0" },
  { name: "a wrong artifact name", bundle: xOnly({ artifacts: [{ name: "Order D", revisions: [X_REVISION] }] }), path: "artifacts.0.name" },
  { name: "no mapping", bundle: tighteningWith({ mappings: [] }), path: "mappings" },
  { name: "a mapping to an artifact that is not there", bundle: tighteningWith({ mappings: [mapping("x", SYNTHETIC, DOSAGE), mapping("w", SYNTHETIC, DOSAGE)] }), path: "mappings.1.artifactName" },
  { name: "a revision index out of range", bundle: tighteningWith({ evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE, 1)] }), path: "evidence.0.revision" },
])("the error for a bundle with $name names the path $path", async ({ bundle, path }) => {
  await expect(importBundle(depsOver(new MemoryRepository()), bundle, ACTOR, "CUSTOM")).rejects.toThrow(`The bundle is not valid at ${path}.`);
});

// A revision has at most 100,000 bytes of JSON text.
function revisionOfBytes(bytes: number): Record<string, unknown> {
  const withEmptyText = medicationRequest({ intent: "order", dosageInstruction: [{ text: "" }] });
  const padding = bytes - new TextEncoder().encode(JSON.stringify(withEmptyText)).length;
  return medicationRequest({ intent: "order", dosageInstruction: [{ text: "x".repeat(padding) }] });
}

test("a revision of exactly 100,000 bytes is imported, and one byte more is not", async () => {
  const repo = new MemoryRepository();
  const atTheLimit = xOnly({ artifacts: [{ name: "x", revisions: [revisionOfBytes(100_000)] }] });
  const oneByteMore = xOnly({ artifacts: [{ name: "x", revisions: [revisionOfBytes(100_001)] }] });
  expect((await importBundle(depsOver(repo), atTheLimit, ACTOR, "CUSTOM")).created).toBe(true);
  await expect(importBundle(depsOver(repo), oneByteMore, ACTOR, "CUSTOM")).rejects.toThrow("The bundle is not valid at artifacts.0.revisions.0.");
});

test("unapproved custom import is untrusted", async () => {
  const repo = new MemoryRepository();
  const bundle = tighteningWith({
    artifacts: [{ name: "y", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [importSeed("y", SYNTHETIC, DOSAGE, { approved: false })],
    mappings: [mapping("y", SYNTHETIC, DOSAGE)],
  });
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");

  expect((await repo.listEvidence(assessmentId, "y")).map((record) => record.provenance)).toEqual([
    { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  ]);
  expect(liveVerdictsOf((await viewOf(repo, assessmentId)).findings)).toEqual([
    { artifact: "y", verdict: "UNKNOWN", reasonCode: "PROVENANCE_UNTRUSTED", basis: null },
  ]);
});

// Evidence that is not trusted is left out before
// the rest is weighed, so a trusted check beside it counts as it does alone. Answer 5 of
// docs/JUDGE_QA.md says "Insufficient context" only where none of the evidence is trusted.
test("a trusted check beside an unapproved custom import retains the evidence", async () => {
  const repo = new MemoryRepository();
  const bundle = tighteningWith({
    artifacts: [{ name: "y", revisions: [X_REVISION] }],
    evidence: [checkSeed("y", "SOURCE", SYNTHETIC, DOSAGE), importSeed("y", SYNTHETIC, DOSAGE, { approved: false })],
    mappings: [mapping("y", SYNTHETIC, DOSAGE)],
  });
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");

  expect((await repo.listEvidence(assessmentId, "y")).map((record) => record.provenance.origin)).toEqual(["SERVER_CHECK", "ADMIN_ATTESTED"]);
  expect(liveVerdictsOf((await viewOf(repo, assessmentId)).findings)).toEqual([
    { artifact: "y", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" },
  ]);
});

// V12-04: a value that the evaluator cannot read is stored as evidence and counts for nothing.
test("artifact with an invalid shape is not counted", async () => {
  const repo = new MemoryRepository();
  const bundle = requesterBundle("order-b", medicationRequest({ intent: "order", requester: false }), checkSeed("order-b", "TARGET", US_CORE, REQUESTER));
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");

  expect((await repo.listEvidence(assessmentId, "order-b")).map((record) => record.proven.kind)).toEqual(["INVALID_SHAPE"]);
  expect(liveVerdictsOf((await viewOf(repo, assessmentId)).findings)).toEqual([
    { artifact: "order-b", verdict: "UNKNOWN", reasonCode: "INVALID_SHAPE", basis: null },
  ]);
});

test("commit-last recovers a failed import", async () => {
  const repo = new MemoryRepository();
  const failing = observedRepo(repo, failingOnce("putAssessment"));

  await expect(importBundle(depsOver(failing.repo), buildSampleBundle(), ACTOR, "BUNDLED")).rejects.toThrow("synthetic crash");
  expect(await repo.listAssessments()).toEqual([]);
  // The assessment is the last write (plan refinement 29), so everything else was written.
  expect(failing.writes.at(-1)).toBe("putAssessment");
  expect(failing.writes.filter((write) => write === "putFinding")).toHaveLength(7);

  const second = await importBundle(depsOver(failing.repo), buildSampleBundle(), ACTOR, "BUNDLED");
  expect(second.created).toBe(true);
  expect(await repo.listAssessments()).toHaveLength(1);
  expect(await repo.listFindings(second.assessmentId)).toHaveLength(7);
  expect(liveVerdictsOf((await viewOf(repo, second.assessmentId)).findings)).toEqual(SAMPLE_VERDICTS);
});

// The write of the assessment fails five times after its
// id is in the log, and the sixth import commits.
test("R07: an import whose commit fails five times over KVS succeeds at the sixth try, and the assessment is listed once", async () => {
  const store = fakeKv();
  let crashesLeft = 5;
  const crashing = kvWithSetHook(store, (key) => {
    if (/:assessment:a_[0-9a-f]{32}:r:1$/.test(key) && crashesLeft > 0) {
      crashesLeft -= 1;
      return Promise.reject(new Error("synthetic crash"));
    }
    return Promise.resolve();
  });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const request = await openKvsRepository(crashing, "10000", seqGen());
    // A failure of KVS reaches the caller as the cause of a StorageError.
    await expect(importBundle(depsOver(request), buildSampleBundle(), ACTOR, "BUNDLED")).rejects.toHaveProperty("cause.message", "synthetic crash");
  }
  expect(await (await openKvsRepository(store, "10000", seqGen())).listAssessments()).toEqual([]);

  const imported = await importBundle(depsOver(await openKvsRepository(crashing, "10000", seqGen())), buildSampleBundle(), ACTOR, "BUNDLED");
  const later = await openKvsRepository(store, "10000", seqGen());
  expect(imported.created).toBe(true);
  expect(await later.listAssessments()).toHaveLength(1);
  expect(await later.listFindings(imported.assessmentId)).toHaveLength(7);
  expect(await store.get("v1:p:10000:ginitial:log:assessments:2")).toBeUndefined();
});

// An assessment that is there with a finding missing gets the finding back.
test("an import of a bundle whose assessment exists writes the findings that are missing", async () => {
  const inner = new MemoryRepository();
  const assessmentId = await importedSample(inner);
  const lost = (await inner.listFindings(assessmentId)).at(0);
  const observed = observedRepo(inner);
  const putFindings: { id: string; expectedRevision: number | null }[] = [];
  // The repository cannot lose a finding, so this one says that it has not got the first.
  const withoutOne: Repository = {
    ...observed.repo,
    getFinding: (id) => (id === lost?.id ? Promise.resolve(undefined) : inner.getFinding(id)),
    putFinding: (finding, expectedRevision) => {
      putFindings.push({ id: finding.id, expectedRevision });
      return Promise.resolve({ ...finding, revision: 1 });
    },
  };

  expect(await importBundle(depsOver(withoutOne), buildSampleBundle(), ACTOR, "BUNDLED")).toEqual({ assessmentId, created: false });
  expect(putFindings).toEqual([{ id: lost?.id, expectedRevision: null }]);
  expect(observed.writes).toEqual([]);
});

function requesterCheckOnTarget(assessmentId: string, artifactName: string, revision: unknown): EvidenceRecord {
  const content = {
    assessmentId,
    artifactName,
    profileCanonical: US_CORE,
    elementId: REQUESTER,
    artifactHash: hashJson(revision),
    specHash: normalizeSnapshot(raw610).hash,
    constraintHash: constraintHash(R610),
    proven: runTargetedCheck(revision, R610),
    evaluator: KNOWN_EVALUATOR,
    provenance: { origin: "SERVER_CHECK" as const },
  };
  return { ...content, id: evidenceIdFor(content), createdAt: NOW, createdBy: ACTOR.accountId };
}

test("view is read-only and flags stale history", async () => {
  const repo = new MemoryRepository();
  const assessmentId = await importedSample(repo);
  const currentRevision = buildSampleBundle().artifacts.find((artifact) => artifact.name === "order-e")?.revisions.at(-1);
  const passed = await repo.putEvidence(requesterCheckOnTarget(assessmentId, "order-e", currentRevision));

  const observed = observedRepo(repo);
  const view = await viewOf(observed.repo, assessmentId);
  expect(observed.writes).toEqual([]);
  const stale = stateOf(view, "order-e");
  expect(liveVerdictsOf([stale])).toEqual([{ artifact: "order-e", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED", basis: "SERVER_CHECK" }]);
  expect(stale.stale).toBe(true);
  expect(stale.finding.recorded).toMatchObject({ verdict: "REVALIDATE", reasonCode: "ARTIFACT_REVISION_CHANGED" });
  expect(view.summary).toEqual({ STILL_VALID: 4, NEEDS_ACTION: 2, NEEDS_CONTEXT: 1, EXCLUDED: 0 });
  expect(view.findings.filter((state) => state.stale).map((state) => state.finding.artifactName)).toEqual(["order-e"]);

  const states = await runAssessment(depsOver(repo), assessmentId, ACTOR);
  expect(states).toHaveLength(7);
  expect(states.every((state) => !state.stale)).toBe(true);
  const reassessed = stateOf(await viewOf(repo, assessmentId), "order-e");
  expect(reassessed.stale).toBe(false);
  expect(reassessed.finding.revision).toBe(2);
  expect(reassessed.finding.history).toHaveLength(2);
  expect(reassessed.finding.history.at(-1)).toEqual({
    verdict: "VERIFIED",
    reasonCode: "CURRENT_CHECK_PASSED",
    basis: "SERVER_CHECK",
    evidenceIds: [passed.id],
    artifactHash: hashJson(currentRevision),
    targetSpecHash: normalizeSnapshot(raw610).hash,
    constraintHash: constraintHash(R610),
    at: NOW,
    actor: "synthetic-account-1",
    versions: CURRENT_VERSIONS,
    from: "REVALIDATE",

    trigger: "REASSESS",
  });
});

test("a reassessment leaves a finding whose verdict did not change as it was", async () => {
  const repo = new MemoryRepository();
  const assessmentId = await importedSample(repo);
  const observed = observedRepo(repo);
  const states = await runAssessment(depsOver(observed.repo), assessmentId, ACTOR);
  expect(observed.writes).toEqual([]);
  expect(liveVerdictsOf(states)).toEqual(SAMPLE_VERDICTS);
  expect(states.map((state) => state.finding.revision)).toEqual([1, 1, 1, 1, 1, 1, 1]);
});

test("a reassessment of one artifact reads and writes the findings of that artifact only, and keeps the remediation", async () => {
  const repo = new MemoryRepository();
  const assessmentId = await importedSample(repo);
  const before = stateOf(await viewOf(repo, assessmentId), "order-e").finding;
  const remediation = { state: "PENDING_CREATE" as const, correlationKey: "000000000000", startedAt: NOW, forArtifactHash: before.recorded.artifactHash };
  await repo.putFinding({ ...before, remediation }, before.revision);
  const currentRevision = buildSampleBundle().artifacts.find((artifact) => artifact.name === "order-e")?.revisions.at(-1);
  await repo.putEvidence(requesterCheckOnTarget(assessmentId, "order-e", currentRevision));
  await repo.putEvidence(requesterCheckOnTarget(assessmentId, "plan-a", medicationRequest({ intent: "plan", requester: PRACTITIONER })));

  const observed = observedRepo(repo);
  const states = await runAssessment(depsOver(observed.repo), assessmentId, ACTOR, "order-e");

  expect(states.map((state) => state.finding.artifactName)).toEqual(["order-e"]);
  expect(observed.writes).toEqual(["putFinding"]);
  expect(states[0]?.finding.remediation).toEqual(remediation);
  expect(states[0]?.finding.recorded.verdict).toBe("VERIFIED");
  // plan-a was not asked for, so its stored verdict is still the one of the import.
  expect(stateOf(await viewOf(repo, assessmentId), "plan-a")).toMatchObject({ stale: true, finding: { revision: 1 } });
});

test("a reassessment of an assessment that is not there is a NotFoundError, and its view is undefined", async () => {
  const repo = new MemoryRepository();
  await expect(runAssessment(depsOver(repo), "a_00000000000000000000000000000000", ACTOR)).rejects.toBeInstanceOf(NotFoundError);
  expect(await getAssessmentView(depsOver(repo), "a_00000000000000000000000000000000")).toBeUndefined();
});

test("every change event lands in exactly one group", async () => {
  const repo = new MemoryRepository();
  const view = await viewOf(repo, await importedSample(repo));
  const eventCount = view.assessment.changes.reduce((sum, pair) => sum + pair.changes.length, 0);
  const grouped = Object.values(view.changeGroups).flat();

  expect(Object.keys(view.changeGroups).sort()).toEqual(["MAPPED_SUPPORTED", "MAPPED_UNRESOLVED", "NOT_EVALUATED", "SUPPORTED_UNMAPPED"]);
  expect(grouped).toHaveLength(eventCount);
  expect(eventCount).toBeGreaterThan(0);
  expect(grouped.map((entry) => hashJson(entry)).sort()).toEqual(
    view.assessment.changes.flatMap((pair) => pair.changes.map((change) => hashJson({ profileCanonical: pair.profileCanonical, change }))).sort(),
  );
});

// The requester is mapped six times in the sample, five times as applicable. The tightening of
// Case T and the two supported changes of the requester rule are on mapped claims.
test("the supported changes of the sample are on mapped claims", async () => {
  const repo = new MemoryRepository();
  const view = await viewOf(repo, await importedSample(repo));
  expect(view.changeGroups.MAPPED_SUPPORTED).toEqual([
    { profileCanonical: US_CORE, change: { type: "INVARIANT_ADDED", key: "us-core-21", elementId: "MedicationRequest", supported: true } },
    {
      profileCanonical: US_CORE,
      change: { type: "CARDINALITY_CHANGED", elementId: REQUESTER, from: { min: 1, max: 1 }, to: { min: 0, max: 1 }, direction: "RELAXED" },
    },
    { profileCanonical: US_CORE, change: { type: "CONDITION_CHANGED", elementId: REQUESTER, from: [], to: ["us-core-21"] } },
    {
      profileCanonical: SYNTHETIC,
      change: { type: "CARDINALITY_CHANGED", elementId: DOSAGE, from: { min: 0, max: "*" }, to: { min: 1, max: "*" }, direction: "TIGHTENED" },
    },
  ]);
  expect(view.changeGroups.MAPPED_UNRESOLVED).toEqual([]);
  expect(view.changeGroups.SUPPORTED_UNMAPPED).toEqual([]);
});

test("a supported change whose only mapping is unresolved is on a claim that needs context", async () => {
  const repo = new MemoryRepository();
  const bundle = {
    ...requesterBundle("integration-f", medicationRequest({ intent: "order", requester: PRACTITIONER }), checkSeed("integration-f", "SOURCE", US_CORE, REQUESTER)),
    mappings: [mapping("integration-f", US_CORE, REQUESTER, "UNRESOLVED")],
  };
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");
  const view = await viewOf(repo, assessmentId);
  expect(view.changeGroups.MAPPED_SUPPORTED).toEqual([]);
  expect(view.changeGroups.MAPPED_UNRESOLVED.map((entry) => entry.change.type)).toEqual(["INVARIANT_ADDED", "CARDINALITY_CHANGED", "CONDITION_CHANGED"]);
});

// The identity of an assessment includes the versions of the rules that decide what a
// definition means, so a re-import under new rules is a new assessment.
test("the same bundle under registry 0.9.0 and under the current rules gives two assessments, and only the new one is evaluated", async () => {
  const repo = new MemoryRepository();
  const earlierRules = { ...CURRENT_VERSIONS, registry: "0.9.0" };
  const earlier = await importBundle({ ...depsOver(repo), versions: earlierRules }, buildSampleBundle(), ACTOR, "BUNDLED");
  const current = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");

  expect(earlier.created).toBe(true);
  expect(current.created).toBe(true);
  expect(current.assessmentId).not.toBe(earlier.assessmentId);
  expect(await repo.listAssessments()).toHaveLength(2);
  expect(liveVerdictsOf((await viewOf(repo, current.assessmentId)).findings)).toEqual(SAMPLE_VERDICTS);
  expect(liveVerdictsOf((await viewOf(repo, earlier.assessmentId)).findings)).toEqual(
    SAMPLE_VERDICTS.map(({ artifact }) => ({ artifact, verdict: "UNKNOWN", reasonCode: "VERSION_INCOMPATIBLE", basis: null })),
  );
});

test("the id of an assessment depends on the origin and on the normalization and registry versions, and on no other version", () => {
  const bundle = buildSampleBundle();
  const id = assessmentIdFor(bundle, "BUNDLED", CURRENT_VERSIONS);
  expect(assessmentIdFor(buildSampleBundle(), "BUNDLED", CURRENT_VERSIONS)).toBe(id);
  expect(assessmentIdFor(bundle, "BUNDLED", { ...CURRENT_VERSIONS, engine: "0.0.9", evaluator: "0.9.0" })).toBe(id);
  expect(assessmentIdFor(bundle, "CUSTOM", CURRENT_VERSIONS)).not.toBe(id);
  expect(assessmentIdFor(bundle, "BUNDLED", { ...CURRENT_VERSIONS, registry: "0.9.0" })).not.toBe(id);
  expect(assessmentIdFor(bundle, "BUNDLED", { ...CURRENT_VERSIONS, normalization: "0.9.0" })).not.toBe(id);
  expect(assessmentIdFor({ ...bundle, name: "Meridian sample migration 2" }, "BUNDLED", CURRENT_VERSIONS)).not.toBe(id);
});

// An assessment whose registry version is 0.9.0 was made under other rules
// than the ones that run now, so none of its findings is evaluated: each is UNKNOWN /
// VERSION_INCOMPATIBLE with the basis null, before reconcile, and so with no evidence chosen.
// UNKNOWN is in the group "Needs context", and the message is the version warning.
test("F48: every finding of an assessment whose registry version is 0.9.0 is UNKNOWN / VERSION_INCOMPATIBLE", async () => {
  const repo = new MemoryRepository();
  const { assessmentId } = await importBundle({ ...depsOver(repo), versions: { ...CURRENT_VERSIONS, registry: "0.9.0" } }, buildSampleBundle(), ACTOR, "BUNDLED");
  const view = await viewOf(repo, assessmentId);

  expect(view.assessment.versions).toEqual({ ...CURRENT_VERSIONS, registry: "0.9.0" });
  expect(view.findings.map(({ finding, live }) => [finding.artifactName, live.verdict, live.reasonCode, live.basis, live.evidenceIds])).toEqual([
    ["plan-a", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["order-b", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["plan-c", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["order-d", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["order-e", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["integration-f", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
    ["case-t", "UNKNOWN", "VERSION_INCOMPATIBLE", null, []],
  ]);
  expect(new Set(view.findings.map((state) => state.live.explanation))).toEqual(
    new Set(["This assessment was created with an earlier version of ContextGuard's rules. Re-import it to evaluate."]),
  );
  expect(view.summary).toEqual({ STILL_VALID: 0, NEEDS_ACTION: 0, NEEDS_CONTEXT: 7, EXCLUDED: 0 });
});

// A definition is stored once, under the hash of its content, and each import keeps
// where its own copy came from.
test("R12: one StructureDefinition in two bundles with two source URLs is stored once, and each assessment shows its own URL", async () => {
  const observed = observedRepo(new MemoryRepository());
  const mirrored = tighteningWith({
    name: "Synthetic tightening (mirror)",
    specPairs: [
      {
        synthetic: true,
        source: { structureDefinition: syntheticV1, sourceUrl: "https://mirror.example.org/synthetic-v1.json" },
        target: { structureDefinition: syntheticV2, sourceUrl: "https://mirror.example.org/synthetic-v2.json" },
      },
    ],
  });
  const first = await importBundle(depsOver(observed.repo), tighteningBundle, ACTOR, "CUSTOM");
  const second = await importBundle(depsOver(observed.repo), mirrored, ACTOR, "CUSTOM");

  expect(second.created).toBe(true);
  expect(second.assessmentId).not.toBe(first.assessmentId);
  const sourceHash = normalizeSnapshot(syntheticV1).hash;
  expect((await viewOf(observed.repo, first.assessmentId)).assessment.specPairs.map((pair) => [pair.sourceHash, pair.sourceProvenance.sourceUrl])).toEqual([
    [sourceHash, "synthetic"],
  ]);
  expect((await viewOf(observed.repo, second.assessmentId)).assessment.specPairs.map((pair) => [pair.sourceHash, pair.sourceProvenance.sourceUrl])).toEqual([
    [sourceHash, "https://mirror.example.org/synthetic-v1.json"],
  ]);
  expect(await observed.repo.getSpec(sourceHash)).toEqual(normalizeSnapshot(syntheticV1));
});

// The limit is a guard against a regression, counted through the fake KVS. It is no claim
// about speed.
test("D-11: the view of the sample assessment costs at most 150 reads of KVS, and no write", async () => {
  const store = fakeKv();
  const assessmentId = await importedSample(await openKvsRepository(store, "10000", seqGen()));

  const observed = observedKv(store);
  const view = await viewOf(await openKvsRepository(observed.kv, "10000", seqGen()), assessmentId);

  expect(liveVerdictsOf(view.findings)).toEqual(SAMPLE_VERDICTS);
  expect(observed.gets.length).toBeLessThanOrEqual(150);
  expect(observed.sets).toEqual([]);
});

async function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
}

function openRequest(kv: KvLike): Promise<Repository> {
  return openKvsRepository(kv, "10000", seqGen());
}

// Review, finding 1. The caller keeps the object that it gave, and the
// import waits for the repository before it writes. What is stored must be what was hashed and
// checked, whatever the caller does to its object in the meantime.
test("an input that changes while the import waits for the repository does not change what is stored", async () => {
  const inner = new MemoryRepository();
  const revision = medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] });
  const bundle = xOnly({ artifacts: [{ name: "x", revisions: [revision] }] });
  const changingTheInput: Repository = {
    ...observedRepo(inner).repo,
    getAssessment: (id) => {
      delete revision.dosageInstruction;
      return inner.getAssessment(id);
    },
  };

  const { assessmentId } = await importBundle(depsOver(changingTheInput), bundle, ACTOR, "CUSTOM");

  const evidence = (await inner.listEvidence(assessmentId, "x")).at(0);
  const stored = await inner.getArtifact(evidence?.artifactHash ?? "");
  expect(hashJson(stored?.resource)).toBe(stored?.hash);
  expect(evidence?.proven).toEqual(runTargetedCheck(stored?.resource, D1));
  expect(evidence?.proven).toEqual({ kind: "EXACT", count: 1, intent: "order" });
});

// Review, finding 2. A limit that can be known before the first write
// is checked before it, so an import that cannot finish leaves nothing behind.
function largeBundle(source: unknown, target: unknown): Record<string, unknown> {
  return {
    name: "Synthetic large definitions",
    specPairs: [{ synthetic: false, source: { structureDefinition: source, sourceUrl: "synthetic" }, target: { structureDefinition: target, sourceUrl: "synthetic" } }],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [],
    mappings: [mapping("x", LARGE_PROFILE, DOSAGE)],
  };
}

test.each([
  {
    // 550 elements go and 550 come, so the two snapshots fit and the list of 1,100 changes does not.
    name: "a list of changes that is too large to store",
    bundle: largeBundle(definitionWithElements("1.0.0", "a", 550), definitionWithElements("2.0.0", "b", 550)),
    key: /^assessment:a_[0-9a-f]{32}$/,
  },
  {
    name: "a target definition whose snapshot is too large to store",
    bundle: largeBundle(definitionWithElements("1.0.0", "a", 1), definitionWithElements("2.0.0", "a", 700)),
    key: /^spec:[0-9a-f]{64}$/,
  },
])("a bundle with $name is refused before the first write", async ({ bundle, key }) => {
  const observed = observedKv(fakeKv());
  const rejection = await rejectionOf(importBundle(depsOver(await openRequest(observed.kv)), bundle, ACTOR, "CUSTOM"));
  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Too large to store.");
  expect(rejection).toHaveProperty("key", expect.stringMatching(key));
  expect(observed.sets).toHaveLength(0);
});

test("the eleventh import is refused before its first write", async () => {
  const store = fakeKv();
  for (let count = 1; count <= 10; count += 1) {
    await importBundle(depsOver(await openRequest(store)), xOnly({ name: `Synthetic tightening ${String(count)}` }), ACTOR, "CUSTOM");
  }
  const observed = observedKv(store);
  const rejection = await rejectionOf(importBundle(depsOver(await openRequest(observed.kv)), xOnly({ name: "Synthetic tightening 11" }), ACTOR, "CUSTOM"));
  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
  expect(rejection).toHaveProperty("key", "log:assessments");
  expect(observed.sets).toHaveLength(0);
  expect(await (await openRequest(store)).listAssessments()).toHaveLength(10);
});

// For the evidence of one artifact: what is stored already counts with what the
// import would add. The 10 records stand for what an import by another version of the app left.
test("an import that would leave an artifact with more evidence than the repository keeps is refused before its first write", async () => {
  const store = fakeKv();
  const assessmentId = assessmentIdFor(AssessmentBundleSchema.parse(attestedBundle(1)), "CUSTOM", CURRENT_VERSIONS);
  const earlier = await openRequest(store);
  for (let count = 1; count <= 10; count += 1) {
    await earlier.putEvidence(evidenceRecord(`e_earlier-${String(count)}`, { assessmentId, artifactName: "y" }));
  }

  const observed = observedKv(store);
  const rejection = await rejectionOf(importBundle(depsOver(await openRequest(observed.kv)), attestedBundle(1), ACTOR, "CUSTOM"));
  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
  expect(rejection).toHaveProperty("key", `log:evidence:${assessmentId}:y`);
  expect(observed.sets).toHaveLength(0);
});

test("a run that a bundle gives twice in the same way is one evidence record", async () => {
  const repo = new MemoryRepository();
  const bundle = { ...attestedBundle(1), evidence: [importSeed("y", SYNTHETIC, DOSAGE), importSeed("y", SYNTHETIC, DOSAGE)] };
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");
  expect(await repo.listEvidence(assessmentId, "y")).toHaveLength(1);
});

// Review, findings 3 and 4. The id of evidence says which run it is and
// not who brought it in, so a second admin who repeats an import meets the records of the first.
const SECOND_ACTOR: Actor = { accountId: "synthetic-account-2" };

function attestedBundle(seedCount: number): Record<string, unknown> {
  return {
    name: "Synthetic attested runs",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "y", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: Array.from({ length: seedCount }, (_, index) => importSeed("y", SYNTHETIC, DOSAGE, { executionRef: `sample:partner-run-${String(index)}` })),
    mappings: [mapping("y", SYNTHETIC, DOSAGE)],
  };
}

function kvWhoseAssessmentWriteFailsOnce(store: KvLike): KvLike {
  let failed = false;
  return kvWithSetHook(store, (key) => {
    if (/:assessment:a_[0-9a-f]{32}:r:1$/.test(key) && !failed) {
      failed = true;
      return Promise.reject(new Error("synthetic crash"));
    }
    return Promise.resolve();
  });
}

function runOf(record: EvidenceRecord): { executionRef: string | undefined; approvedBy: string | undefined } {
  return record.provenance.origin === "ADMIN_ATTESTED"
    ? { executionRef: record.provenance.executionRef, approvedBy: record.provenance.approvedBy }
    : { executionRef: undefined, approvedBy: undefined };
}

test.each([{ seeds: 10 }, { seeds: 1 }])(
  "an import of $seeds attested runs that a second admin repeats after the first one failed keeps one record for each run, with the first approver",
  async ({ seeds }) => {
    const store = fakeKv();
    const first = importBundle(depsOver(await openRequest(kvWhoseAssessmentWriteFailsOnce(store))), attestedBundle(seeds), ACTOR, "CUSTOM");
    await expect(first).rejects.toHaveProperty("cause.message", "synthetic crash");

    const observed = observedKv(store);
    const second = await importBundle(depsOver(await openRequest(observed.kv)), attestedBundle(seeds), SECOND_ACTOR, "CUSTOM");

    expect(second.created).toBe(true);
    // Neither a record nor a log entry of evidence is written again.
    expect(observed.sets.filter((key) => key.includes(":evidence:"))).toEqual([]);
    const later = await openRequest(store);
    const runs = (await later.listEvidence(second.assessmentId, "y")).map(runOf);
    expect(runs).toEqual(Array.from({ length: seeds }, (_, index) => ({ executionRef: `sample:partner-run-${String(index)}`, approvedBy: "synthetic-account-1" })));
    const view = await viewOf(later, second.assessmentId);
    expect(view.findings.map((state) => state.stale)).toEqual([false]);
    expect(liveVerdictsOf(view.findings)).toEqual([{ artifact: "y", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "ADMIN_ATTESTED" }]);
  },
);

async function loseTheFindingOf(store: KvLike, assessmentId: string): Promise<void> {
  const finding = (await (await openRequest(store)).listFindings(assessmentId)).at(0);
  await store.delete(`v1:p:10000:ginitial:finding:${finding?.id ?? ""}:r:1`);
  await store.delete(`v1:p:10000:ginitial:finding:${finding?.id ?? ""}:head`);
  expect(await (await openRequest(store)).listFindings(assessmentId)).toEqual([]);
}

async function expectRecoveredFindingToNameStoredEvidence(store: KvLike, assessmentId: string): Promise<FindingState> {
  const later = await openRequest(store);
  const storedIds = (await later.listEvidence(assessmentId, "y")).map((record) => record.id);
  const recovered = stateOf(await viewOf(later, assessmentId), "y");
  const named = [...recovered.finding.recorded.evidenceIds, ...recovered.finding.history.flatMap((entry) => entry.evidenceIds)];
  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((id) => !storedIds.includes(id))).toEqual([]);
  expect(recovered.stale).toBe(false);
  return recovered;
}

test("a finding that the import of a second admin recovers names evidence that is stored, and is not stale", async () => {
  const store = fakeKv();
  const first = await importBundle(depsOver(await openRequest(store)), attestedBundle(1), ACTOR, "CUSTOM");
  await loseTheFindingOf(store, first.assessmentId);

  const second = await importBundle(depsOver(await openRequest(store)), attestedBundle(1), SECOND_ACTOR, "CUSTOM");

  expect(second).toEqual({ assessmentId: first.assessmentId, created: false });
  const recovered = await expectRecoveredFindingToNameStoredEvidence(store, first.assessmentId);
  expect(recovered.finding.history.map((entry) => [entry.trigger, entry.actor])).toEqual([["IMPORT", "synthetic-account-2"]]);
});

// The stored evidence is what counts, not the seeds: a check that ran after the first import is
// part of the verdict that the recovered finding records.
test("a recovered finding records the verdict of the evidence that is stored now, not of the seeds alone", async () => {
  const store = fakeKv();
  const first = await importBundle(depsOver(await openRequest(store)), attestedBundle(1), ACTOR, "CUSTOM");
  const revision = medicationRequest({ intent: "order" });
  const checked = {
    assessmentId: first.assessmentId,
    artifactName: "y",
    profileCanonical: SYNTHETIC,
    elementId: DOSAGE,
    artifactHash: hashJson(revision),
    specHash: normalizeSnapshot(syntheticV2).hash,
    constraintHash: constraintHash(D2),
    proven: runTargetedCheck(revision, D2),
    evaluator: KNOWN_EVALUATOR,
    provenance: { origin: "SERVER_CHECK" as const },
  };
  const failedCheck = await (await openRequest(store)).putEvidence({ ...checked, id: evidenceIdFor(checked), createdAt: NOW, createdBy: ACTOR.accountId });
  await loseTheFindingOf(store, first.assessmentId);

  await importBundle(depsOver(await openRequest(store)), attestedBundle(1), SECOND_ACTOR, "CUSTOM");

  const recovered = await expectRecoveredFindingToNameStoredEvidence(store, first.assessmentId);
  expect(recovered.finding.recorded).toMatchObject({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK", evidenceIds: [failedCheck.id] });
});

test("the id of evidence does not depend on who approved it", () => {
  const attested = {
    assessmentId: "a_1",
    artifactName: "y",
    profileCanonical: SYNTHETIC,
    elementId: DOSAGE,
    artifactHash: "artifact-1",
    specHash: "spec-source",
    constraintHash: "constraint-1",
    proven: { kind: "INTERVAL" as const, min: 0, max: "*" as const },
    evaluator: { name: "partner-test-harness", version: "2.3" },
  };
  const run = { origin: "ADMIN_ATTESTED" as const, executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00Z" };
  const id = evidenceIdFor({ ...attested, provenance: { ...run, approvedBy: "synthetic-account-1" } });
  expect(evidenceIdFor({ ...attested, provenance: { ...run, approvedBy: "synthetic-account-2" } })).toBe(id);
  expect(evidenceIdFor({ ...attested, provenance: run })).toBe(id);
  // Which run it was stays part of the id.
  expect(evidenceIdFor({ ...attested, provenance: { ...run, executionRef: "sample:partner-run-0043" } })).not.toBe(id);
  expect(evidenceIdFor({ ...attested, provenance: { ...run, executedAt: "2025-11-04T00:00:00Z" } })).not.toBe(id);
  expect(evidenceIdFor({ ...attested, provenance: { origin: "SIMULATED", executionRef: run.executionRef, executedAt: run.executedAt } })).not.toBe(id);
});

// The time of a run is an instant, and the bundle may write
// it with a zone or with fewer digits. What is stored, and what the ids are made of, is the
// canonical form of that instant.
test("the time of an attested run is stored in its canonical form, also when the bundle gives it with a zone", async () => {
  const repo = new MemoryRepository();
  const bundle = { ...attestedBundle(1), evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt: "2025-11-03T07:00:00+07:00" })] };
  const { assessmentId } = await importBundle(depsOver(repo), bundle, ACTOR, "CUSTOM");

  expect((await repo.listEvidence(assessmentId, "y")).map((record) => record.provenance)).toEqual([
    { origin: "ADMIN_ATTESTED", approvedBy: "synthetic-account-1", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  ]);
});

test("a bundle that writes the same instant in another way is the same assessment", async () => {
  const repo = new MemoryRepository();
  const withTime = (executedAt: string): Record<string, unknown> => ({ ...attestedBundle(1), evidence: [importSeed("y", SYNTHETIC, DOSAGE, { executedAt })] });
  const first = await importBundle(depsOver(repo), withTime("2025-11-03T00:00:00Z"), ACTOR, "CUSTOM");
  const again = await importBundle(depsOver(repo), withTime("2025-11-03T07:00:00.000+07:00"), ACTOR, "CUSTOM");
  const another = await importBundle(depsOver(repo), withTime("2025-11-03T00:00:00.001Z"), ACTOR, "CUSTOM");

  expect(again).toEqual({ assessmentId: first.assessmentId, created: false });
  expect(another.created).toBe(true);
  expect(another.assessmentId).not.toBe(first.assessmentId);
});

// the clock is not input, but a time that the repository would refuse is known before
// the first write as well.
test("an import whose clock is finer than a millisecond is refused before anything is written", async () => {
  const observed = observedRepo(new MemoryRepository());
  const rejection = await rejectionOf(importBundle({ repo: observed.repo, now: () => "2026-12-10T03:00:00.000001Z" }, buildSampleBundle(), ACTOR, "BUNDLED"));
  expect(rejection).toBeInstanceOf(UnstorableValueError);
  expect(observed.writes).toEqual([]);
});

// The assessment log has 20 slots for ten assessments,
// and an import that fails at its last write keeps its slot. Twenty such imports leave no
// assessment and no slot.
test("an import is refused before its first write when every slot of the assessment log is taken by imports that failed", async () => {
  const store = fakeKv();
  const failingAtTheCommit = kvWithSetHook(store, (key) =>
    /:assessment:a_[0-9a-f]{32}:r:1$/.test(key) ? Promise.reject(new Error("synthetic crash")) : Promise.resolve(),
  );
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const failed = importBundle(depsOver(await openRequest(failingAtTheCommit)), xOnly({ name: `Synthetic tightening ${String(attempt)}` }), ACTOR, "CUSTOM");
    await expect(failed).rejects.toHaveProperty("cause.message", "synthetic crash");
  }
  expect(await (await openRequest(store)).listAssessments()).toEqual([]);

  const observed = observedKv(store);
  const rejection = await rejectionOf(importBundle(depsOver(await openRequest(observed.kv)), xOnly({ name: "Synthetic tightening 21" }), ACTOR, "CUSTOM"));

  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
  expect(rejection).toHaveProperty("key", "log:assessments");
  expect(observed.sets).toHaveLength(0);
});

// Request B stores the evidence of the same bundle
// between the moment request A saw that it was not stored and A's own write of it, and then fails
// before it writes a finding. A's write meets a key that exists. The record there is the same
// evidence, so A goes on with it, and the approver stays the one of the record: B.
test("an import whose evidence another request stores first, while the import is writing it, goes on with that record and its approver", async () => {
  const store = fakeKv();
  const failingAtTheFindings = kvWithSetHook(store, (key) =>
    key.includes(":log:findings:") ? Promise.reject(new Error("synthetic crash")) : Promise.resolve(),
  );
  let otherRequestRan = false;
  let outcomeOfTheOther: unknown;
  const whileTheEvidenceIsWritten = kvWithSetHook(store, async (key) => {
    if (key.includes(":log:evidence:") && !otherRequestRan) {
      otherRequestRan = true;
      outcomeOfTheOther = await rejectionOf(importBundle(depsOver(await openRequest(failingAtTheFindings)), attestedBundle(1), SECOND_ACTOR, "CUSTOM"));
    }
  });

  const first = await importBundle(depsOver(await openRequest(whileTheEvidenceIsWritten)), attestedBundle(1), ACTOR, "CUSTOM");

  expect(outcomeOfTheOther).toHaveProperty("cause.message", "synthetic crash");
  expect(first.created).toBe(true);
  const later = await openRequest(store);
  expect((await later.listEvidence(first.assessmentId, "y")).map(runOf)).toEqual([
    { executionRef: "sample:partner-run-0", approvedBy: "synthetic-account-2" },
  ]);
  const view = await viewOf(later, first.assessmentId);
  expect(view.findings.map((state) => state.stale)).toEqual([false]);
  expect(liveVerdictsOf(view.findings)).toEqual([{ artifact: "y", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "ADMIN_ATTESTED" }]);
});

// The same finding in the reviewer's own order.
// Request A has read that no evidence is stored, and it is held before it
// enters putEvidence. Request B imports the same bundle as a second admin, stores the attestation
// and fails before it writes a finding. A goes on: the repository gives it B's record, and the
// approver stays B.
test("an import that is held before putEvidence goes on with the record that another request stored meanwhile, and keeps its approver", async () => {
  const store = fakeKv();
  const failingAtTheFindings = kvWithSetHook(store, (key) =>
    key.includes(":log:findings:") ? Promise.reject(new Error("synthetic crash")) : Promise.resolve(),
  );
  let otherRequestRan = false;
  let outcomeOfTheOther: unknown;
  const heldBeforePutEvidence = repoWithWriteHook(await openRequest(store), async (write) => {
    if (write === "putEvidence" && !otherRequestRan) {
      otherRequestRan = true;
      outcomeOfTheOther = await rejectionOf(importBundle(depsOver(await openRequest(failingAtTheFindings)), attestedBundle(1), SECOND_ACTOR, "CUSTOM"));
    }
  });

  const first = await importBundle(depsOver(heldBeforePutEvidence), attestedBundle(1), ACTOR, "CUSTOM");

  expect(outcomeOfTheOther).toHaveProperty("cause.message", "synthetic crash");
  expect(first.created).toBe(true);
  const later = await openRequest(store);
  expect((await later.listEvidence(first.assessmentId, "y")).map(runOf)).toEqual([
    { executionRef: "sample:partner-run-0", approvedBy: "synthetic-account-2" },
  ]);
  const view = await viewOf(later, first.assessmentId);
  expect(view.findings.map((state) => state.stale)).toEqual([false]);
  expect(liveVerdictsOf(view.findings)).toEqual([{ artifact: "y", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT", basis: "ADMIN_ATTESTED" }]);
});

// Review, finding 5. This test changes what the first call gave, so it is
// the last one of the file: before the fix the change reached the JSON modules that every call
// shares.
test("the sample bundle is a new copy at every call", async () => {
  const first = buildSampleBundle();
  for (const artifact of first.artifacts) {
    for (const revision of artifact.revisions) {
      if (typeof revision === "object" && revision !== null) {
        Reflect.deleteProperty(revision, "requester");
        Object.assign(revision, { intent: "option" });
      }
    }
  }
  for (const pair of first.specPairs) {
    Object.assign(pair.target, { structureDefinition: { resourceType: "Patient" } });
  }
  first.evidence.length = 0;

  const repo = new MemoryRepository();
  const { assessmentId } = await importBundle(depsOver(repo), buildSampleBundle(), ACTOR, "BUNDLED");
  const view = await viewOf(repo, assessmentId);
  expect(liveVerdictsOf([stateOf(view, "order-b")])).toEqual([{ artifact: "order-b", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" }]);
  expect(view.summary).toEqual({ STILL_VALID: 3, NEEDS_ACTION: 3, NEEDS_CONTEXT: 1, EXCLUDED: 0 });
});
