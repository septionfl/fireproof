import type { SpecSnapshot } from "../../src/engine/types";
import {
  KEYS,
  LIMITS,
  LIMIT_REACHED,
  LimitError,
  assertBelowLimit,
  assertHistoryFits,
  assertSameAssessment,
  assertSameContent,
  firstWriteOf,
  nextRevision,
  storedFormOf,
  type Repository,
} from "../../src/app/repository";
import {
  ArtifactRevisionSchema,
  AssessmentSchema,
  CheckRunSchema,
  EvidenceRecordSchema,
  FindingSchema,
  SpecSnapshotSchema,
  type ArtifactRevision,
  type Assessment,
  type CheckRun,
  type EvidenceRecord,
  type Finding,
} from "../../src/app/types";

// The work of every method runs at once and without an await, so no two calls interleave. An
// error that the work throws has to reject the promise, as it does in the KVS repository, and a
// method that is not async would throw it at the caller instead.
function asPromise<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

function putUnderHash<T>(records: Map<string, T>, key: string, put: T): void {
  const stored = records.get(key);
  if (stored === undefined) {
    records.set(key, put);
  } else {
    assertSameContent(key, stored, put);
  }
}

// The same count limits as the KVS repository, and no caller holds an object of the repository.
// What is kept is the JSON form of a record, which storedFormOf builds as a new
// object, and structuredClone copies it on the way out. A Map keeps the order in which its keys
// were first set, which is the order the lists are given in. A record is kept under
// the name that the KVS repository gives it, so both name it the same way in an error.
export class MemoryRepository implements Repository {
  private readonly specs = new Map<string, SpecSnapshot>();
  private readonly artifacts = new Map<string, ArtifactRevision>();
  private readonly evidence = new Map<string, EvidenceRecord>();
  private readonly assessments = new Map<string, Assessment>();
  private readonly findings = new Map<string, Finding>();
  private readonly checkRuns = new Map<string, CheckRun[]>();

  getSpec(hash: string): Promise<SpecSnapshot | undefined> {
    return asPromise(() => structuredClone(this.specs.get(KEYS.spec(hash))));
  }

  putSpec(spec: SpecSnapshot): Promise<void> {
    return asPromise(() => {
      const key = KEYS.spec(spec.hash);
      putUnderHash(this.specs, key, storedFormOf(key, spec, SpecSnapshotSchema));
    });
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return asPromise(() => structuredClone(this.artifacts.get(KEYS.artifact(hash))));
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return asPromise(() => {
      const key = KEYS.artifact(artifact.hash);
      putUnderHash(this.artifacts, key, storedFormOf(key, artifact, ArtifactRevisionSchema));
    });
  }

  putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    return asPromise(() => {
      const key = KEYS.evidence(record.id);
      const put = storedFormOf(key, record, EvidenceRecordSchema);
      const stored = this.evidence.get(key);
      if (stored !== undefined) {
        return structuredClone(firstWriteOf(stored, put));
      }
      assertBelowLimit(
        KEYS.evidenceLog(put.assessmentId, put.artifactName),
        this.evidenceOf(put.assessmentId, put.artifactName).length,
        LIMITS.maxEvidencePerArtifact,
      );
      this.evidence.set(key, put);
      return structuredClone(put);
    });
  }

  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]> {
    return asPromise(() => structuredClone(this.evidenceOf(assessmentId, artifactName)));
  }

  getAssessment(id: string): Promise<Assessment | undefined> {
    return asPromise(() => structuredClone(this.assessments.get(KEYS.assessment(id))));
  }

  listAssessments(): Promise<Assessment[]> {
    return asPromise(() => structuredClone([...this.assessments.values()]));
  }

  putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment> {
    return asPromise(() => {
      const key = KEYS.assessment(assessment.id);
      const revision = nextRevision(key, this.assessments.get(key), expectedRevision);
      const next = storedFormOf(key, { ...assessment, revision }, AssessmentSchema);
      if (expectedRevision === null) {
        assertBelowLimit(KEYS.assessmentLog, this.assessments.size, LIMITS.maxAssessments);
      }
      this.assessments.set(key, next);
      return structuredClone(next);
    });
  }

  getFinding(id: string): Promise<Finding | undefined> {
    return asPromise(() => structuredClone(this.findings.get(KEYS.finding(id))));
  }

  listFindings(assessmentId: string): Promise<Finding[]> {
    return asPromise(() => structuredClone(this.findingsOf(assessmentId)));
  }

  putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding> {
    return asPromise(() => {
      assertHistoryFits(finding);
      const key = KEYS.finding(finding.id);
      const latest = this.findings.get(key);
      const revision = nextRevision(key, latest, expectedRevision);
      assertSameAssessment(latest, finding);
      const next = storedFormOf(key, { ...finding, revision }, FindingSchema);
      if (expectedRevision === null) {
        assertBelowLimit(KEYS.findingLog(next.assessmentId), this.findingsOf(next.assessmentId).length, LIMITS.maxMappingsPerBundle);
      }
      this.findings.set(key, next);
      return structuredClone(next);
    });
  }

  appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    return asPromise(() => {
      const key = KEYS.checkRunLog(findingId);
      const put = storedFormOf(key, run, CheckRunSchema);
      const runs = this.checkRuns.get(key) ?? [];
      assertBelowLimit(key, runs.length, LIMITS.maxCheckRunsPerFinding);
      this.checkRuns.set(key, [...runs, put]);
    });
  }

  listCheckRuns(findingId: string): Promise<CheckRun[]> {
    return asPromise(() => structuredClone(this.checkRuns.get(KEYS.checkRunLog(findingId)) ?? []));
  }

  assertRoomForAssessment(id: string): Promise<void> {
    return asPromise(() => {
      if (!this.assessments.has(KEYS.assessment(id))) {
        assertBelowLimit(KEYS.assessmentLog, this.assessments.size, LIMITS.maxAssessments);
      }
    });
  }

  assertRoomForEvidence(assessmentId: string, artifactName: string, ids: string[]): Promise<void> {
    return asPromise(() => {
      const stored = new Set(this.evidenceOf(assessmentId, artifactName).map((record) => record.id));
      const created = new Set(ids.filter((id) => !stored.has(id)));
      if (stored.size + created.size > LIMITS.maxEvidencePerArtifact) {
        throw new LimitError(KEYS.evidenceLog(assessmentId, artifactName), LIMIT_REACHED);
      }
    });
  }

  // This repository is all there is of its project, and only its own reset empties
  // it.
  assertGenerationIsActive(): Promise<void> {
    return Promise.resolve();
  }

  reset(): Promise<void> {
    return asPromise(() => {
      this.specs.clear();
      this.artifacts.clear();
      this.evidence.clear();
      this.assessments.clear();
      this.findings.clear();
      this.checkRuns.clear();
    });
  }

  private evidenceOf(assessmentId: string, artifactName: string): EvidenceRecord[] {
    return [...this.evidence.values()].filter((record) => record.assessmentId === assessmentId && record.artifactName === artifactName);
  }

  private findingsOf(assessmentId: string): Finding[] {
    return [...this.findings.values()].filter((finding) => finding.assessmentId === assessmentId);
  }
}
