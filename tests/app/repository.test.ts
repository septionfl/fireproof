import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { MemoryRepository } from "../../src/app/memory-repo";
import { LIMITS } from "../../src/app/repository";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { repositoryContract } from "./repository.contract";

// Produces. The limits specify what a bundle takes and the evidence of one artifact (10,
// where the plan has 200 and the previous cap was 25), and the limit allows the 200 check runs of one finding.
test("the limits are those of the plan, D-42 and D-04", () => {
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
