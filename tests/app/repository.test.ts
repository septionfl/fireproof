import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { MemoryRepository } from "../../src/app/memory-repo";
import { LIMITS } from "../../src/app/repository";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { repositoryContract } from "./repository.contract";

// Produces. The read budget lowers the evidence of one artifact from 200 to 25, and the limit allows
// the 200 check runs of one finding.
test("the limits are those of the plan, D-11 and D-04", () => {
  expect(LIMITS).toEqual({
    maxAssessments: 10,
    maxArtifactsPerBundle: 20,
    maxMappingsPerBundle: 50,
    maxEvidencePerArtifact: 25,
    maxHistory: 200,
    maxRevisionsPerRecord: 300,
    maxCheckRunsPerFinding: 200,
    maxValueBytes: 230_000,
  });
});

repositoryContract("MemoryRepository", () => Promise.resolve(new MemoryRepository()));
repositoryContract("KvsRepository", () => openKvsRepository(fakeKv(), "10000", seqGen()));
