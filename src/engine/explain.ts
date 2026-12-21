import { SUPPORTED_INVARIANTS } from "./registry-data";
import type { Constraint, Proven, ReasonCode, ReconcileResult, Verdict } from "./types";

// The frontend takes the labels and the explanations from this module. So it imports only types and
// registry-data.ts, which imports nothing.

// These texts are shown in the UI and in the video, so they are kept word for word.
export const EXPLANATIONS: Record<ReasonCode, string> = {
  EVIDENCE_ENTAILS_TARGET:
    "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required.",
  CURRENT_CHECK_PASSED:
    "ContextGuard ran the selected check against the target specification on this artifact revision, and it passed.",
  CURRENT_CHECK_FAILED:
    "ContextGuard ran the selected check against the target specification on this artifact revision, and it failed.",
  ARTIFACT_REVISION_CHANGED: "The artifact changed after the evidence was recorded. Run the selected check again.",
  EVIDENCE_INSUFFICIENT:
    "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened.",
  PROVENANCE_UNTRUSTED: "The evidence or scope record is not trusted, so it cannot support a verdict.",
  APPLICABILITY_UNRESOLVED: "It is not known whether this claim applies to this integration.",
  UNSUPPORTED_RULE: "This rule is outside the semantics ContextGuard evaluates. Review it manually.",
  CONTRADICTORY_EVIDENCE: "Recorded observations for this artifact revision disagree. Review them before relying on any of them.",
  INTENT_UNRESOLVED: "The evidence does not record a valid request intent, which the target rule depends on.",
  AUTHORIZED_SCOPE_EXCLUSION: "An approved scope record excludes this claim.",
  INPUT_INVALID: "The input failed validation.",
  INVALID_SHAPE: "The artifact's value for this element does not have a shape ContextGuard can evaluate, so it is not counted.",
  VERSION_INCOMPATIBLE: "This assessment was created with an earlier version of ContextGuard's rules. Re-import it to evaluate.",
};

export function explain(code: ReasonCode): string {
  return EXPLANATIONS[code];
}

export const BASIS_NOTES: Record<"ADMIN_ATTESTED" | "SIMULATED", string> = {
  ADMIN_ATTESTED: "Based on admin-attested external evidence — not independently verified by ContextGuard.",
  SIMULATED: "Based on simulated evidence included with the demo data.",
};

// "No retest required." is said only of a retention that rests on a server check. A retention that
// rests on external evidence gets this text in place of the one in EXPLANATIONS.
const RETAINED_ON_EXTERNAL_EVIDENCE =
  "Earlier external evidence still covers the target rule for this selected claim and artifact revision. " +
  "Retained under the external evidence attestation policy; ContextGuard did not run this check.";

// The basis note follows the explanation when the basis is neither a server check nor null. One
// space separates the two texts.
export function explainResult(result: ReconcileResult): string {
  if (result.basis === null || result.basis === "SERVER_CHECK") {
    return explain(result.reasonCode);
  }
  const explanation = result.reasonCode === "EVIDENCE_ENTAILS_TARGET" ? RETAINED_ON_EXTERNAL_EVIDENCE : explain(result.reasonCode);
  return `${explanation} ${BASIS_NOTES[result.basis]}`;
}

export const VERDICT_LABELS: Record<Verdict, string> = {
  RETAINED: "Evidence retained",
  VERIFIED: "Selected check passed",
  REVALIDATE: "Revalidation required",
  CONFLICT: "Confirmed conflict",
  UNKNOWN: "Insufficient context",
  NOT_APPLICABLE: "Out of scope",
};

export const SCOPE_TEXT = "Single resource revision; selected constraint only.";

export const BASE_LIMITATIONS: readonly string[] = [
  "Checks cardinality and selected invariants only.",
  "Does not establish full US Core or FHIR conformance.",
  "Evidence applies to this artifact revision only.",
];

// The words for a rule and an observation on a finding screen.
export function describeConstraint(constraint: Constraint): string {
  if (constraint.kind === "UNSUPPORTED") {
    return `Not evaluated: ${constraint.detail}`;
  }
  const cardinality = `${String(constraint.min)}..${String(constraint.max)}`;
  const { conditional } = constraint;
  return conditional === undefined
    ? cardinality
    : `${cardinality}; required when ${conditional.field} is one of: ${conditional.values.join(", ")} (${conditional.invariantKey})`;
}

// The codes that FHIR R4 allows for MedicationRequest.intent. An imported resource can carry any
// value, and every reader of a finding or a preview sees the text. So only these are shown as they are.
const INTENT_CODES: readonly string[] = SUPPORTED_INVARIANTS.at(0)?.rule.validValues ?? [];

export function isIntentCode(value: unknown): value is string {
  return typeof value === "string" && INTENT_CODES.includes(value);
}

// The check and the stored evidence keep the value. Only the text leaves it out.
function describeIntent(intent: string | undefined): string {
  return isIntentCode(intent) ? `intent ${intent}` : "intent missing or not a FHIR code";
}

// An interval has no intent here, and a shape that cannot be read has no detail.
export function describeProven(proven: Proven): string {
  switch (proven.kind) {
    case "EXACT":
      return `Observed count ${String(proven.count)}, ${describeIntent(proven.intent)}`;
    case "INTERVAL":
      return `Proven range ${String(proven.min)}..${String(proven.max)}`;
    case "INVALID_SHAPE":
      return "Unreadable value shape";
  }
}
