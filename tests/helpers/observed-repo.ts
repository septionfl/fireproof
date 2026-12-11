import type { Repository } from "../../src/app/repository";

export type RepositoryWrite = "putSpec" | "putArtifact" | "putEvidence" | "putAssessment" | "putFinding" | "appendCheckRun" | "reset";

export type ObservedRepo = {
  repo: Repository;
  // The name of every call that writes, in call order.
  writes: RepositoryWrite[];
};

// Passes every call on. beforeWrite runs ahead of each call that writes, and the call waits for
// it: it stands for what another request does between two steps of this one, or, when it throws,
// for a write that fails, so that nothing reaches the repository.
export function repoWithWriteHook(inner: Repository, beforeWrite: (write: RepositoryWrite) => Promise<void>): Repository {
  return {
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
    assertGenerationIsActive: () => inner.assertGenerationIsActive(),
    async putSpec(spec) {
      await beforeWrite("putSpec");
      return inner.putSpec(spec);
    },
    async putArtifact(artifact) {
      await beforeWrite("putArtifact");
      return inner.putArtifact(artifact);
    },
    async putEvidence(record) {
      await beforeWrite("putEvidence");
      return inner.putEvidence(record);
    },
    async putAssessment(assessment, expectedRevision) {
      await beforeWrite("putAssessment");
      return inner.putAssessment(assessment, expectedRevision);
    },
    async putFinding(finding, expectedRevision) {
      await beforeWrite("putFinding");
      return inner.putFinding(finding, expectedRevision);
    },
    async appendCheckRun(findingId, run) {
      await beforeWrite("appendCheckRun");
      return inner.appendCheckRun(findingId, run);
    },
    async reset() {
      await beforeWrite("reset");
      return inner.reset();
    },
  };
}

// Notes the calls that write ("repo pembungkus yang menghitung semua put*").
// beforeWrite may throw, which stands for a write that fails: the call is noted, and nothing
// reaches the repository.
export function observedRepo(inner: Repository, beforeWrite: (write: RepositoryWrite) => void = () => undefined): ObservedRepo {
  const writes: RepositoryWrite[] = [];
  const repo = repoWithWriteHook(inner, (write) => {
    writes.push(write);
    beforeWrite(write);
    return Promise.resolve();
  });
  return { repo, writes };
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
