import { z } from "zod";

import type { Summary } from "../engine/group";
import type { Relation } from "../engine/relate";
import {
  ProvenSchema,
  REASON_CODES,
  VERDICTS,
  type Change,
  type ChangeClass,
  type Constraint,
  type EvidenceOrigin,
  type MaxCard,
  type Proven,
  type ReasonCode,
  type SpecSnapshot,
  type Verdict,
} from "../engine/types";
import { isCalendarDate, isCanonicalInstant } from "./instant";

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

// The plan has the next three types in evaluate.ts and assessment.ts.
// the views take them, and those two modules reach node:crypto through the hashes, so the types are
// here, in a module that reaches no Node built-in.

// The verdict as it is computed now, with what the user is told about it.
export type LiveVerdict = Recorded & {
  explanation: string;
  scope: string;
  limitations: string[];
  sourceConstraint: Constraint;
  targetConstraint: Constraint;
};

// stale says that the stored verdict is no longer the one that is computed now.
export type FindingState = { finding: Finding; live: LiveVerdict; stale: boolean };

// V12-17: every change of every spec pair is in exactly one of the four groups.
export type AssessmentView = {
  assessment: Assessment;
  findings: FindingState[];
  summary: Summary;
  specs: { profileCanonical: string; sourceVersion: string; targetVersion: string; label: SpecLabel }[];
  changeGroups: Record<ChangeClass, { profileCanonical: string; change: Change }[]>;
};

// The records as they are stored. The KVS repository reads every record through its schema,
// and each repository must check with the same schema what it
// is given to store, so the schemas are here and not in the adapter. The compiler checks each one
// against its type in one direction only: what the schema gives fits the type. A value of the type
// that the schema refuses shows up in a round trip (tests/app/repository.contract.ts).
// A time is stored in the one form that toISOString writes, so that two stored times are
// the same instant exactly when they are the same text, and a later instant is a greater text.
// accessedAt of a spec is not among them: it is the day on which a definition was accessed, a
// calendar date and no instant.
const InstantSchema = z.string().refine(isCanonicalInstant);

const CountSchema = z.int().nonnegative();
const MaxCardSchema = z.union([CountSchema, z.literal("*")]);
const CardSchema = z.strictObject({ min: CountSchema, max: MaxCardSchema });

// Min and max are checked against each other, as plan refinement 17
// (IMP-01) has it for an observation and a constraint. normalizeSnapshot refuses such an element
// (INVALID_CARDINALITY), so no spec that the app writes has one.
function rejectInvertedRange(range: { min: number; max: MaxCard }, ctx: z.core.$RefinementCtx): void {
  if (range.max !== "*" && range.min > range.max) {
    ctx.addIssue("min must not be greater than max");
  }
}

export const SpecSnapshotSchema: z.ZodType<SpecSnapshot> = z.strictObject({
  hash: z.string(),
  canonical: z.string(),
  version: z.string(),
  type: z.string(),
  kind: z.string(),
  derivation: z.string(),
  fhirVersion: z.string(),
  elements: z.array(
    z
      .strictObject({
        id: z.string(),
        min: CountSchema,
        max: MaxCardSchema,
        types: z.array(z.string()),
        condition: z.array(z.string()),
        sliced: z.boolean(),
        otherHash: z.string(),
      })
      .superRefine(rejectInvertedRange),
  ),
  invariants: z.array(
    z.strictObject({
      key: z.string(),
      severity: z.string(),
      human: z.string(),
      expression: z.string(),
      elementId: z.string(),
      elementIds: z.array(z.string()),
    }),
  ),
});

// The resource was checked when its bundle was imported, and the evaluator guards the
// shape of what it reads.
export const ArtifactRevisionSchema: z.ZodType<ArtifactRevision> = z.strictObject({ hash: z.string(), resource: z.unknown() });

export const EvidenceRecordSchema: z.ZodType<EvidenceRecord> = z.strictObject({
  id: z.string(),
  assessmentId: z.string(),
  artifactName: z.string(),
  profileCanonical: z.string(),
  elementId: z.string(),
  artifactHash: z.string(),
  specHash: z.string(),
  constraintHash: z.string(),
  proven: ProvenSchema,
  evaluator: z.strictObject({ name: z.string(), version: z.string() }),
  provenance: z.discriminatedUnion("origin", [
    z.strictObject({ origin: z.literal("SERVER_CHECK") }),
    z.strictObject({
      origin: z.literal("ADMIN_ATTESTED"),
      approvedBy: z.string().optional(),
      executionRef: z.string(),
      executedAt: InstantSchema,
    }),
    z.strictObject({ origin: z.literal("SIMULATED"), executionRef: z.string(), executedAt: InstantSchema }),
  ]),
  createdAt: InstantSchema,
  createdBy: z.string(),
});

