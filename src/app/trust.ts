import { ProvenSchema, type EvidenceView } from "../engine/types";
import { EVALUATOR_VERSION } from "../engine/versions";
import type { EvidenceRecord } from "./types";

// The stored name keeps its first form, so that what is already stored stays readable.
export const KNOWN_EVALUATOR = { name: "contextguard-targeted-check", version: EVALUATOR_VERSION } as const;

function isFilled(text: string | undefined): boolean {
  return text !== undefined && text !== "";
}

// A server check counts only when this evaluator version made it, so an earlier version's record
// has to be checked again. An attested run is trusted by policy once an admin approved it. Nothing
// here verifies it, and the UI label says so. A simulated run can only come from the bundled sample
// (importBundle).
function isTrusted(record: EvidenceRecord): boolean {
  const { provenance } = record;
  switch (provenance.origin) {
    case "SERVER_CHECK":
      return record.evaluator.name === KNOWN_EVALUATOR.name && record.evaluator.version === KNOWN_EVALUATOR.version;
    case "ADMIN_ATTESTED":
      return isFilled(provenance.approvedBy) && isFilled(provenance.executionRef) && isFilled(provenance.executedAt);
    case "SIMULATED":
      return isFilled(provenance.executionRef) && isFilled(provenance.executedAt);
    default:
      return provenance satisfies never;
  }
}

export function assessTrust(record: EvidenceRecord): { trusted: boolean; complete: boolean } {
  return {
    trusted: isTrusted(record),
    complete: ProvenSchema.safeParse(record.proven).success && record.specHash !== "" && record.constraintHash !== "",
  };
}

export function toEvidenceView(record: EvidenceRecord): EvidenceView {
  return {
    id: record.id,
    artifactHash: record.artifactHash,
    specHash: record.specHash,
    constraintHash: record.constraintHash,
    origin: record.provenance.origin,
    proven: record.proven,
    ...assessTrust(record),
  };
}
