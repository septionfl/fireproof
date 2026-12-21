import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import type { KvLike } from "../../src/adapters/kv-types";
import { VERDICT_LABELS } from "../../src/engine/explain";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import fixedArtifact from "../../src/sample/fixtures/case-t.fixed.json";
import { ciDeps } from "../helpers/ci-deps";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// A judge pastes texts of the documents into the app. The README and the walkthrough have the fixed
// artifact of case-t, which the screen of a finding points to ("paste case-t.fixed.json from the
// README"). The walkthrough has the bundle that answer 4 of docs/JUDGE_QA.md names. A text that the
// app refuses would stop a judge who has the documents alone.
function jsonTextsOf(path: string): string[] {
  const text = readFileSync(path, "utf8");
  // The block of a numbered step is indented, and so are its fences.
  return [...text.matchAll(/```json\r?\n([\s\S]*?)\r?\n *```/g)].map((block) => block[1]);
}

function parsed(text: string): unknown {
  return JSON.parse(text);
}

function textOfTheBundle(): string {
  const text = jsonTextsOf("docs/DEMO_WALKTHROUGH.md").find((candidate) => z.looseObject({ specPairs: z.array(z.unknown()) }).safeParse(parsed(candidate)).success);
  if (text === undefined) {
    throw new Error("the walkthrough has no bundle");
  }
  return text;
}

test.each(["README.md", "docs/DEMO_WALKTHROUGH.md"])("%s has the fixed artifact of case-t as the sample has it", (path) => {
  const artifacts = jsonTextsOf(path)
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

// Project 10000 of a judge who may do what the walkthrough asks for.
type ProjectOfAJudge = { deps: HandlerDeps; kv: KvLike; newGeneration: () => string };

function projectOfAJudge(): ProjectOfAJudge {
  const kv = fakeKv();
  const newGeneration = seqGen();
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-17T03:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
  return { deps, kv, newGeneration };
}

async function pageOfTheOneAssessment({ deps, kv, newGeneration }: ProjectOfAJudge): Promise<z.infer<typeof PageSchema>["data"]> {
  const repo = await openKvsRepository(kv, "10000", newGeneration);
  const assessmentId = (await repo.listAssessments()).at(0)?.id;
  return PageSchema.parse(await HANDLERS.getAssessment(deps, request({ assessmentId }))).data;
}

test("the bundle of the walkthrough is imported as it is pasted, its two artifacts have different verdicts, and the check of the one that is to revalidate is a conflict", async () => {
  const judge = projectOfAJudge();

  expect(await HANDLERS.importBundle(judge.deps, request({ bundleJson: textOfTheBundle() }))).toMatchObject({ ok: true, data: { created: true } });

  const { deps } = judge;
  const page = await pageOfTheOneAssessment(judge);
  expect(page.assessment.name).toBe("Synthetic tightening");
  // A specification of a bundle that is pasted is custom, whatever the bundle says of it.
  expect(page.specs.map((spec) => spec.label)).toEqual(["CUSTOM"]);
  expect(page.findings.map((finding) => [finding.artifactName, finding.elementId, finding.verdict])).toEqual([
    ["with-dosage", "MedicationRequest.dosageInstruction", "RETAINED"],
    ["without-dosage", "MedicationRequest.dosageInstruction", "REVALIDATE"],
  ]);

  const toRevalidate = page.findings.find((finding) => finding.artifactName === "without-dosage");
  expect(await HANDLERS.runCheck(deps, request({ findingId: toRevalidate?.id }))).toEqual({ ok: true, data: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" } });
});

// docs/SAMPLE.md says, artifact by artifact, what the sample holds and which verdict it gets. A row of
// that table begins with the name of an artifact, and its fourth cell is the verdict, in the words
// of the screen. The verdicts are the ones that the app gives after "Load sample", so the table
// cannot say what the engine does not.
const ARTIFACTS_OF_THE_SAMPLE = ["plan-a", "order-b", "plan-c", "order-d", "order-e", "integration-f", "case-t"];

function sampleRows(): (string | undefined)[][] {
  return readFileSync("docs/SAMPLE.md", "utf8")
    .split(/\r?\n/)
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .filter((cells) => cells.at(0) === "" && ARTIFACTS_OF_THE_SAMPLE.includes(cells.at(1) ?? ""))
    .map((cells) => [cells.at(1), cells.at(4)]);
}

test("the table of the sample has the seven artifacts, each with the verdict that the app gives it", async () => {
  const judge = projectOfAJudge();
  expect(await HANDLERS.loadSample(judge.deps, request({}))).toMatchObject({ ok: true, data: { created: true } });
  const labels = new Map(Object.entries(VERDICT_LABELS));

  const ofTheApp = (await pageOfTheOneAssessment(judge)).findings.map((finding) => [finding.artifactName, labels.get(finding.verdict)]);

  expect(ofTheApp.map(([artifactName]) => artifactName)).toEqual(ARTIFACTS_OF_THE_SAMPLE);
  expect(sampleRows()).toEqual(ofTheApp);
});
