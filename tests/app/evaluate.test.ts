import { expect, test } from "vitest";

import { CURRENT_VERSIONS, evaluateFinding } from "../../src/app/evaluate";
import { KNOWN_EVALUATOR } from "../../src/app/trust";
import type { AssessmentMapping, EvidenceRecord, LiveVerdict, Recorded, Versions } from "../../src/app/types";
import { hashJson } from "../../src/engine/canonical";
import { runTargetedCheck } from "../../src/engine/check";
import { constraintHash } from "../../src/engine/constraint";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { ElementConstraint, SpecSnapshot } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { DOSAGE, PRACTITIONER, REQUESTER, SYNTHETIC, US_CORE, medicationRequest } from "../helpers/bundles";
import { withElementFields } from "../helpers/raw-definition";
import { D1, D2, R311, R610 } from "../helpers/sample-constraints";

const S311 = normalizeSnapshot(raw311);
const S610 = normalizeSnapshot(raw610);
const SD1 = normalizeSnapshot(syntheticV1);
const SD2 = normalizeSnapshot(syntheticV2);

// Copy.
const BASE_LIMITATIONS = [
  "Checks cardinality and selected invariants only.",
  "Does not establish full US Core or FHIR conformance.",
  "Evidence applies to this artifact revision only.",
];

function mappingOf(artifactName: string, revision: unknown, profileCanonical: string, elementId: string): AssessmentMapping {
  return { artifactName, artifactHash: hashJson(revision), profileCanonical, elementId, applicability: "APPLICABLE", findingId: `f_${artifactName}` };
}

// The record that the import writes for a CHECK seed.
function serverCheck(id: string, artifactName: string, revision: unknown, spec: SpecSnapshot, constraint: ElementConstraint): EvidenceRecord {
  return {
    id,
    assessmentId: "a_1",
    artifactName,
    profileCanonical: constraint.profileCanonical,
    elementId: constraint.elementId,
    artifactHash: hashJson(revision),
    specHash: spec.hash,
    constraintHash: constraintHash(constraint),
    proven: runTargetedCheck(revision, constraint),
    evaluator: KNOWN_EVALUATOR,
    provenance: { origin: "SERVER_CHECK" },
    createdAt: "2026-12-10T03:00:00.000Z",
    createdBy: "synthetic-account-1",
  };
}

function recordedFieldsOf(live: LiveVerdict): Recorded {
  const { verdict, reasonCode, basis, evidenceIds, artifactHash, targetSpecHash, constraintHash: hashOfConstraint } = live;
  return { verdict, reasonCode, basis, evidenceIds, artifactHash, targetSpecHash, constraintHash: hashOfConstraint };
}

const PLAN_A = medicationRequest({ intent: "plan", requester: PRACTITIONER });
const PLAN_A_CHECK = serverCheck("e_plan-a", "plan-a", PLAN_A, S311, R311);

function evaluatePlanA(versions: Versions = CURRENT_VERSIONS, evidence: EvidenceRecord[] = [PLAN_A_CHECK]): LiveVerdict {
  return evaluateFinding({ mapping: mappingOf("plan-a", PLAN_A, US_CORE, REQUESTER), source: S311, target: S610, evidence, versions });
}

// Plan-a keeps its evidence, on the basis of a server
// check, and the verdict is recorded against the constraint of the target, R610.
test("plan-a is retained on a server check, against the hash of the target constraint", () => {
  const live = evaluatePlanA();
  expect(recordedFieldsOf(live)).toEqual({
    verdict: "RETAINED",
    reasonCode: "EVIDENCE_ENTAILS_TARGET",
    basis: "SERVER_CHECK",
    evidenceIds: ["e_plan-a"],
    artifactHash: hashJson(PLAN_A),
    targetSpecHash: S610.hash,
    constraintHash: hashJson(R610),
  });
  expect(live.explanation).toBe("Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required.");
  expect(live.scope).toBe("Single synthetic resource revision; selected constraint only.");
  expect(live.sourceConstraint).toEqual(R311);
  expect(live.targetConstraint).toEqual(R610);
});

// From US Core 3.1.1 to 6.1.0 the requester element also
// changes in fields that the engine does not read (UNSUPPORTED_FIELD_CHANGED).
test("a finding on an element with other definition changes says that they were not evaluated", () => {
  expect(evaluatePlanA().limitations).toEqual([...BASE_LIMITATIONS, "Other definition changes on this element were not evaluated."]);
});

test("a finding on an element without other definition changes has the base limitations only", () => {
  const revision = medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] });
  const live = evaluateFinding({
    mapping: mappingOf("x", revision, SYNTHETIC, DOSAGE),
    source: SD1,
    target: SD2,
    evidence: [serverCheck("e_x", "x", revision, SD1, D1)],
    versions: CURRENT_VERSIONS,
  });
  expect(live.limitations).toEqual(BASE_LIMITATIONS);
  expect(live.targetConstraint).toEqual(D2);
});

