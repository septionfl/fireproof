import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { LIMITS } from "../../src/app/repository";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import { ciDeps } from "../helpers/ci-deps";
import { buildMaxBundle } from "../helpers/max-bundle";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// The bundle that is measured on the tenant is at the limits of an import: 8 artifacts, 16 mappings
// and 32 evidence seeds, 4 for each artifact.
test("the maximum bundle is at the limits of an import", () => {
  const bundle = buildMaxBundle();

  expect([LIMITS.maxArtifactsPerBundle, LIMITS.maxMappingsPerBundle, LIMITS.maxSeedsPerBundle]).toEqual([8, 16, 32]);
  expect(bundle.artifacts).toHaveLength(8);
  expect(new Set(bundle.artifacts.map((artifact) => artifact.name)).size).toBe(8);
  expect(bundle.mappings).toHaveLength(16);
  expect(bundle.evidence).toHaveLength(32);
  for (const artifact of bundle.artifacts) {
    expect(bundle.evidence.filter((seed) => seed.artifactName === artifact.name)).toHaveLength(4);
  }
});

// The import modal sends the bundle as text in the payload of importBundle, whose envelope takes 400
// KB. The text is ASCII, so that a copy of the file is the same in every encoding.
test("the text of the maximum bundle is ASCII and fits the envelope of an import", () => {
  const bundleJson = JSON.stringify(buildMaxBundle());

  expect(/^[\x20-\x7e]*$/.test(bundleJson)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify({ bundleJson }), "utf8")).toBeLessThanOrEqual(400_000);
});

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

// What the maximum bundle measures is the page of this assessment, so the import has to store all
// of it: a seed that equals another would be stored once, and an artifact that equals another too.
test("the maximum bundle is imported through the handler, with 16 findings and 4 evidence records for each of 8 artifacts", async () => {
  const kv = fakeKv();
  const newGeneration = seqGen();
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-12T03:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };

  const imported = await HANDLERS.importBundle(deps, request({ bundleJson: JSON.stringify(buildMaxBundle()) }));

  expect(imported).toMatchObject({ ok: true, data: { created: true } });
  const repo = await openKvsRepository(kv, "10000", newGeneration);
  const assessment = (await repo.listAssessments()).at(0);
  expect(assessment?.mappings).toHaveLength(16);
  expect(new Set(assessment?.mappings.map((mapping) => mapping.artifactHash)).size).toBe(8);
  expect(await repo.listFindings(assessment?.id ?? "")).toHaveLength(16);
  for (const artifact of buildMaxBundle().artifacts) {
    expect(await repo.listEvidence(assessment?.id ?? "", artifact.name)).toHaveLength(4);
  }
  expect(await HANDLERS.getAssessment(deps, request({ assessmentId: assessment?.id }))).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 0 } });
});
