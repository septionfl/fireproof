import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import fixedArtifact from "../../src/sample/fixtures/case-t.fixed.json";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// A judge pastes two texts of the README into the app. One is
// the fixed artifact of the walkthrough. The other is the bundle that answer 4 of
// docs/JUDGE_QA.md names ("paste the bundle from the README to see different verdicts", spec 8.4
// and AT07). A text that the app refuses would stop a judge who has the README alone (G06).
function jsonTextsOfTheReadme(): string[] {
  const readme = readFileSync("README.md", "utf8");
  // The block of a numbered step is indented, and so are its fences.
  return [...readme.matchAll(/```json\r?\n([\s\S]*?)\r?\n *```/g)].map((block) => block[1]);
}

function parsed(text: string): unknown {
  return JSON.parse(text);
}

function textOfTheBundle(): string {
  const text = jsonTextsOfTheReadme().find((candidate) => z.looseObject({ specPairs: z.array(z.unknown()) }).safeParse(parsed(candidate)).success);
  if (text === undefined) {
    throw new Error("the README has no bundle");
  }
  return text;
}

test("the README has the fixed artifact of case-t as the sample has it", () => {
  const artifacts = jsonTextsOfTheReadme()
    .map(parsed)
    .filter((block) => z.looseObject({ resourceType: z.literal("MedicationRequest") }).safeParse(block).success);

  expect(artifacts).toEqual([fixedArtifact]);
});

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

const PageSchema = z.looseObject({
  ok: z.literal(true),
  data: z.looseObject({
    assessment: z.looseObject({ name: z.string() }),
    specs: z.array(z.looseObject({ label: z.string() })),
    findings: z.array(z.looseObject({ id: z.string(), artifactName: z.string(), elementId: z.string(), verdict: z.string() })),
  }),
});

test("the bundle of the README is imported as it is pasted, its two artifacts have different verdicts, and the check of the one that is to revalidate is a conflict", async () => {
  const kv = fakeKv();
  const newGeneration = seqGen();
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-17T03:00:00.000Z",
    newKey: () => "000000000000",
  };

  expect(await HANDLERS.importBundle(deps, request({ bundleJson: textOfTheBundle() }))).toMatchObject({ ok: true, data: { created: true } });

  const repo = await openKvsRepository(kv, "10000", newGeneration);
  const assessmentId = (await repo.listAssessments()).at(0)?.id;
  const page = PageSchema.parse(await HANDLERS.getAssessment(deps, request({ assessmentId }))).data;
  expect(page.assessment.name).toBe("Synthetic tightening");
  // A specification of a bundle that is pasted is custom, whatever the bundle says of it (AUD-12).
  expect(page.specs.map((spec) => spec.label)).toEqual(["CUSTOM"]);
  expect(page.findings.map((finding) => [finding.artifactName, finding.elementId, finding.verdict])).toEqual([
    ["with-dosage", "MedicationRequest.dosageInstruction", "RETAINED"],
    ["without-dosage", "MedicationRequest.dosageInstruction", "REVALIDATE"],
  ]);

  const toRevalidate = page.findings.find((finding) => finding.artifactName === "without-dosage");
  expect(await HANDLERS.runCheck(deps, request({ findingId: toRevalidate?.id }))).toEqual({ ok: true, data: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" } });
});
