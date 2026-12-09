import { expect, test } from "vitest";

import { runTargetedCheck } from "../../src/engine/check";
import { constraintHash, resolveConstraint } from "../../src/engine/constraint";
import { explainResult } from "../../src/engine/explain";
import { reconcile } from "../../src/engine/reconcile";
import { relate } from "../../src/engine/relate";
import { normalizeSnapshot, SpecValidationError } from "../../src/engine/snapshot";
import type {
  Applicability,
  Constraint,
  ElementConstraint,
  EvidenceOrigin,
  EvidenceView,
  MaxCard,
  Proven,
  ReasonCode,
  ReconcileResult,
  SpecSnapshot,
  Verdict,
} from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withAddedConstraint, withChangedConstraint, withElementFields } from "../helpers/raw-definition";
import { D1, D2, R311, R610 } from "../helpers/sample-constraints";

const REQ = "MedicationRequest.requester";
const DOSAGE = "MedicationRequest.dosageInstruction";

const s610 = normalizeSnapshot(raw610);
const v2 = normalizeSnapshot(syntheticV2);

// S311 and S610 are the specs of the requester pair, SD1 and SD2
// those of the synthetic pair. An evidence entry has the hash of the spec that it was made
// against, and with it the hash of the constraint that the element of the fixture has in that
// spec. F34 and F46 give an entry the hash of another constraint.
type CheckedSpec = { specHash: string; constraintHash: string };
const S311: CheckedSpec = { specHash: normalizeSnapshot(raw311).hash, constraintHash: constraintHash(R311) };
const S610: CheckedSpec = { specHash: s610.hash, constraintHash: constraintHash(R610) };
const SD1: CheckedSpec = { specHash: normalizeSnapshot(syntheticV1).hash, constraintHash: constraintHash(D1) };
const SD2: CheckedSpec = { specHash: v2.hash, constraintHash: constraintHash(D2) };

// H1 is the artifact revision of every evidence entry, and the current one unless the row says H2.
const H1 = "artifact-h1";
const H2 = "artifact-h2";

function evidence(origin: EvidenceOrigin, id: string, spec: CheckedSpec, proven: Proven): EvidenceView {
  return { id, artifactHash: H1, specHash: spec.specHash, constraintHash: spec.constraintHash, origin, proven, trusted: true, complete: true };
}

const chk = (id: string, spec: CheckedSpec, proven: Proven) => evidence("SERVER_CHECK", id, spec, proven);
const att = (id: string, spec: CheckedSpec, proven: Proven) => evidence("ADMIN_ATTESTED", id, spec, proven);
const sim = (id: string, spec: CheckedSpec, proven: Proven) => evidence("SIMULATED", id, spec, proven);

function exact(count: number, intent?: string): Proven {
  return intent === undefined ? { kind: "EXACT", count } : { kind: "EXACT", count, intent };
}

function interval(min: number, max: MaxCard, intent?: string): Proven {
  return intent === undefined ? { kind: "INTERVAL", min, max } : { kind: "INTERVAL", min, max, intent };
}

// F16, F17 and F27 hold an entry that the schema refuses, so the entries are not typed.
type Input = {
  constraint: Constraint;
  targetSpecHash: string;
  currentArtifactHash: string;
  applicability: Applicability;
  evidence: unknown[];
};

function inputFor(target: SpecSnapshot, elementId: string, entries: unknown[]): Input {
  return {
    constraint: resolveConstraint(target, elementId),
    targetSpecHash: target.hash,
    currentArtifactHash: H1,
    applicability: { status: "APPLICABLE" },
    evidence: entries,
  };
}

const requester = (entries: unknown[]) => inputFor(s610, REQ, entries);
const dosage = (entries: unknown[]) => inputFor(v2, DOSAGE, entries);

function result(verdict: Verdict, reasonCode: ReasonCode, evidenceIds: string[], basis: EvidenceOrigin | null): ReconcileResult {
  return { verdict, reasonCode, evidenceIds, basis };
}

