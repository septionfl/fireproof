import { canonicalJson } from "../engine/canonical-json";
import { constraintHash, resolveConstraint } from "../engine/constraint";
import { diffSnapshots } from "../engine/diff";
import { BASE_LIMITATIONS, SCOPE_TEXT, explainResult } from "../engine/explain";
import { reconcile } from "../engine/reconcile";
import type { Constraint, ReconcileResult, SpecSnapshot } from "../engine/types";
import { ENGINE_VERSION, EVALUATOR_VERSION, NORMALIZATION_VERSION, REGISTRY_VERSION } from "../engine/versions";
import { toEvidenceView } from "./trust";
import type { AssessmentMapping, EvidenceRecord, Finding, HistoryEntry, LiveVerdict, Recorded, Versions } from "./types";

// Plan refinement 43: the versions of the rules that this code runs. They are stored with every
// assessment and with every history entry.
export const CURRENT_VERSIONS: Versions = {
  engine: ENGINE_VERSION,
  evaluator: EVALUATOR_VERSION,
  normalization: NORMALIZATION_VERSION,
  registry: REGISTRY_VERSION,
};

// Another engine version is only a reason to compute again, and another evaluator version is
// for the trust rules, which read the evaluator of each evidence record.
export function wasMadeUnderTheCurrentRules(versions: Versions): boolean {
  return versions.normalization === NORMALIZATION_VERSION && versions.registry === REGISTRY_VERSION;
}

// The texts are the plan's.
function limitationsOf(elementId: string, source: SpecSnapshot, target: SpecSnapshot, targetConstraint: Constraint): string[] {
  const limitations = [...BASE_LIMITATIONS];
  if (targetConstraint.kind === "UNSUPPORTED") {
    limitations.push(`Not evaluated: ${targetConstraint.detail}`);
  }
  if (diffSnapshots(source, target).some((change) => change.type === "UNSUPPORTED_FIELD_CHANGED" && change.elementId === elementId)) {
    limitations.push("Other definition changes on this element were not evaluated.");
  }
  return limitations;
}

// Pure, and the same for the path that reads and the path that writes, so the
// verdict that is shown is the one that would be recorded.
export function evaluateFinding(input: {
  mapping: AssessmentMapping;
  source: SpecSnapshot;
  target: SpecSnapshot;
  evidence: EvidenceRecord[];
  // The versions that the assessment was made under.
  versions: Versions;
}): LiveVerdict {
  const { mapping, source, target, evidence, versions } = input;
  const sourceConstraint = resolveConstraint(source, mapping.elementId);
  const targetConstraint = resolveConstraint(target, mapping.elementId);
  // The verdict for an assessment of other rules comes before reconcile, so it rests on no
  // evidence and has no basis.
  const result: ReconcileResult = wasMadeUnderTheCurrentRules(versions)
    ? reconcile({
        constraint: targetConstraint,
        targetSpecHash: target.hash,
        currentArtifactHash: mapping.artifactHash,
        applicability: { status: mapping.applicability },
        evidence: evidence
          .filter((record) => record.profileCanonical === mapping.profileCanonical && record.elementId === mapping.elementId)
          .map(toEvidenceView),
      })
    : { verdict: "UNKNOWN", reasonCode: "VERSION_INCOMPATIBLE", evidenceIds: [], basis: null };
  return {
    verdict: result.verdict,
    reasonCode: result.reasonCode,
    basis: result.basis,
    evidenceIds: result.evidenceIds,
    artifactHash: mapping.artifactHash,
    targetSpecHash: target.hash,
    constraintHash: constraintHash(targetConstraint),
    explanation: explainResult(result),
    scope: SCOPE_TEXT,
    limitations: limitationsOf(mapping.elementId, source, target, targetConstraint),
    sourceConstraint,
    targetConstraint,
  };
}

// V12-23: the part of a verdict that is stored with a finding and in its history.
export function recordedOf(live: LiveVerdict): Recorded {
  return {
    verdict: live.verdict,
    reasonCode: live.reasonCode,
    basis: live.basis,
    evidenceIds: live.evidenceIds,
    artifactHash: live.artifactHash,
    targetSpecHash: live.targetSpecHash,
    constraintHash: live.constraintHash,
  };
}

export function isStale(recorded: Recorded, live: LiveVerdict): boolean {
  return canonicalJson(recorded) !== canonicalJson(recordedOf(live));
}

// runAssessment: the verdict that is computed now becomes the recorded one, and a
// history entry says what the verdict was before. Everything else of the finding stays, the
// remediation with it. Trigger says what made the entry.
export function withVerdictRecorded(finding: Finding, live: LiveVerdict, entry: Pick<HistoryEntry, "at" | "actor" | "versions" | "trigger">): Finding {
  const recorded = recordedOf(live);
  return { ...finding, recorded, history: [...finding.history, { ...recorded, ...entry, from: finding.recorded.verdict }] };
}
