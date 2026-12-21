import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { MemoryRepository } from "../helpers/memory-repo";
import { LIMITS } from "../../src/app/repository";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { repositoryContract } from "./repository.contract";

// What a bundle takes, the evidence of one artifact (10), and the 200 check runs of one finding.
test("the limits have their documented values", () => {
  expect(LIMITS).toEqual({
    maxAssessments: 10,
    maxArtifactsPerBundle: 8,
    maxMappingsPerBundle: 16,
    maxSeedsPerBundle: 32,
    maxEvidencePerArtifact: 10,
    maxHistory: 200,
    maxRevisionsPerRecord: 300,
    maxCheckRunsPerFinding: 200,
    maxValueBytes: 230_000,
  });
});

repositoryContract("MemoryRepository", () => Promise.resolve(new MemoryRepository()));
repositoryContract("KvsRepository", () => openKvsRepository(fakeKv(), "10000", seqGen()));
