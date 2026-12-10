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

// 25 evidence records for one artifact, where the plan has 200. 200 check runs for one
// finding.
export const LIMITS = {
  maxAssessments: 10,
  maxArtifactsPerBundle: 20,
  maxMappingsPerBundle: 50,
  maxEvidencePerArtifact: 25,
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

  // IMP-07: a put with an id that is stored gives the stored record, and fails with an
  // ImmutableRecordError only when a field other than createdAt and createdBy differs.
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

  // Nothing that was stored is visible afterwards. The KVS repository deletes nothing: it turns to
  // a new generation.
  reset(): Promise<void>;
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
// characters in one value in the spike, and the limit is below that.
// The KVS repository checks it before every write, and the import checks it for every record
// before its first write.
export function assertFitsInOneValue(key: string, value: unknown): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > LIMITS.maxValueBytes) {
    throw new LimitError(key, TOO_LARGE_TO_STORE);
  }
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

// IMP-07: the stored record is the answer to a put of the same evidence at another time or by
// another actor. canonicalJson leaves out a property that is undefined.
export function firstWriteOf(stored: EvidenceRecord, put: EvidenceRecord): EvidenceRecord {
  assertSameContent(
    KEYS.evidence(put.id),
    { ...stored, createdAt: undefined, createdBy: undefined },
    { ...put, createdAt: undefined, createdBy: undefined },
  );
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