// MedicationRequest.intent is in the synthetic profile and not in the registry, so its constraint
// is UNSUPPORTED with the detail NOT_IN_REGISTRY.
test("a finding on a rule that is not supported is UNKNOWN / UNSUPPORTED_RULE and names what was not evaluated", () => {
  const revision = medicationRequest({ intent: "order" });
  const live = evaluateFinding({
    mapping: mappingOf("x", revision, SYNTHETIC, "MedicationRequest.intent"),
    source: SD1,
    target: SD2,
    evidence: [],
    versions: CURRENT_VERSIONS,
  });
  expect(recordedFieldsOf(live)).toMatchObject({ verdict: "UNKNOWN", reasonCode: "UNSUPPORTED_RULE", basis: null, evidenceIds: [] });
  expect(live.limitations).toEqual([...BASE_LIMITATIONS, "Not evaluated: NOT_IN_REGISTRY"]);
  expect(live.targetConstraint).toEqual({ kind: "UNSUPPORTED", profileCanonical: SYNTHETIC, elementId: "MedicationRequest.intent", detail: "NOT_IN_REGISTRY" });
});

test("a rule that is not supported on an element with other definition changes gets both limitations, in the order of the plan", () => {
  const changedTarget = normalizeSnapshot(withElementFields(syntheticV2, "MedicationRequest.intent", { mustSupport: true }));
  const revision = medicationRequest({ intent: "order" });
  const live = evaluateFinding({
    mapping: mappingOf("x", revision, SYNTHETIC, "MedicationRequest.intent"),
    source: SD1,
    target: changedTarget,
    evidence: [],
    versions: CURRENT_VERSIONS,
  });
  expect(live.limitations).toEqual([
    ...BASE_LIMITATIONS,
    "Not evaluated: NOT_IN_REGISTRY",
    "Other definition changes on this element were not evaluated.",
  ]);
});

// evaluateFinding step 2: only the evidence of the same profile and element counts.
// The second record would contradict the first if it were read for the requester.
test("evidence of another element of the same artifact is not read", () => {
  const otherElement: EvidenceRecord = { ...PLAN_A_CHECK, id: "e_other", elementId: DOSAGE, proven: { kind: "EXACT", count: 0, intent: "plan" } };
  const otherProfile: EvidenceRecord = { ...PLAN_A_CHECK, id: "e_other-profile", profileCanonical: SYNTHETIC, proven: { kind: "EXACT", count: 0 } };
  const live = evaluatePlanA(CURRENT_VERSIONS, [otherElement, PLAN_A_CHECK, otherProfile]);
  expect(recordedFieldsOf(live)).toMatchObject({ verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", evidenceIds: ["e_plan-a"] });
});

test("a mapping whose applicability is unresolved is UNKNOWN / APPLICABILITY_UNRESOLVED", () => {
  const live = evaluateFinding({
    mapping: { ...mappingOf("plan-a", PLAN_A, US_CORE, REQUESTER), applicability: "UNRESOLVED" },
    source: S311,
    target: S610,
    evidence: [PLAN_A_CHECK],
    versions: CURRENT_VERSIONS,
  });
  expect(recordedFieldsOf(live)).toMatchObject({ verdict: "UNKNOWN", reasonCode: "APPLICABILITY_UNRESOLVED", basis: null, evidenceIds: [] });
});

// An assessment that was made under other normalization or registry rules is not evaluated.
// The verdict comes before reconcile, so it rests on no evidence.
test.each([
  { name: "another registry version", versions: { ...CURRENT_VERSIONS, registry: "0.9.0" } },
  { name: "another normalization version", versions: { ...CURRENT_VERSIONS, normalization: "0.9.0" } },
])("a finding of an assessment with $name is UNKNOWN / VERSION_INCOMPATIBLE", ({ versions }) => {
  const live = evaluatePlanA(versions);
  expect(recordedFieldsOf(live)).toEqual({
    verdict: "UNKNOWN",
    reasonCode: "VERSION_INCOMPATIBLE",
    basis: null,
    evidenceIds: [],
    artifactHash: hashJson(PLAN_A),
    targetSpecHash: S610.hash,
    constraintHash: hashJson(R610),
  });
  expect(live.explanation).toBe("This assessment was created with an earlier version of ContextGuard's rules. Re-import it to evaluate.");
});

// Another engine version is only a reason to compute again, and another evaluator version
// is for the trust rules, which read the evaluator of each evidence record.
test.each([
  { name: "another engine version", versions: { ...CURRENT_VERSIONS, engine: "0.0.9" } },
  { name: "another evaluator version", versions: { ...CURRENT_VERSIONS, evaluator: "0.9.0" } },
])("a finding of an assessment with $name is evaluated as usual", ({ versions }) => {
  expect(recordedFieldsOf(evaluatePlanA(versions))).toMatchObject({ verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK" });
});

// A server check by another evaluator version is not
// trusted, so the evidence supports no verdict.
test("evidence of an evaluator version that is not the current one supports no verdict", () => {
  const oldCheck: EvidenceRecord = { ...PLAN_A_CHECK, evaluator: { name: KNOWN_EVALUATOR.name, version: "0.9.0" } };
  expect(recordedFieldsOf(evaluatePlanA(CURRENT_VERSIONS, [oldCheck]))).toMatchObject({ verdict: "UNKNOWN", reasonCode: "PROVENANCE_UNTRUSTED", basis: null });
});
