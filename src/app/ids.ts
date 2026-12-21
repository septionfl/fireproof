import { hashJson } from "../engine/canonical";
import type { AssessmentBundle } from "./assessment";
import { evidenceIdentityOf } from "./repository";
import type { EvidenceRecord, Versions } from "./types";

// An id is 128 bits of the hash of what it stands for, behind a prefix that names the kind of
// record.
function idOf(prefix: "a_" | "f_" | "e_", content: unknown): string {
  return `${prefix}${hashJson(content).slice(0, 32)}`;
}

// An assessment's identity includes the rule versions that decide what its definitions mean. So a
// re-import under new rules is a new assessment, not the old one again. The engine and evaluator
// versions are left out: after a change of those, the same assessment is recomputed. The current
// identityVersion is 3.
export function assessmentIdFor(bundle: AssessmentBundle, origin: "BUNDLED" | "CUSTOM", versions: Versions): string {
  return idOf("a_", {
    identityVersion: 3,
    origin,
    versions: { normalization: versions.normalization, registry: versions.registry },
    bundle,
  });
}

export function findingIdFor(assessmentId: string, artifactName: string, profileCanonical: string, elementId: string): string {
  return idOf("f_", { assessmentId, artifactName, profileCanonical, elementId });
}

// Evidence is addressed by what it says, so a second admin who repeats an import meets the first
// admin's record. The repository decides what counts as the same: it compares the same fields when
// a put meets a stored id.
export function evidenceIdFor(content: Omit<EvidenceRecord, "id" | "createdAt" | "createdBy">): string {
  return idOf("e_", evidenceIdentityOf(content));
}