const ChangeSchema: z.ZodType<Change> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("CARDINALITY_CHANGED"),
    elementId: z.string(),
    from: CardSchema,
    to: CardSchema,
    direction: z.enum(["TIGHTENED", "RELAXED", "MIXED"]),
  }),
  z.strictObject({ type: z.enum(["ELEMENT_ADDED", "ELEMENT_REMOVED"]), elementId: z.string() }),
  z.strictObject({
    type: z.enum(["INVARIANT_ADDED", "INVARIANT_REMOVED", "INVARIANT_CHANGED"]),
    key: z.string(),
    elementId: z.string(),
    supported: z.boolean(),
  }),
  z.strictObject({ type: z.literal("CONDITION_CHANGED"), elementId: z.string(), from: z.array(z.string()), to: z.array(z.string()) }),
  z.strictObject({ type: z.literal("UNSUPPORTED_FIELD_CHANGED"), elementId: z.string() }),
]);

const VersionsSchema = z.strictObject({
  engine: z.string(),
  evaluator: z.string(),
  normalization: z.string(),
  registry: z.string(),
});


const SpecProvenanceSchema = z.strictObject({ sourceUrl: z.string(), accessedAt: z.string().refine(isCalendarDate).optional() });

const RevisionSchema = z.int().positive();

export const AssessmentSchema: z.ZodType<Assessment> = z.strictObject({
  id: z.string(),
  name: z.string(),
  origin: z.enum(["BUNDLED", "CUSTOM"]),
  createdAt: InstantSchema,
  createdBy: z.string(),
  versions: VersionsSchema,
  specPairs: z.array(
    z.strictObject({
      profileCanonical: z.string(),
      sourceHash: z.string(),
      targetHash: z.string(),
      label: z.enum(["PUBLISHED", "SYNTHETIC", "CUSTOM"]),
      sourceProvenance: SpecProvenanceSchema,
      targetProvenance: SpecProvenanceSchema,
    }),
  ),
  changes: z.array(z.strictObject({ profileCanonical: z.string(), changes: z.array(ChangeSchema) })),
  mappings: z.array(
    z.strictObject({
      artifactName: z.string(),
      artifactHash: z.string(),
      profileCanonical: z.string(),
      elementId: z.string(),
      applicability: z.enum(["APPLICABLE", "UNRESOLVED"]),
      findingId: z.string(),
    }),
  ),
  revision: RevisionSchema,
});

const RecordedSchema = z.strictObject({
  verdict: z.enum(VERDICTS),
  reasonCode: z.enum(REASON_CODES),
  basis: z.enum(["SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED"]).nullable(),
  evidenceIds: z.array(z.string()),
  artifactHash: z.string(),
  targetSpecHash: z.string(),
  constraintHash: z.string(),
});

export const FindingSchema: z.ZodType<Finding> = z.strictObject({
  id: z.string(),
  assessmentId: z.string(),
  artifactName: z.string(),
  profileCanonical: z.string(),
  elementId: z.string(),
  recorded: RecordedSchema,
  remediation: z
    .discriminatedUnion("state", [
      z.strictObject({
        state: z.literal("PENDING_CREATE"),
        correlationKey: z.string(),
        startedAt: InstantSchema,
        forArtifactHash: z.string(),
      }),
      z.strictObject({
        state: z.literal("UNCERTAIN"),
        correlationKey: z.string(),
        since: InstantSchema,
        retryNotBefore: InstantSchema,
        forArtifactHash: z.string(),
      }),
      z.strictObject({
        state: z.literal("CREATED"),
        correlationKey: z.string(),
        issueId: z.string(),
        issueKey: z.string(),
        createdAt: InstantSchema,
        forArtifactHash: z.string(),
      }),
    ])
    .optional(),
  history: z.array(
    RecordedSchema.extend({
      at: InstantSchema,
      actor: z.string(),
      versions: VersionsSchema,
      from: z.enum(VERDICTS).optional(),
      trigger: z.enum(["IMPORT", "CHECK", "REASSESS"]),
    }),
  ),
  revision: RevisionSchema,
});


export const CheckRunSchema: z.ZodType<CheckRun> = z.strictObject({
  at: InstantSchema,
  actor: z.string(),
  evidenceId: z.string(),
  artifactHash: z.string(),
  specHash: z.string(),
  constraintHash: z.string(),
  evaluatorVersion: z.string(),
  result: z.enum(["ENTAILS", "DISJOINT", "OVERLAPS", "INVALID_SHAPE", "UNDETERMINED_INTENT"]),
});
