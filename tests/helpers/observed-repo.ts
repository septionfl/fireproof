import type { Repository } from "../../src/app/repository";

export type RepositoryWrite = "putSpec" | "putArtifact" | "putEvidence" | "putAssessment" | "putFinding" | "appendCheckRun" | "reset";

export type ObservedRepo = {
  repo: Repository;
  // The name of every call that writes, in call order.
  writes: RepositoryWrite[];
};

// Passes every call on and notes the ones that write ("repo pembungkus yang
// menghitung semua put*"). beforeWrite runs ahead of each of them and may throw, which stands for
// a write that fails: the call is noted, and nothing reaches the repository.
export function observedRepo(inner: Repository, beforeWrite: (write: RepositoryWrite) => void = () => undefined): ObservedRepo {
  const writes: RepositoryWrite[] = [];
  const note = (write: RepositoryWrite): void => {
    writes.push(write);
    beforeWrite(write);
  };
  return {
    writes,
    repo: {
      getSpec: (hash) => inner.getSpec(hash),
      getArtifact: (hash) => inner.getArtifact(hash),
      listEvidence: (assessmentId, artifactName) => inner.listEvidence(assessmentId, artifactName),
      getAssessment: (id) => inner.getAssessment(id),
      listAssessments: () => inner.listAssessments(),
      getFinding: (id) => inner.getFinding(id),
      listFindings: (assessmentId) => inner.listFindings(assessmentId),
      listCheckRuns: (findingId) => inner.listCheckRuns(findingId),
      assertRoomForAssessment: (id) => inner.assertRoomForAssessment(id),
      assertRoomForEvidence: (assessmentId, artifactName, ids) => inner.assertRoomForEvidence(assessmentId, artifactName, ids),
      async putSpec(spec) {
        note("putSpec");
        return inner.putSpec(spec);
      },
      async putArtifact(artifact) {
        note("putArtifact");
        return inner.putArtifact(artifact);
      },
      async putEvidence(record) {
        note("putEvidence");
        return inner.putEvidence(record);
      },
      async putAssessment(assessment, expectedRevision) {
        note("putAssessment");
        return inner.putAssessment(assessment, expectedRevision);
      },
      async putFinding(finding, expectedRevision) {
        note("putFinding");
        return inner.putFinding(finding, expectedRevision);
      },
      async appendCheckRun(findingId, run) {
        note("appendCheckRun");
        return inner.appendCheckRun(findingId, run);
      },
      async reset() {
        note("reset");
        return inner.reset();
      },
    },
  };
}

// The first call of the named write fails, as a crash at that point would.
export function failingOnce(write: RepositoryWrite): (attempted: RepositoryWrite) => void {
  let failed = false;
  return (attempted) => {
    if (attempted === write && !failed) {
      failed = true;
      throw new Error("synthetic crash");
    }
  };
}
