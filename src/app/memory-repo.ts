import type { SpecSnapshot } from "../engine/types";
import {
  LIMITS,
  assertBelowLimit,
  assertHistoryFits,
  assertSameContent,
  firstWriteOf,
  nextRevision,
  storedFormOf,
  type Repository,
} from "./repository";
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
} from "./types";

// The work of every method runs at once and without an await, so no two calls interleave. An
// error that the work throws has to reject the promise, as it does in the KVS repository, and a
// method that is not async would throw it at the caller instead.
function asPromise<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

function putUnderHash<T>(records: Map<string, T>, hash: string, put: T, name: string): void {
  const stored = records.get(hash);
  if (stored === undefined) {
    records.set(hash, put);
  } else {
    assertSameContent(name, stored, put);
  }
}

// The same count limits as the KVS repository, and no caller holds an object of the
// repository. What is kept is the JSON form of a record, which storedFormOf builds
// as a new object, and structuredClone copies it on the way out. A Map keeps the order in which
// its keys were first set, which is the order the lists are given in.
export class MemoryRepository implements Repository {
  private readonly specs = new Map<string, SpecSnapshot>();
  private readonly artifacts = new Map<string, ArtifactRevision>();
  private readonly evidence = new Map<string, EvidenceRecord>();
  private readonly assessments = new Map<string, Assessment>();
  private readonly findings = new Map<string, Finding>();
  private readonly checkRuns = new Map<string, CheckRun[]>();

  getSpec(hash: string): Promise<SpecSnapshot | undefined> {
    return asPromise(() => structuredClone(this.specs.get(hash)));
  }

  putSpec(spec: SpecSnapshot): Promise<void> {
    return asPromise(() => {
      const name = `spec ${spec.hash}`;
      putUnderHash(this.specs, spec.hash, storedFormOf(name, spec, SpecSnapshotSchema), name);
    });
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return asPromise(() => structuredClone(this.artifacts.get(hash)));
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return asPromise(() => {
      const name = `artifact ${artifact.hash}`;
      putUnderHash(this.artifacts, artifact.hash, storedFormOf(name, artifact, ArtifactRevisionSchema), name);
    });
  }

  putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    return asPromise(() => {
      const put = storedFormOf(`evidence ${record.id}`, record, EvidenceRecordSchema);
      const stored = this.evidence.get(put.id);
      if (stored !== undefined) {
        return structuredClone(firstWriteOf(stored, put));
      }
      assertBelowLimit(this.evidenceOf(put.assessmentId, put.artifactName).length, LIMITS.maxEvidencePerArtifact);
      this.evidence.set(put.id, put);
      return structuredClone(put);
    });
  }

  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]> {
    return asPromise(() => structuredClone(this.evidenceOf(assessmentId, artifactName)));
  }

  getAssessment(id: string): Promise<Assessment | undefined> {
    return asPromise(() => structuredClone(this.assessments.get(id)));
  }

  listAssessments(): Promise<Assessment[]> {
    return asPromise(() => structuredClone([...this.assessments.values()]));
  }

  putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment> {
    return asPromise(() => {
      const name = `assessment ${assessment.id}`;
      const revision = nextRevision(name, this.assessments.get(assessment.id), expectedRevision);
      const next = storedFormOf(name, { ...assessment, revision }, AssessmentSchema);
      if (expectedRevision === null) {
        assertBelowLimit(this.assessments.size, LIMITS.maxAssessments);
      }
      this.assessments.set(next.id, next);
      return structuredClone(next);
    });
  }

  getFinding(id: string): Promise<Finding | undefined> {
    return asPromise(() => structuredClone(this.findings.get(id)));
  }

  listFindings(assessmentId: string): Promise<Finding[]> {
    return asPromise(() => structuredClone(this.findingsOf(assessmentId)));
  }

  putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding> {
    return asPromise(() => {
      assertHistoryFits(finding);
      const name = `finding ${finding.id}`;
      const revision = nextRevision(name, this.findings.get(finding.id), expectedRevision);
      const next = storedFormOf(name, { ...finding, revision }, FindingSchema);
      if (expectedRevision === null) {
        assertBelowLimit(this.findingsOf(next.assessmentId).length, LIMITS.maxMappingsPerBundle);
      }
      this.findings.set(next.id, next);
      return structuredClone(next);
    });
  }

  appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    return asPromise(() => {
      const put = storedFormOf(`a check run of finding ${findingId}`, run, CheckRunSchema);
      const runs = this.checkRuns.get(findingId) ?? [];
      assertBelowLimit(runs.length, LIMITS.maxCheckRunsPerFinding);
      this.checkRuns.set(findingId, [...runs, put]);
    });
  }

  listCheckRuns(findingId: string): Promise<CheckRun[]> {
    return asPromise(() => structuredClone(this.checkRuns.get(findingId) ?? []));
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