// F12: us-core-21 keeps its key and gets another expression (spec, Lampiran F).
const S610_WITH_ANOTHER_EXPRESSION = normalizeSnapshot(
  withChangedConstraint(raw610, "us-core-21", (constraint) => ({ ...constraint, expression: "requester.exists()" })),
);
// F38: a conditional element that can hold nothing (plan refinement 38).
const S610_WITH_REQUESTER_MAX_0 = normalizeSnapshot(withElementFields(raw610, REQ, { min: 0, max: "0" }));
// F47: an error invariant on the root that the registry does not have and that names requester.
const S610_WITH_UNREGISTERED_INVARIANT = normalizeSnapshot(
  withAddedConstraint(raw610, "MedicationRequest", {
    key: "cg-x",
    severity: "error",
    human: "Synthetic rule",
    expression: "requester.exists() or status = 'draft'",
  }),
);

// F42 and F43: an element that repeats in the base resource and that a profile limits to 0..1.
const DOSAGE_LIMITED_TO_ONE: ElementConstraint = {
  kind: "ELEMENT",
  profileCanonical: "t",
  elementId: DOSAGE,
  min: 0,
  max: 1,
  representation: "ARRAY",
  valueKind: "complex",
  allowedTypes: ["Dosage"],
};

const mr = (fields: object) => ({ resourceType: "MedicationRequest", ...fields });

// F18 has no reconcile input: the snapshot is refused when it is imported.
function codeThrownBy(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof SpecValidationError ? error.code : "ANOTHER_ERROR";
  }
  return "NOTHING_THROWN";
}

const F03_ENTRY = chk("f03", S610, exact(0, "plan"));
const F04_ENTRY = chk("f04", S610, exact(0, "order"));
const F03_RESULT = result("VERIFIED", "CURRENT_CHECK_PASSED", ["f03"], "SERVER_CHECK");
const F04_RESULT = result("CONFLICT", "CURRENT_CHECK_FAILED", ["f04"], "SERVER_CHECK");

const F28_INPUT = dosage([att("f28-att", SD1, interval(0, "*")), chk("f28-chk", SD1, exact(1))]);
const F36_INPUT = requester([att("f36", S311, interval(1, 1, "order"))]);
const F37_INPUT = requester([sim("f37", S311, interval(1, 1, "order"))]);

type Fixture = { id: string; title: string; outcome: () => unknown; expected: unknown };

function reconciled(id: string, title: string, input: unknown, expected: ReconcileResult): Fixture {
  return { id, title, outcome: () => reconcile(input), expected };
}

// F01-F38, in the plan's order.

