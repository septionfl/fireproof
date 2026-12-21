import { constraintHash } from "./constraint";
import { bounds, relate } from "./relate";
import { ReconcileInputSchema } from "./types";
import type { ElementConstraint, EvidenceOrigin, EvidenceView, Proven, ReasonCode, ReconcileResult, Verdict } from "./types";

type CountedProven = Proven & { kind: "EXACT" | "INTERVAL" };
type CountedEvidence = EvidenceView & { proven: CountedProven };

function hasCount(view: EvidenceView): view is CountedEvidence {
  return view.proven.kind !== "INVALID_SHAPE";
}

// The ids of a result are unique and sorted. They are unique because the evidence is deduped before
// any of it is selected.
function idsOf(views: EvidenceView[]): string[] {
  return views.map((view) => view.id).sort();
}

// A verdict that does not come from the relation of the chosen evidence to the rule has no basis.
function withoutBasis(verdict: Verdict, reasonCode: ReasonCode, views: EvidenceView[]): ReconcileResult {
  return { verdict, reasonCode, evidenceIds: idsOf(views), basis: null };
}

// The parse has refused an id that comes with two contents, so views with one id are copies of each
// other, and the first one stands for all of them.
function dedupeEvidence(evidence: EvidenceView[]): EvidenceView[] {
  const firstById = new Map<string, EvidenceView>();
  for (const view of evidence) {
    if (!firstById.has(view.id)) {
      firstById.set(view.id, view);
    }
  }
  return [...firstById.values()];
}

function recordedIntents(views: CountedEvidence[]): string[] {
  return [...new Set(views.flatMap((view) => (view.proven.intent === undefined ? [] : [view.proven.intent])))];
}

// The counts that every view of the set allows: from the highest of the lows to the lowest of the
// highs. None is left when the first is above the second.
function sharedBounds(views: CountedEvidence[]): [number, number] {
  const boundsOfViews = views.map((view) => bounds(view.proven));
  return [Math.max(...boundsOfViews.map(([lowest]) => lowest)), Math.min(...boundsOfViews.map(([, highest]) => highest))];
}

// What a set of views proves together. The checks before it leave at most one intent in the set, so
// a view that records none takes it from a view that does.
function combine(views: CountedEvidence[]): CountedProven {
  const [lowest, highest] = sharedBounds(views);
  return {
    kind: "INTERVAL",
    min: lowest,
    max: highest === Number.POSITIVE_INFINITY ? "*" : highest,
    intent: recordedIntents(views).at(0),
  };
}

// The server checks decide alone when they prove or refute the rule, so weaker evidence that agrees
// with them does not lower their answer.
function chooseDecidingEvidence(same: CountedEvidence[], constraint: ElementConstraint): CountedEvidence[] {
  const server = same.filter((view) => view.origin === "SERVER_CHECK");
  if (server.length === 0) {
    return same;
  }
  const relation = relate(combine(server), constraint);
  return relation === "ENTAILS" || relation === "DISJOINT" ? server : same;
}

function basisOf(chosen: EvidenceView[]): EvidenceOrigin {
  if (chosen.every((view) => view.origin === "SERVER_CHECK")) {
    return "SERVER_CHECK";
  }
  return chosen.some((view) => view.origin === "SIMULATED") ? "SIMULATED" : "ADMIN_ATTESTED";
}

