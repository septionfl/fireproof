import type { SpecSnapshot } from "../engine/types";
import {
  LIMITS,
  assertBelowLimit,
  assertHistoryFits,
  assertSameContent,
  firstWriteOf,
  nextRevision,
  type Repository,
} from "./repository";
import type { ArtifactRevision, Assessment, CheckRun, EvidenceRecord, Finding } from "./types";

// The work of every method runs at once and without an await, so no two calls interleave. An
// error that the work throws has to reject the promise, as it does in the KVS repository, and a
// method that is not async would throw it at the caller instead.
function asPromise<T>(work: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(work());
  });
}

function putUnderHash<T>(records: Map<string, T>, hash: string, record: T, name: string): void {
  const stored = records.get(hash);
  if (stored === undefined) {
    records.set(hash, structuredClone(record));
  } else {
    assertSameContent(name, stored, record);
  }
}

// The same count limits as the KVS repository, and structuredClone on the way in and
// on the way out, so that no caller holds an object of the repository. A Map keeps the order in
// which its keys were first set, which is the order the lists are given in.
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
      putUnderHash(this.specs, spec.hash, spec, `spec ${spec.hash}`);
    });
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return asPromise(() => structuredClone(this.artifacts.get(hash)));
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return asPromise(() => {
      putUnderHash(this.artifacts, artifact.hash, artifact, `artifact ${artifact.hash}`);
    });
  }

  putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    return asPromise(() => {
      const stored = this.evidence.get(record.id);
      if (stored !== undefined) {
        return structuredClone(firstWriteOf(stored, record));
      }
      assertBelowLimit(this.evidenceOf(record.assessmentId, record.artifactName).length, LIMITS.maxEvidencePerArtifact);
      this.evidence.set(record.id, structuredClone(record));
      return structuredClone(record);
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
      const revision = nextRevision(`assessment ${assessment.id}`, this.assessments.get(assessment.id), expectedRevision);
      if (expectedRevision === null) {
        assertBelowLimit(this.assessments.size, LIMITS.maxAssessments);
      }
      const stored = { ...structuredClone(assessment), revision };
      this.assessments.set(assessment.id, stored);
      return structuredClone(stored);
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
      const revision = nextRevision(`finding ${finding.id}`, this.findings.get(finding.id), expectedRevision);
      if (expectedRevision === null) {
        assertBelowLimit(this.findingsOf(finding.assessmentId).length, LIMITS.maxMappingsPerBundle);
      }
      const stored = { ...structuredClone(finding), revision };
      this.findings.set(finding.id, stored);
      return structuredClone(stored);
    });
  }

  appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    return asPromise(() => {
      const runs = this.checkRuns.get(findingId) ?? [];
      assertBelowLimit(runs.length, LIMITS.maxCheckRunsPerFinding);
      this.checkRuns.set(findingId, [...runs, structuredClone(run)]);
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
