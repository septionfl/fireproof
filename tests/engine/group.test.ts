import { expect, test } from "vitest";

import { BASE_LIMITATIONS, BASIS_NOTES, EXPLANATIONS, SCOPE_TEXT, VERDICT_LABELS, explain, explainResult } from "../../src/engine/explain";
import { GROUP_LABELS, summarize, verdictGroup } from "../../src/engine/group";
import type { VerdictGroup } from "../../src/engine/group";
import { REASON_CODES, VERDICTS } from "../../src/engine/types";
import type { EvidenceOrigin, ReasonCode, ReconcileResult, Verdict } from "../../src/engine/types";

test("summarize counts the verdicts by group", () => {
  expect(summarize(["RETAINED", "RETAINED", "VERIFIED", "CONFLICT", "REVALIDATE", "REVALIDATE", "UNKNOWN"])).toStrictEqual({
    STILL_VALID: 3,
    NEEDS_ACTION: 3,
    NEEDS_CONTEXT: 1,
    EXCLUDED: 0,
  });
});

test("summarize counts an excluded claim, and nothing for no verdict", () => {
  expect(summarize(["NOT_APPLICABLE"])).toStrictEqual({ STILL_VALID: 0, NEEDS_ACTION: 0, NEEDS_CONTEXT: 0, EXCLUDED: 1 });
  expect(summarize([])).toStrictEqual({ STILL_VALID: 0, NEEDS_ACTION: 0, NEEDS_CONTEXT: 0, EXCLUDED: 0 });
});

// VERDICT_LABELS and the mapping of verdicts to groups (V12-21).
const VERDICT_ROWS: { verdict: Verdict; label: string; group: VerdictGroup }[] = [
  { verdict: "RETAINED", label: "Evidence retained", group: "STILL_VALID" },
  { verdict: "VERIFIED", label: "Selected check passed", group: "STILL_VALID" },
  { verdict: "REVALIDATE", label: "Revalidation required", group: "NEEDS_ACTION" },
  { verdict: "CONFLICT", label: "Confirmed conflict", group: "NEEDS_ACTION" },
  { verdict: "UNKNOWN", label: "Insufficient context", group: "NEEDS_CONTEXT" },
  { verdict: "NOT_APPLICABLE", label: "Out of scope", group: "EXCLUDED" },
];

test.each(VERDICT_ROWS)("$verdict is labelled '$label' and belongs to $group", ({ verdict, label, group }) => {
  expect(VERDICT_LABELS[verdict]).toBe(label);
  expect(verdictGroup(verdict)).toBe(group);
});

test("every verdict has a label and a group", () => {
  expect(VERDICT_ROWS.map((row) => row.verdict)).toEqual(VERDICTS);
  expect(VERDICT_LABELS).toStrictEqual(Object.fromEntries(VERDICT_ROWS.map((row) => [row.verdict, row.label])));
});

test("the groups have the plan's labels", () => {
  expect(GROUP_LABELS).toStrictEqual({
    STILL_VALID: "Evidence still valid",
    NEEDS_ACTION: "Needs action",
    NEEDS_CONTEXT: "Needs context",
    EXCLUDED: "Excluded by approved scope",
  });
});

// Copy, in the order of REASON_CODES. The incompatible-version case gives the last text.
const EXPLANATION_ROWS: { code: ReasonCode; text: string }[] = [
  { code: "EVIDENCE_ENTAILS_TARGET",
    text: "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required." },
  { code: "CURRENT_CHECK_PASSED",
    text: "ContextGuard ran the selected check against the target specification on this artifact revision, and it passed." },
  { code: "CURRENT_CHECK_FAILED",
    text: "ContextGuard ran the selected check against the target specification on this artifact revision, and it failed." },
  { code: "ARTIFACT_REVISION_CHANGED", text: "The artifact changed after the evidence was recorded. Run the selected check again." },
  { code: "EVIDENCE_INSUFFICIENT",
    text: "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened." },
  { code: "PROVENANCE_UNTRUSTED", text: "The evidence or scope record is not trusted, so it cannot support a verdict." },
  { code: "APPLICABILITY_UNRESOLVED", text: "It is not known whether this claim applies to this integration." },
  { code: "UNSUPPORTED_RULE", text: "This rule is outside the semantics ContextGuard evaluates. Review it manually." },
  { code: "CONTRADICTORY_EVIDENCE",
    text: "Recorded observations for this artifact revision disagree. Review them before relying on any of them." },
  { code: "INTENT_UNRESOLVED", text: "The evidence does not record a valid request intent, which the target rule depends on." },
  { code: "AUTHORIZED_SCOPE_EXCLUSION", text: "An approved scope record excludes this claim." },
  { code: "INPUT_INVALID", text: "The input failed validation." },
  { code: "INVALID_SHAPE",
    text: "The artifact's value for this element does not have a shape ContextGuard can evaluate, so it is not counted." },
  { code: "VERSION_INCOMPATIBLE",
    text: "This assessment was created with an earlier version of ContextGuard's rules. Re-import it to evaluate." },
];

