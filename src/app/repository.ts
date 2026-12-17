import type { z } from "zod";

import { canonicalJson } from "../engine/canonical-json";
import type { SpecSnapshot } from "../engine/types";
import type { ArtifactRevision, Assessment, CheckRun, EvidenceRecord, Finding } from "./types";

// An error of a repository says in key which record or list it is
// about, and the log of the resolver takes it from there. The message is for a reader of the
// code. Neither holds a value, and the resolver gives the user a text of its own.
export abstract class RepositoryError extends Error {
  readonly key: string;

  constructor(key: string, message: string) {
    super(message);
    this.key = key;
  }
}

export class ConcurrencyError extends RepositoryError {
  constructor(key: string, message: string) {
    super(key, message);
    this.name = "ConcurrencyError";
  }
}

export class ImmutableRecordError extends RepositoryError {
  constructor(key: string, message: string) {
    super(key, message);
    this.name = "ImmutableRecordError";
  }
}

// What a caller gave to store is not a record that could be read back. That is a
// fault of the caller, and nothing was written.
export class UnstorableValueError extends RepositoryError {
  constructor(key: string, message: string) {
    super(key, message);
    this.name = "UnstorableValueError";
  }
}

// A LimitError has one of these two messages, and the resolver shows the
// message as it is.
export const LIMIT_REACHED = "Limit reached. Reset demo data to continue.";
export const TOO_LARGE_TO_STORE = "Too large to store.";

export class LimitError extends RepositoryError {
  constructor(key: string, message: typeof LIMIT_REACHED | typeof TOO_LARGE_TO_STORE) {
    super(key, message);
    this.name = "LimitError";
  }
}

// A bundle takes what one import can write within the time of an invocation (8 artifacts, 16
// mappings, 32 evidence seeds), and an artifact keeps 10 evidence records, its seeds and the
// results of its checks together, where the plan has 200. 200 check runs for one finding.
export const LIMITS = {
  maxAssessments: 10,
  maxArtifactsPerBundle: 8,
  maxMappingsPerBundle: 16,
  maxSeedsPerBundle: 32,
  maxEvidencePerArtifact: 10,
  maxHistory: 200,
  maxRevisionsPerRecord: 300,
  maxCheckRunsPerFinding: 200,
  maxValueBytes: 230_000,
} as const;

// The name of each record and of each list, as the key table has it. The KVS
// repository stores a record under its name within the prefix of a generation, and both
// repositories give the name as the key of an error.
export const KEYS = {
  spec: (hash: string): string => `spec:${hash}`,
  artifact: (hash: string): string => `artifact:${hash}`,
  evidence: (id: string): string => `evidence:${id}`,
  assessment: (id: string): string => `assessment:${id}`,
  finding: (id: string): string => `finding:${id}`,
  assessmentLog: "log:assessments",
  findingLog: (assessmentId: string): string => `log:findings:${assessmentId}`,
  evidenceLog: (assessmentId: string, artifactName: string): string => `log:evidence:${assessmentId}:${artifactName}`,
  checkRunLog: (findingId: string): string => `checkruns:${findingId}`,
} as const;

export interface Repository {
  // A spec and an artifact are stored under the hash of their content. A put of what is stored
  // already changes nothing.
  getSpec(hash: string): Promise<SpecSnapshot | undefined>;
  putSpec(spec: SpecSnapshot): Promise<void>;
  getArtifact(hash: string): Promise<ArtifactRevision | undefined>;
  putArtifact(artifact: ArtifactRevision): Promise<void>;

  // IMP-07: a put with an id that is stored gives the stored record, with what it
  // says of who wrote and who approved it. It fails with an ImmutableRecordError only when
  // something that the id is made of differs.
  putEvidence(record: EvidenceRecord): Promise<EvidenceRecord>;
  // In the order of the puts.
  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]>;

  // expectedRevision null creates the record as revision 1. A number must be the latest revision,
  // and the result has the next one. Anything else is a ConcurrencyError.
  getAssessment(id: string): Promise<Assessment | undefined>;
  listAssessments(): Promise<Assessment[]>;
  putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment>;
  getFinding(id: string): Promise<Finding | undefined>;
  listFindings(assessmentId: string): Promise<Finding[]>;
  // An update keeps the assessment of the finding, or it is an ImmutableRecordError.
  putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding>;

  // Every run is kept, also one that equals an earlier run.
  appendCheckRun(findingId: string, run: CheckRun): Promise<void>;
  listCheckRuns(findingId: string): Promise<CheckRun[]>;

  // the LimitError that a create of this assessment, or of evidence with these ids for
  // this artifact, would end in is thrown here, and nothing is written. An id that has its record
  // needs no room. The KVS repository counts the slots of its log too: a write that failed
  // keeps its slot, so a log can be full while its list is not.
  assertRoomForAssessment(id: string): Promise<void>;
  assertRoomForEvidence(assessmentId: string, artifactName: string, ids: string[]): Promise<void>;

  // Nothing that was stored is visible afterwards. The KVS repository deletes nothing: it turns to
  // a new generation.
  reset(): Promise<void>;

  // A ConcurrencyError when another request reset the project since this repository
  // was opened, so that what it wrote is where no later request reads. A write operation asks
  // after its last write. The KVS repository reads the generation key again for the answer.
  assertGenerationIsActive(): Promise<void>;
}