function verdictOfCurrentEvidence(same: CountedEvidence[], constraint: ElementConstraint, targetSpecHash: string): ReconcileResult {
  const chosen = chooseDecidingEvidence(same, constraint);
  const basis = basisOf(chosen);
  const relation = relate(combine(chosen), constraint);
  // A check is a run against the target only when it has the hash of the target spec and the hash
  // of this constraint. The function reconcileEvidence has bound it to the artifact revision and to
  // trusted, complete evidence. The run decides only when its own observation gives the relation,
  // so a check that takes its intent or its count from another entry is no check result.
  const targetConstraintHash = constraintHash(constraint);
  const targetRunGivesRelationAlone = chosen.some(
    (view) =>
      view.origin === "SERVER_CHECK" &&
      view.specHash === targetSpecHash &&
      view.constraintHash === targetConstraintHash &&
      relate(view.proven, constraint) === relation,
  );
  const decidedByTargetCheck = targetRunGivesRelationAlone && basis === "SERVER_CHECK";
  const withBasis = (verdict: Verdict, reasonCode: ReasonCode): ReconcileResult => ({
    verdict,
    reasonCode,
    evidenceIds: idsOf(chosen),
    basis,
  });

  switch (relation) {
    case "ENTAILS":
      return decidedByTargetCheck ? withBasis("VERIFIED", "CURRENT_CHECK_PASSED") : withBasis("RETAINED", "EVIDENCE_ENTAILS_TARGET");
    case "DISJOINT":
      return decidedByTargetCheck ? withBasis("CONFLICT", "CURRENT_CHECK_FAILED") : withBasis("REVALIDATE", "EVIDENCE_INSUFFICIENT");
    case "OVERLAPS":
      return withBasis("REVALIDATE", "EVIDENCE_INSUFFICIENT");
    case "UNDETERMINED_INTENT":
      return withBasis("UNKNOWN", "INTENT_UNRESOLVED");
    // relate gives this only for an observation of that kind, and combine makes an interval. The
    // compiler asks for the case, and it gets the answer that reconcileEvidence gives an invalid
    // shape.
    case "INVALID_SHAPE":
      return withBasis("UNKNOWN", "INVALID_SHAPE");
  }
}

// The order of the checks is binding: when more than one fails, the first gives the verdict.
function reconcileEvidence(
  evidence: EvidenceView[],
  constraint: ElementConstraint,
  targetSpecHash: string,
  currentArtifactHash: string,
): ReconcileResult {
  const usable = evidence.filter((view) => view.trusted && view.complete);
  if (evidence.length > 0 && usable.length === 0) {
    return withoutBasis("UNKNOWN", "PROVENANCE_UNTRUSTED", []);
  }
  const same = usable.filter((view) => view.artifactHash === currentArtifactHash);
  if (same.length === 0) {
    return usable.length > 0
      ? withoutBasis("REVALIDATE", "ARTIFACT_REVISION_CHANGED", usable)
      : withoutBasis("REVALIDATE", "EVIDENCE_INSUFFICIENT", []);
  }
  // A shape that the evaluator cannot read is never counted, also not beside evidence that can be
  // counted.
  const counted = same.filter(hasCount);
  if (counted.length < same.length) {
    return withoutBasis("UNKNOWN", "INVALID_SHAPE", same.filter((view) => !hasCount(view)));
  }
  // An intent outside the binding is asked about before a contradiction is.
  const intents = recordedIntents(counted);
  const rule = constraint.conditional;
  if (rule !== undefined && intents.some((intent) => !rule.validValues.includes(intent))) {
    return withoutBasis("UNKNOWN", "INTENT_UNRESOLVED", counted);
  }
  const [lowest, highest] = sharedBounds(counted);
  if (intents.length > 1 || lowest > highest) {
    return withoutBasis("UNKNOWN", "CONTRADICTORY_EVIDENCE", counted);
  }
  return verdictOfCurrentEvidence(counted, constraint, targetSpecHash);
}

// The checks of applicability and of the rule come before any evidence is selected, so their
// results name no evidence ids.
export function reconcile(input: unknown): ReconcileResult {
  const parsed = ReconcileInputSchema.safeParse(input);
  if (!parsed.success) {
    return withoutBasis("UNKNOWN", "INPUT_INVALID", []);
  }
  const { constraint, targetSpecHash, currentArtifactHash, applicability, evidence } = parsed.data;
  if (applicability.status === "UNRESOLVED") {
    return withoutBasis("UNKNOWN", "APPLICABILITY_UNRESOLVED", []);
  }
  if (applicability.status === "EXCLUDED") {
    return applicability.scopeRecordTrusted
      ? withoutBasis("NOT_APPLICABLE", "AUTHORIZED_SCOPE_EXCLUSION", [])
      : withoutBasis("UNKNOWN", "PROVENANCE_UNTRUSTED", []);
  }
  if (constraint.kind === "UNSUPPORTED") {
    return withoutBasis("UNKNOWN", "UNSUPPORTED_RULE", []);
  }
  return reconcileEvidence(dedupeEvidence(evidence), constraint, targetSpecHash, currentArtifactHash);
}