// F39-F47 and F50 cover the additional rules. F48 and F49 are separate cases.
// Every reconcile row gives the whole result. Basis is null for a verdict that is reached
// before step 9, and the formula of step 9 gives it otherwise, also for INTENT_UNRESOLVED (F13 and
// F26, against F21 and F32, which stop at step 7). The plan gives no evidence ids for steps 2 and
// 3, where no evidence has been selected yet, so those rows expect none.
// Where a row has two entries, the first one has the later id, so the ids come back sorted.
const FIXTURES: Fixture[] = [
  reconciled("F01", "source check: 1 requester, plan", requester([chk("f01", S311, exact(1, "plan"))]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f01"], "SERVER_CHECK")),
  reconciled("F02", "source check: 1 requester, order", requester([chk("f02", S311, exact(1, "order"))]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f02"], "SERVER_CHECK")),
  reconciled("F03", "target check: no requester, plan", requester([F03_ENTRY]), F03_RESULT),
  reconciled("F04", "target check: no requester, order", requester([F04_ENTRY]), F04_RESULT),
  reconciled("F05", "evidence of an earlier revision",
    { ...requester([chk("f05", S311, exact(1, "plan"))]), currentArtifactHash: H2 },
    result("REVALIDATE", "ARTIFACT_REVISION_CHANGED", ["f05"], null)),
  reconciled("F06", "applicability unresolved", { ...requester([]), applicability: { status: "UNRESOLVED" } },
    result("UNKNOWN", "APPLICABILITY_UNRESOLVED", [], null)),
  reconciled("F07", "evidence that is not trusted", requester([{ ...chk("f07", S311, exact(1, "plan")), trusted: false }]),
    result("UNKNOWN", "PROVENANCE_UNTRUSTED", [], null)),
  reconciled("F08", "attested 0..* against 1..*", dosage([att("f08", SD1, interval(0, "*"))]),
    result("REVALIDATE", "EVIDENCE_INSUFFICIENT", ["f08"], "ADMIN_ATTESTED")),
  reconciled("F09", "source check: 1 dosage", dosage([chk("f09", SD1, exact(1))]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f09"], "SERVER_CHECK")),
  reconciled("F10", "target check: no dosage", dosage([chk("f10", SD2, exact(0))]),
    result("CONFLICT", "CURRENT_CHECK_FAILED", ["f10"], "SERVER_CHECK")),
  reconciled("F11", "target check: 2 dosages", dosage([chk("f11", SD2, exact(2))]),
    result("VERIFIED", "CURRENT_CHECK_PASSED", ["f11"], "SERVER_CHECK")),
  reconciled("F12", "us-core-21 with another expression",
    inputFor(S610_WITH_ANOTHER_EXPRESSION, REQ, [chk("f12", S311, exact(1, "plan"))]),
    result("UNKNOWN", "UNSUPPORTED_RULE", [], null)),
  reconciled("F13", "no requester, intent not recorded", requester([chk("f13", S311, exact(0))]),
    result("UNKNOWN", "INTENT_UNRESOLVED", ["f13"], "SERVER_CHECK")),
  reconciled("F14", "excluded by a trusted scope record",
    { ...requester([]), applicability: { status: "EXCLUDED", scopeRecordTrusted: true } },
    result("NOT_APPLICABLE", "AUTHORIZED_SCOPE_EXCLUSION", [], null)),
  reconciled("F15", "excluded by an untrusted scope record",
    { ...requester([]), applicability: { status: "EXCLUDED", scopeRecordTrusted: false } },
    result("UNKNOWN", "PROVENANCE_UNTRUSTED", [], null)),
  reconciled("F16", "trusted given as a string", requester([{ ...chk("f16", S311, exact(1, "plan")), trusted: "false" }]),
    result("UNKNOWN", "INPUT_INVALID", [], null)),
  reconciled("F17", "complete given as a string", requester([{ ...chk("f17", S311, exact(1, "plan")), complete: "false" }]),
    result("UNKNOWN", "INPUT_INVALID", [], null)),
  { id: "F18", title: "snapshot with min 1 and max 0",
    outcome: () => codeThrownBy(() => normalizeSnapshot(withElementFields(syntheticV1, DOSAGE, { min: 1, max: "0" }))),
    expected: "INVALID_CARDINALITY" },
  reconciled("F19", "target checks with 0 and 1 requester",
    requester([chk("f19-b", S610, exact(0, "order")), chk("f19-a", S610, exact(1, "order"))]),
    result("UNKNOWN", "CONTRADICTORY_EVIDENCE", ["f19-a", "f19-b"], null)),
  reconciled("F20", "no evidence", requester([]), result("REVALIDATE", "EVIDENCE_INSUFFICIENT", [], null)),
  reconciled("F21", "an intent outside the binding", requester([chk("f21", S610, exact(0, "foo"))]),
    result("UNKNOWN", "INTENT_UNRESOLVED", ["f21"], null)),
  { id: "F22", title: "null as input", outcome: () => reconcile(null), expected: result("UNKNOWN", "INPUT_INVALID", [], null) },
  { id: "F23", title: "undefined as input", outcome: () => reconcile(undefined),
    expected: result("UNKNOWN", "INPUT_INVALID", [], null) },
  reconciled("F24", "source checks with 1 and 0 requester",
    requester([chk("f24-b", S311, exact(1, "order")), chk("f24-a", S311, exact(0, "order"))]),
    result("UNKNOWN", "CONTRADICTORY_EVIDENCE", ["f24-a", "f24-b"], null)),
  reconciled("F25", "attested 0..1 against 1..*", dosage([att("f25", SD2, interval(0, 1))]),
    result("REVALIDATE", "EVIDENCE_INSUFFICIENT", ["f25"], "ADMIN_ATTESTED")),
  reconciled("F26", "1 requester, intent not recorded", requester([chk("f26", S311, exact(1))]),
    result("UNKNOWN", "INTENT_UNRESOLVED", ["f26"], "SERVER_CHECK")),
  reconciled("F27", "an interval with min above max", dosage([att("f27", SD1, { kind: "INTERVAL", min: 2, max: 1 })]),
    result("UNKNOWN", "INPUT_INVALID", [], null)),
  reconciled("F28", "attested 0..* and a source check", F28_INPUT,
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f28-chk"], "SERVER_CHECK")),
  reconciled("F29", "target check passed, attested 0..*",
    dosage([chk("f29-chk", SD2, exact(1)), att("f29-att", SD1, interval(0, "*"))]),
    result("VERIFIED", "CURRENT_CHECK_PASSED", ["f29-chk"], "SERVER_CHECK")),
  reconciled("F30", "target check failed, attested 0..*",
    dosage([chk("f30-chk", SD2, exact(0)), att("f30-att", SD1, interval(0, "*"))]),
    result("CONFLICT", "CURRENT_CHECK_FAILED", ["f30-chk"], "SERVER_CHECK")),
  reconciled("F31", "intent taken from another check",
    requester([chk("f31-b", S311, exact(1)), chk("f31-a", S311, exact(1, "order"))]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f31-a", "f31-b"], "SERVER_CHECK")),
  reconciled("F32", "one valid intent and one invalid",
    requester([chk("f32-b", S610, exact(0, "order")), chk("f32-a", S311, exact(0, "foo"))]),
    result("UNKNOWN", "INTENT_UNRESOLVED", ["f32-a", "f32-b"], null)),
  reconciled("F33", "two valid intents that differ",
    requester([chk("f33-b", S610, exact(1, "order")), chk("f33-a", S311, exact(1, "plan"))]),
    result("UNKNOWN", "CONTRADICTORY_EVIDENCE", ["f33-a", "f33-b"], null)),
  reconciled("F34", "source check, target constraint hash",
    dosage([{ ...chk("f34", SD1, exact(1)), constraintHash: SD2.constraintHash }]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f34"], "SERVER_CHECK")),
  reconciled("F35", "target check with an invalid shape",
    dosage([chk("f35", SD2, { kind: "INVALID_SHAPE", detail: "UNSUPPORTED_DOSAGE_FORM" })]),
    result("UNKNOWN", "INVALID_SHAPE", ["f35"], null)),
  reconciled("F36", "attested 1..1, order", F36_INPUT, result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f36"], "ADMIN_ATTESTED")),
  reconciled("F37", "simulated 1..1, order", F37_INPUT, result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f37"], "SIMULATED")),
  reconciled("F38", "conditional requester with max 0",
    inputFor(S610_WITH_REQUESTER_MAX_0, REQ, [chk("f38", S311, exact(1, "order"))]),
    result("UNKNOWN", "UNSUPPORTED_RULE", [], null)),
  reconciled("F39", "requester with an identifier only",
    requester([chk("f39", S610, runTargetedCheck(mr({ requester: { identifier: {} } }), R610))]),
    result("UNKNOWN", "INVALID_SHAPE", ["f39"], null)),
  reconciled("F40", "requester with an extension only",
    requester([chk("f40", S610, runTargetedCheck(mr({ requester: { extension: [false] } }), R610))]),
    result("UNKNOWN", "INVALID_SHAPE", ["f40"], null)),
  reconciled("F41", "dosage with an unknown key",
    dosage([chk("f41", SD2, runTargetedCheck(mr({ dosageInstruction: [{ garbage: true }] }), D2))]),
    result("UNKNOWN", "INVALID_SHAPE", ["f41"], null)),
  { id: "F42", title: "one dosage where at most one fits",
    outcome: () => relate(runTargetedCheck(mr({ dosageInstruction: [{ text: "a" }] }), DOSAGE_LIMITED_TO_ONE), DOSAGE_LIMITED_TO_ONE),
    expected: "ENTAILS" },
  { id: "F43", title: "two dosages where at most one fits",
    outcome: () =>
      relate(runTargetedCheck(mr({ dosageInstruction: [{ text: "a" }, { text: "b" }] }), DOSAGE_LIMITED_TO_ONE), DOSAGE_LIMITED_TO_ONE),
    expected: "DISJOINT" },
  { id: "F44", title: "the entries of F03 and F04, twice",
    outcome: () => [reconcile(requester([F03_ENTRY, { ...F03_ENTRY }])), reconcile(requester([F04_ENTRY, { ...F04_ENTRY }]))],
    expected: [F03_RESULT, F04_RESULT] },
  reconciled("F45", "one id with two observations",
    requester([chk("f45", S610, exact(0, "plan")), chk("f45", S610, exact(1, "plan"))]),
    result("UNKNOWN", "INPUT_INVALID", [], null)),
  reconciled("F46", "target check, other constraint hash",
    requester([{ ...chk("f46", S610, exact(0, "plan")), constraintHash: S311.constraintHash }]),
    result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["f46"], "SERVER_CHECK")),
  reconciled("F47", "unregistered rule naming requester",
    inputFor(S610_WITH_UNREGISTERED_INVARIANT, REQ, [chk("f47", S311, exact(1, "plan"))]),
    result("UNKNOWN", "UNSUPPORTED_RULE", [], null)),
  reconciled("F50", "check says order, attestation plan",
    requester([chk("f50-chk", S610, exact(1, "order")), att("f50-att", S610, interval(1, 1, "plan"))]),
    result("UNKNOWN", "CONTRADICTORY_EVIDENCE", ["f50-att", "f50-chk"], null)),
];

test.each(FIXTURES)("$id $title", ({ outcome, expected }) => {
  expect(outcome()).toStrictEqual(expected);
});

// G02 counts F01-F47 and F50. A row that is left out must not go unnoticed.
test("the suite holds F01 to F47 and F50, each once", () => {
  const firstToFortySeventh = Array.from({ length: 47 }, (_, index) => `F${String(index + 1).padStart(2, "0")}`);
  expect(FIXTURES.map((fixture) => fixture.id)).toEqual([...firstToFortySeventh, "F50"]);
});

// A check binds to the target by the spec hash and by the constraint hash. F46 is a check
// that passed. This one failed, and it must not become a confirmed conflict either.
test("a failed target check with the hash of another constraint is not a confirmed conflict", () => {
  const entries = [{ ...chk("d03", S610, exact(0, "order")), constraintHash: S311.constraintHash }];
  expect(reconcile(requester(entries))).toStrictEqual(result("REVALIDATE", "EVIDENCE_INSUFFICIENT", ["d03"], "SERVER_CHECK"));
});

// VERIFIED and CONFLICT need a bound check that gives the relation alone. In every row the
// bound check decides nothing alone, and a check that is not bound to the target supplies what it
// lacks: the intent in the requester rows, the exact count in the dosage rows.
test.each<{ name: string; input: Input; verdict: Verdict; reasonCode: ReasonCode }>([
  { name: "the intent plan of a source check",
    input: requester([chk("bound", S610, exact(0)), chk("other", S311, exact(0, "plan"))]),
    verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { name: "the intent order of a source check",
    input: requester([chk("bound", S610, exact(0)), chk("other", S311, exact(0, "order"))]),
    verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT" },
  { name: "the intent plan of a target check with the hash of another constraint",
    input: requester([chk("bound", S610, exact(0)), { ...chk("other", S610, exact(0, "plan")), constraintHash: S311.constraintHash }]),
    verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { name: "the intent order of a target check with the hash of another constraint",
    input: requester([chk("bound", S610, exact(0)), { ...chk("other", S610, exact(0, "order")), constraintHash: S311.constraintHash }]),
    verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT" },
  { name: "the count 1 of a source check",
    input: dosage([chk("bound", SD2, interval(0, "*")), chk("other", SD1, exact(1))]),
    verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { name: "the count 0 of a source check",
    input: dosage([chk("bound", SD2, interval(0, "*")), chk("other", SD1, exact(0))]),
    verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT" },
])("a bound check that decides nothing alone is no check result with $name", ({ input, verdict, reasonCode }) => {
  expect(reconcile(input)).toStrictEqual(result(verdict, reasonCode, ["bound", "other"], "SERVER_CHECK"));
});

// The rule calls for one bound check that gives the relation alone, not for every chosen check to be one.
test.each<{ name: string; intent: string; verdict: Verdict; reasonCode: ReasonCode }>([
  { name: "passed", intent: "plan", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { name: "failed", intent: "order", verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" },
])("a bound check that $name alone keeps its answer beside a source check that agrees", ({ intent, verdict, reasonCode }) => {
  const entries = [chk("bound", S610, exact(0, intent)), chk("other", S311, exact(0, intent))];
  expect(reconcile(requester(entries))).toStrictEqual(result(verdict, reasonCode, ["bound", "other"], "SERVER_CHECK"));
});

// VERIFIED and CONFLICT need a basis of server checks alone. Here the target
// check records no intent, so it decides nothing alone, and an attestation supplies the intent.
// The result then rests on the attestation as well, and it is not the result of a check.
test.each<{ name: string; count: number; verdict: Verdict; reasonCode: ReasonCode }>([
  { name: "one requester", count: 1, verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { name: "no requester", count: 0, verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT" },
])("a target check of $name with an attested intent is no check result", ({ count, verdict, reasonCode }) => {
  const entries = [chk("mix-chk", S610, exact(count)), att("mix-att", S610, interval(count, count, "order"))];
  expect(reconcile(requester(entries))).toStrictEqual(result(verdict, reasonCode, ["mix-att", "mix-chk"], "ADMIN_ATTESTED"));
});

// Evidence is usable when it is trusted and complete. F17 gives complete as a
// string, which the schema refuses, so no fixture has evidence that is trusted and not complete.
test("a target check that is not complete supports no verdict", () => {
  const entries = [{ ...chk("incomplete", S610, exact(0, "plan")), complete: false }];
  expect(reconcile(requester(entries))).toStrictEqual(result("UNKNOWN", "PROVENANCE_UNTRUSTED", [], null));
});

// One observation with an invalid shape stops the evaluation, also
// beside evidence that would retain the claim alone, and the result names that observation only.
test("an invalid shape beside evidence that entails the rule is not counted", () => {
  const entries = [att("counted", SD1, interval(1, 1)), chk("shape", SD2, { kind: "INVALID_SHAPE", detail: "UNSUPPORTED_DOSAGE_FORM" })];
  expect(reconcile(dosage(entries))).toStrictEqual(result("UNKNOWN", "INVALID_SHAPE", ["shape"], null));
});

// The result names every observation with an
// invalid shape, sorted by id. The entries come in the other order.
test("two invalid shapes beside evidence that can be counted are both named, sorted by id", () => {
  const invalidShape: Proven = { kind: "INVALID_SHAPE", detail: "UNSUPPORTED_DOSAGE_FORM" };
  const entries = [chk("b", SD2, invalidShape), chk("a", SD2, invalidShape), att("counted", SD1, interval(1, 1))];
  expect(reconcile(dosage(entries))).toStrictEqual(result("UNKNOWN", "INVALID_SHAPE", ["a", "b"], null));
});

// The basis is SIMULATED as soon as one of the chosen entries is simulated.
test("evidence that is partly simulated has the basis SIMULATED", () => {
  const entries = [sim("mix-sim", SD1, interval(1, 1)), att("mix-att", SD1, interval(1, "*"))];
  expect(reconcile(dosage(entries))).toStrictEqual(result("RETAINED", "EVIDENCE_ENTAILS_TARGET", ["mix-att", "mix-sim"], "SIMULATED"));
});

// The order of the steps is binding. Step 2 answers before step 3, so the scope of a
// claim is settled before its rule is looked at.
test.each<{ name: string; applicability: Applicability; verdict: Verdict; reasonCode: ReasonCode }>([
  { name: "unresolved applicability", applicability: { status: "UNRESOLVED" }, verdict: "UNKNOWN", reasonCode: "APPLICABILITY_UNRESOLVED" },
  { name: "a trusted exclusion", applicability: { status: "EXCLUDED", scopeRecordTrusted: true }, verdict: "NOT_APPLICABLE",
    reasonCode: "AUTHORIZED_SCOPE_EXCLUSION" },
])("an unsupported rule with $name gets the answer of step 2", ({ applicability, verdict, reasonCode }) => {
  const input = { ...inputFor(S610_WITH_ANOTHER_EXPRESSION, REQ, []), applicability };
  expect(reconcile(input)).toStrictEqual(result(verdict, reasonCode, [], null));
});

// "No retest required." is said only of evidence that ContextGuard made itself. F28 rests on
// its server check, although an attestation is beside it. F36 and F37 rest on external evidence.
test.each([
  { id: "F28", input: F28_INPUT,
    explanation: "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required." },
  { id: "F36", input: F36_INPUT,
    explanation:
      "Earlier external evidence still covers the target rule for this selected claim and artifact revision. " +
      "Retained under the external evidence attestation policy; ContextGuard did not run this check. " +
      "Based on admin-attested external evidence — not independently verified by ContextGuard." },
  { id: "F37", input: F37_INPUT,
    explanation:
      "Earlier external evidence still covers the target rule for this selected claim and artifact revision. " +
      "Retained under the external evidence attestation policy; ContextGuard did not run this check. " +
      "Based on simulated evidence included with the demo data." },
])("the explanation of $id says on what the retention rests", ({ input, explanation }) => {
  expect(explainResult(reconcile(input))).toBe(explanation);
});
