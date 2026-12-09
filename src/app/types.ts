import type { Relation } from "../engine/relate";
import type { Change, EvidenceOrigin, Proven, ReasonCode, Verdict } from "../engine/types";

// IMP-07: an artifact revision is addressed by the hash of its content and holds nothing else.
export type ArtifactRevision = { hash: string; resource: unknown };

// V12-03: approvedBy is absent when nobody approved the attestation.
export type EvidenceProvenance =
  | { origin: "SERVER_CHECK" }
  | { origin: "ADMIN_ATTESTED"; approvedBy?: string; executionRef: string; executedAt: string }
  | { origin: "SIMULATED"; executionRef: string; executedAt: string };

// IMP-07: createdAt and createdBy say when and by whom the record was written. They are not part
// of what the record is, so a second write of the same evidence gives the first record.
export type EvidenceRecord = {
  id: string;
  assessmentId: string;
  artifactName: string;
  profileCanonical: string;
  elementId: string;
  artifactHash: string;
  specHash: string;
  constraintHash: string;
  proven: Proven;
  evaluator: { name: string; version: string };
  provenance: EvidenceProvenance;
  createdAt: string;
  createdBy: string;
};

export type AssessmentMapping = {
  artifactName: string;
  artifactHash: string;
  profileCanonical: string;
  elementId: string;
  applicability: "APPLICABLE" | "UNRESOLVED";
  findingId: string;
};

// AUD-12: the server sets the label. A bundle cannot.
export type SpecLabel = "PUBLISHED" | "SYNTHETIC" | "CUSTOM";

export type Versions = { engine: string; evaluator: string; normalization: string; registry: string };

// Where a definition came from belongs to the import, not to the stored spec.
export type SpecProvenance = { sourceUrl: string; accessedAt?: string };

export type Assessment = {
  id: string;
  name: string;
  origin: "BUNDLED" | "CUSTOM";
  createdAt: string;
  createdBy: string;
  versions: Versions;
  specPairs: {
    profileCanonical: string;
    sourceHash: string;
    targetHash: string;
    label: SpecLabel;
    sourceProvenance: SpecProvenance;
    targetProvenance: SpecProvenance;
  }[];
  changes: { profileCanonical: string; changes: Change[] }[];
  mappings: AssessmentMapping[];
  revision: number;
};

// V12-23: the verdict together with what it was decided against.
export type Recorded = {
  verdict: Verdict;
  reasonCode: ReasonCode;
  basis: EvidenceOrigin | null;
  evidenceIds: string[];
  artifactHash: string;
  targetSpecHash: string;
  constraintHash: string;
};

// Trigger says what made the entry.
export type HistoryEntry = Recorded & {
  at: string;
  actor: string;
  versions: Versions;
  from?: Verdict;
  trigger: "IMPORT" | "CHECK" | "REASSESS";
};

// V12-12: UNCERTAIN is a create whose outcome is not known. CREATED has createdAt, so that a
// check run can be told to be later than the work item.
export type Remediation =
  | { state: "PENDING_CREATE"; correlationKey: string; startedAt: string; forArtifactHash: string }
  | { state: "UNCERTAIN"; correlationKey: string; since: string; retryNotBefore: string; forArtifactHash: string }
  | { state: "CREATED"; correlationKey: string; issueId: string; issueKey: string; createdAt: string; forArtifactHash: string };

// Plan refinement 28: the verdict that is shown is computed when the finding is read. recorded is
// what the history saw last.
export type Finding = {
  id: string;
  assessmentId: string;
  artifactName: string;
  profileCanonical: string;
  elementId: string;
  recorded: Recorded;
  remediation?: Remediation;
  history: HistoryEntry[];
  revision: number;
};

// One run of a check. Evidence is addressed by its content, so two runs with the same
// outcome share one evidence record, and only the runs show that the second one took place.
export type CheckRun = {
  at: string;
  actor: string;
  evidenceId: string;
  artifactHash: string;
  specHash: string;
  constraintHash: string;
  evaluatorVersion: string;
  result: Relation;
};