function sayRevision(revision: number | null): string {
  return revision === null ? "no revision" : `revision ${String(revision)}`;
}

// Aturan revisi.
export function nextRevision(key: string, latest: { revision: number } | undefined, expectedRevision: number | null): number {
  const latestRevision = latest?.revision ?? null;
  if (latestRevision !== expectedRevision) {
    throw new ConcurrencyError(key, `${key} is at ${sayRevision(latestRevision)}, and the writer expected ${sayRevision(expectedRevision)}`);
  }
  assertBelowLimit(key, latestRevision ?? 0, LIMITS.maxRevisionsPerRecord);
  return (latestRevision ?? 0) + 1;
}

// key names the record or the list that is full.
export function assertBelowLimit(key: string, count: number, limit: number): void {
  if (count >= limit) {
    throw new LimitError(key, LIMIT_REACHED);
  }
}

// The limit is in UTF-8 bytes of the JSON text of a value. KVS took 245,760
// characters in one value in the tenant test, and the limit is below that.
// The KVS repository checks it before every write, and the import checks it for every record
// before its first write.
export function assertFitsInOneValue(key: string, value: unknown): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > LIMITS.maxValueBytes) {
    throw new LimitError(key, TOO_LARGE_TO_STORE);
  }
}

// what a put would refuse this record for, by the schema that reads it back or by its
// size, is refused here, so that the import and the check can ask for every record before their
// first write. A time that is not in the canonical form is one such reason.
export function assertStorable<T>(key: string, record: T, schema: z.ZodType<T>): void {
  assertFitsInOneValue(key, storedFormOf(key, record, schema));
}

export function assertHistoryFits(finding: Finding): void {
  if (finding.history.length > LIMITS.maxHistory) {
    throw new LimitError(KEYS.finding(finding.id), LIMIT_REACHED);
  }
}

// key table: what is stored under a hash is compared with what is put under it.
export function assertSameContent(key: string, stored: unknown, put: unknown): void {
  if (canonicalJson(stored) !== canonicalJson(put)) {
    throw new ImmutableRecordError(key, `${key} is stored with other content`);
  }
}

// IMP-07: what makes a piece of evidence the one it is. The id of evidence is the
// hash of this (ids.ts), and the fields are named one by one so that a whole record can be given.
// When and by whom a record was written is outside it, and so is who approved an attested run:
// those are facts about an import, not about the run. executionRef and executedAt say which run
// it was, so they are inside.
export function evidenceIdentityOf(evidence: Omit<EvidenceRecord, "id" | "createdAt" | "createdBy">): unknown {
  const { assessmentId, artifactName, profileCanonical, elementId, artifactHash, specHash, constraintHash, proven, evaluator, provenance } = evidence;
  const run =
    provenance.origin === "ADMIN_ATTESTED"
      ? { origin: provenance.origin, executionRef: provenance.executionRef, executedAt: provenance.executedAt }
      : provenance;
  return { assessmentId, artifactName, profileCanonical, elementId, artifactHash, specHash, constraintHash, proven, evaluator, provenance: run };
}

// The stored record is the answer to a put of the same evidence at another time, by another actor
// or with another approver, also when the put meets the record in the middle of its own write.
// What differs outside the identity stays as it is stored.
export function firstWriteOf(stored: EvidenceRecord, put: EvidenceRecord): EvidenceRecord {
  assertSameContent(KEYS.evidence(put.id), evidenceIdentityOf(stored), evidenceIdentityOf(put));
  return stored;
}

// The assessment of a finding says which list the finding is in. An update that
// changed it would take the finding out of that list, and no other list would have it.
export function assertSameAssessment(latest: Finding | undefined, put: Finding): void {
  if (latest !== undefined && latest.assessmentId !== put.assessmentId) {
    const key = KEYS.finding(put.id);
    throw new ImmutableRecordError(key, `${key} is stored for another assessment`);
  }
}

function holdsNonFiniteNumber(value: unknown): boolean {
  if (typeof value === "number") {
    return !Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.some(holdsNonFiniteNumber);
  }
  return typeof value === "object" && value !== null && Object.values(value).some(holdsNonFiniteNumber);
}

// A repository stores the JSON form of a record, and the form has to pass the schema
// that reads it. A number that is not finite is refused first, because JSON writes null for it
// without a word. The result is what both repositories store, keep and hand back, so a caller
// never holds a record that a later request would read differently.
export function storedFormOf<T>(key: string, value: T, schema: z.ZodType<T>): T {
  if (holdsNonFiniteNumber(value)) {
    throw new UnstorableValueError(key, `${key} holds a number that is not finite`);
  }
  const jsonForm: unknown = JSON.parse(JSON.stringify(value));
  const parsed = schema.safeParse(jsonForm);
  if (!parsed.success) {
    throw new UnstorableValueError(key, `${key} would not pass its schema when it is read back`);
  }
  return parsed.data;
}