test.each(EXPLANATION_ROWS)("explain($code) is the plan's text", ({ code, text }) => {
  expect(explain(code)).toBe(text);
});

test("every reason code has an explanation", () => {
  expect(EXPLANATION_ROWS.map((row) => row.code)).toEqual(REASON_CODES);
  expect(EXPLANATIONS).toStrictEqual(Object.fromEntries(EXPLANATION_ROWS.map((row) => [row.code, row.text])));
});

const ADMIN_NOTE = "Based on admin-attested external evidence — not independently verified by ContextGuard.";
const SIMULATED_NOTE = "Based on simulated evidence included with the demo data.";

test("the basis notes have the plan's text", () => {
  expect(BASIS_NOTES).toStrictEqual({ ADMIN_ATTESTED: ADMIN_NOTE, SIMULATED: SIMULATED_NOTE });
});

function resultOf(verdict: Verdict, reasonCode: ReasonCode, basis: EvidenceOrigin | null): ReconcileResult {
  return { verdict, reasonCode, evidenceIds: [], basis };
}

const INSUFFICIENT = "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened.";

// explainResult is the explanation, with the basis note after it when the basis is
// neither SERVER_CHECK nor null.
test.each<{ basis: EvidenceOrigin | null; text: string }>([
  { basis: null, text: INSUFFICIENT },
  { basis: "SERVER_CHECK", text: INSUFFICIENT },
  { basis: "ADMIN_ATTESTED", text: `${INSUFFICIENT} ${ADMIN_NOTE}` },
  { basis: "SIMULATED", text: `${INSUFFICIENT} ${SIMULATED_NOTE}` },
])("explainResult with basis $basis adds the note of that basis, if it has one", ({ basis, text }) => {
  expect(explainResult(resultOf("REVALIDATE", "EVIDENCE_INSUFFICIENT", basis))).toBe(text);
});

const RETAINED_ON_EXTERNAL_EVIDENCE =
  "Earlier external evidence still covers the target rule for this selected claim and artifact revision. " +
  "Retained under the external evidence attestation policy; ContextGuard did not run this check.";

// "No retest required." is only for a retention that rests on a server check.
test.each<{ basis: EvidenceOrigin; text: string }>([
  { basis: "SERVER_CHECK",
    text: "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required." },
  { basis: "ADMIN_ATTESTED", text: `${RETAINED_ON_EXTERNAL_EVIDENCE} ${ADMIN_NOTE}` },
  { basis: "SIMULATED", text: `${RETAINED_ON_EXTERNAL_EVIDENCE} ${SIMULATED_NOTE}` },
])("a retention with basis $basis is explained by what it rests on", ({ basis, text }) => {
  expect(explainResult(resultOf("RETAINED", "EVIDENCE_ENTAILS_TARGET", basis))).toBe(text);
});

test("the scope text and the base limitations have the plan's text", () => {
  expect(SCOPE_TEXT).toBe("Single synthetic resource revision; selected constraint only.");
  expect(BASE_LIMITATIONS).toStrictEqual([
    "Checks cardinality and selected invariants only.",
    "Does not establish full US Core or FHIR conformance.",
    "Evidence applies to this artifact revision only.",
  ]);
});
