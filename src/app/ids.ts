import { hashJson } from "../engine/canonical";
import type { AssessmentBundle } from "./assessment";
import type { EvidenceRecord, Versions } from "./types";

// V12-07: an id is 128 bits of the hash of what it stands for, behind a prefix that says what kind
// of record it names.
function idOf(prefix: "a_" | "f_" | "e_", content: unknown): string {
  return `${prefix}${hashJson(content).slice(0, 32)}`;
}

// The identity of an assessment includes the versions of the rules that decide what its
// definitions mean, so a re-import under new rules is a new assessment and not the old one again.
// The engine and evaluator versions are left out: after a change of those, the same assessment is
// computed again. identityVersion is 3 instead of the earlier 2.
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

// IMP-07: evidence is addressed by what it says. When and by whom it was written is not part of
// that, and the fields are named one by one so that a whole record can be given.
// Who approved an attested run is a fact about the import, as
// createdBy is, so it is not part of the id either, and a second admin who repeats an import meets
// the record of the first. executionRef and executedAt say which run it was, so they stay.
export function evidenceIdFor(content: Omit<EvidenceRecord, "id" | "createdAt" | "createdBy">): string {
  const { assessmentId, artifactName, profileCanonical, elementId, artifactHash, specHash, constraintHash, proven, evaluator, provenance } = content;
  const run =
    provenance.origin === "ADMIN_ATTESTED"
      ? { origin: provenance.origin, executionRef: provenance.executionRef, executedAt: provenance.executedAt }
      : provenance;
  return idOf("e_", { assessmentId, artifactName, profileCanonical, elementId, artifactHash, specHash, constraintHash, proven, evaluator, provenance: run });
}
