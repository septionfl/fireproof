import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import type { Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import type { CheckRun } from "../../src/app/types";
import { answerGate } from "../../src/ci/gate";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import { ciDeps } from "../helpers/ci-deps";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// The demo of the CI gate is a synthetic bundle that a project admin imports with "Import
// assessment bundle", and the fixed artifact that "Update artifact and revalidate" takes. The
// artifact gate sends the same artifact with a POST.
const BUNDLE = readFileSync(new URL("../../examples/pipeline-demo/bundle.json", import.meta.url), "utf8");
const FIXED_ARTIFACT = readFileSync(new URL("../../examples/pipeline-demo/release-order.fixed.json", import.meta.url), "utf8");
// The artifact of release-order before the fix, as a file that a repository of a pipeline can hold.
const ARTIFACT_BEFORE_THE_FIX = readFileSync(new URL("../../examples/pipeline-demo/release-order.json", import.meta.url), "utf8");
// The artifact of release-order as the bundle has it, which the pipeline of the demo sends again.
const STORED_RELEASE_ORDER = z
  .looseObject({ artifacts: z.array(z.looseObject({ name: z.string(), revisions: z.array(z.unknown()) })) })
  .parse(JSON.parse(BUNDLE))
  .artifacts.find((artifact) => artifact.name === "release-order")
  ?.revisions.at(-1);

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];

const PageSchema = z.looseObject({
  ok: z.literal(true),
  data: z.looseObject({
    assessment: z.looseObject({ id: z.string(), name: z.string() }),
    summary: z.record(z.string(), z.number()),
    findings: z.array(z.looseObject({ id: z.string(), artifactName: z.string(), verdict: z.string() })),
  }),
});
const ListSchema = z.looseObject({ ok: z.literal(true), data: z.array(z.looseObject({ id: z.string() })) });
const TokenSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ token: z.string() }) });
const ArtifactShownSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ artifact: z.looseObject({ hash: z.string(), resource: z.unknown() }) }) });

type Demo = {
  deps: HandlerDeps;
  token: string;
  assessmentId: string;
  releaseOrder: string;
  gate: () => Promise<string>;
  // The artifact gate: what the pipeline sends, and what is stored of the checks of a finding.
  post: (artifactName: string, resource: unknown) => Promise<string>;
  checkRunsOf: (findingId: string) => Promise<CheckRun[]>;
  // The hash of the artifact of release-order that the screen of its finding shows.
  shownHash: () => Promise<string>;
};

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

// What a project admin does before the first run of the pipeline: the import in the UI, and a
// token from Settings. The pipeline then asks the gate for the assessment.
async function importedDemo(): Promise<Demo> {
  const kv = fakeKv();
  const newGeneration = seqGen();
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
    jira: fakeJira({ permissions: ADMIN }).client,
    now: () => "2026-12-20T12:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
  expect(await HANDLERS.importBundle(deps, request({ bundleJson: BUNDLE }))).toMatchObject({ ok: true, data: { created: true } });
  const assessmentIds = ListSchema.parse(await HANDLERS.listAssessments(deps, request({}))).data.map(({ id }) => id);
  expect(assessmentIds).toHaveLength(1);
  const page = PageSchema.parse(await HANDLERS.getAssessment(deps, request({ assessmentId: assessmentIds.at(0) }))).data;
  const releaseOrder = page.findings.find((finding) => finding.artifactName === "release-order")?.id;
  if (releaseOrder === undefined) {
    throw new Error("the demo has no finding of release-order");
  }
  const { token } = TokenSchema.parse(await HANDLERS.createCiToken(deps, request({}))).data;
  const gate = async (): Promise<string> =>
    (
      await answerGate(
        { kv, now: deps.now, log: () => undefined },
        { method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${token}`] }, queryParameters: { assessmentId: [page.assessment.id] } },
      )
    ).outputKey;
  const post = async (artifactName: string, resource: unknown): Promise<string> =>
    (
      await answerGate(
        { kv, now: deps.now, log: () => undefined },
        {
          method: "POST",
          body: JSON.stringify({ assessmentId: page.assessment.id, artifacts: [{ name: artifactName, resource }] }),
          path: "/",
          headers: { authorization: [`Bearer ${token}`], "content-type": ["application/json"] },
          queryParameters: {},
        },
      )
    ).outputKey;
  const checkRunsOf = async (findingId: string): Promise<CheckRun[]> => (await deps.repoFor("10000")).listCheckRuns(findingId);
  const shownHash = async (): Promise<string> => ArtifactShownSchema.parse(await HANDLERS.getFinding(deps, request({ findingId: releaseOrder }))).data.artifact.hash;
  return { deps, token, assessmentId: page.assessment.id, releaseOrder, gate, post, checkRunsOf, shownHash };
}

test("after the import the demo has one finding to revalidate, none that needs context, and the gate fails on it alone", async () => {
  const demo = await importedDemo();
  const page = PageSchema.parse(await HANDLERS.getAssessment(demo.deps, request({ assessmentId: demo.assessmentId }))).data;

  expect(page.assessment.name).toBe("Pipeline demo");
  expect(page.findings.map((finding) => [finding.artifactName, finding.verdict])).toEqual([
    ["stable-order", "RETAINED"],
    ["release-order", "REVALIDATE"],
  ]);
  expect(page.summary).toEqual({ STILL_VALID: 1, NEEDS_ACTION: 1, NEEDS_CONTEXT: 0, EXCLUDED: 0 });
  expect(await demo.gate()).toBe("gate-fail-r");
});

test("the fixed artifact, through Update artifact and revalidate, passes its check and the gate", async () => {
  const demo = await importedDemo();

  expect(await HANDLERS.runCheck(demo.deps, request({ findingId: demo.releaseOrder, revisionJson: FIXED_ARTIFACT, expectedArtifactHash: await demo.shownHash() }))).toEqual({
    ok: true,
    data: { verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  });
  expect(await demo.gate()).toBe("gate-pass");
});

// The other way of the video: Run check on the artifact as it is confirms the conflict, and the
// fixed artifact then passes.
test("Run check on the stored artifact confirms the conflict, and the fixed artifact then passes the gate", async () => {
  const demo = await importedDemo();

  expect(await HANDLERS.runCheck(demo.deps, request({ findingId: demo.releaseOrder }))).toMatchObject({ ok: true, data: { verdict: "CONFLICT" } });
  expect(await demo.gate()).toBe("gate-fail-c");
  expect(await HANDLERS.runCheck(demo.deps, request({ findingId: demo.releaseOrder, revisionJson: FIXED_ARTIFACT, expectedArtifactHash: await demo.shownHash() }))).toMatchObject({
    ok: true,
    data: { verdict: "VERIFIED" },
  });
  expect(await demo.gate()).toBe("gate-pass");
});

// The artifact gate: the pipeline sends the fixed artifact with a POST in place of the
// revalidation on the page, and the answer is the gate after its check.
test("the fixed artifact, sent by the pipeline, passes its check as the CI pipeline and the gate", async () => {
  const demo = await importedDemo();

  expect(await demo.post("release-order", JSON.parse(FIXED_ARTIFACT))).toBe("gate-pass");
  expect(await demo.gate()).toBe("gate-pass");
  expect((await demo.checkRunsOf(demo.releaseOrder)).map((run) => [run.actor, run.result])).toEqual([["ci", "ENTAILS"]]);
});

// An artifact that did not change is not checked again for a finding whose check it already failed,
// so a pipeline that runs on every push adds no run to a confirmed conflict.
test("the stored artifact of a confirmed conflict, sent again by the pipeline, adds no check", async () => {
  const demo = await importedDemo();
  expect(await HANDLERS.runCheck(demo.deps, request({ findingId: demo.releaseOrder }))).toMatchObject({ ok: true, data: { verdict: "CONFLICT" } });
  const runsBefore = await demo.checkRunsOf(demo.releaseOrder);

  expect(await demo.post("release-order", STORED_RELEASE_ORDER)).toBe("gate-fail-c");
  expect(await demo.checkRunsOf(demo.releaseOrder)).toEqual(runsBefore);
  expect(runsBefore).toHaveLength(1);
});

test("the file of the artifact before the fix holds the artifact of release-order in the bundle", () => {
  expect(JSON.parse(ARTIFACT_BEFORE_THE_FIX)).toEqual(STORED_RELEASE_ORDER);
});

// A repository whose pipeline sends the artifact before the fix, and then, after a push, the fix.
// The first run checks the finding to revalidate and confirms the conflict; the second checks the
// new revision, which passes.
test("a pipeline that sends the artifact before the fix and then the fix fails on a confirmed conflict, then passes", async () => {
  const demo = await importedDemo();

  expect(await demo.post("release-order", JSON.parse(ARTIFACT_BEFORE_THE_FIX))).toBe("gate-fail-c");
  expect(await demo.gate()).toBe("gate-fail-c");
  expect(await demo.post("release-order", JSON.parse(FIXED_ARTIFACT))).toBe("gate-pass");
  expect(await demo.gate()).toBe("gate-pass");
  expect((await demo.checkRunsOf(demo.releaseOrder)).map((run) => [run.actor, run.result])).toEqual([
    ["ci", "DISJOINT"],
    ["ci", "ENTAILS"],
  ]);
});

const WORKFLOW_WITH_THE_ARTIFACT = readFileSync(new URL("../../examples/github-actions/contextguard-gate-with-artifact.yml", import.meta.url), "utf8");
const MANIFEST = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");

// The body that the manifest gives to an answer of the gate.
function bodyOf(outputKey: string): string {
  const body = new RegExp(`- key: ${outputKey}\\r?\\n\\s+statusCode: 200\\r?\\n\\s+contentType: application/json\\r?\\n\\s+body: '([^']*)'`).exec(MANIFEST)?.[1];
  if (body === undefined) {
    throw new Error(`the manifest has no answer ${outputKey} of 200`);
  }
  return body;
}

// What a run of the example workflow ends with, when each of its calls of the gate gets the body
// given for it. The steps run in order; a step ends the run with the first exit that it reaches,
// and one whose lines end goes on to the next. Only the lines after the answer is printed are read:
// those before it check the status and the answer, which a body of the manifest passes.
function exitOfTheWorkflow(bodyFor: (method: "GET" | "POST") => string): number {
  for (const step of WORKFLOW_WITH_THE_ARTIFACT.split("      - ").filter((text) => text.includes("curl "))) {
    const body = bodyFor(step.includes("-X POST") ? "POST" : "GET");
    const lines = step
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    for (const line of lines.slice(lines.indexOf('echo "$answer"') + 1)) {
      const exitWhenEqual = /^\[ "\$answer" = '(.*)' \] && exit (\d)$/.exec(line);
      const exit = /^exit (\d)$/.exec(line);
      if (exitWhenEqual !== null) {
        if (body === exitWhenEqual[1]) {
          return Number(exitWhenEqual[2]);
        }
      } else if (exit !== null) {
        return Number(exit[1]);
      } else {
        throw new Error(`a line that this test does not read: ${line}`);
      }
    }
  }
  return 0;
}

// Two pipelines on one assessment, as two pushes close together on one branch make them: A sends
// the artifact before the fix, and B sends the fix before A ends. The answer to the POST of A is
// the result of A, whatever B, or a revalidation in the app, stores after it.
test("of two pipelines on one assessment, the one whose artifact fails ends with exit 1 after the other has passed", async () => {
  const demo = await importedDemo();

  const answerOfA = await demo.post("release-order", JSON.parse(ARTIFACT_BEFORE_THE_FIX));
  const answerOfB = await demo.post("release-order", JSON.parse(FIXED_ARTIFACT));
  const answerNow = await demo.gate();

  expect([answerOfA, answerOfB, answerNow]).toEqual(["gate-fail-c", "gate-pass", "gate-pass"]);
  expect(exitOfTheWorkflow((method) => bodyOf(method === "POST" ? answerOfA : answerNow))).toBe(1);
  expect(exitOfTheWorkflow((method) => bodyOf(method === "POST" ? answerOfB : answerNow))).toBe(0);
});

// A revalidation replaces the artifact that its modal opened on, and no other. The finding is
// opened, a pipeline then sends another revision, and Revalidate is pressed without a change: what
// is sent is the artifact that the screen showed, with its hash. The resolver refuses it before a
// write, and the gate keeps the revision of the pipeline.
test.each<{ name: string; atOpening?: string; fromThePipeline: string; gate: string }>([
  { name: "the fix, and the pipeline sends the artifact before it", atOpening: FIXED_ARTIFACT, fromThePipeline: ARTIFACT_BEFORE_THE_FIX, gate: "gate-fail-c" },
  { name: "the artifact before the fix, and the pipeline sends the fix", fromThePipeline: FIXED_ARTIFACT, gate: "gate-pass" },
])("a revalidation without a change from a screen that shows $name is refused, and the gate keeps the revision of the pipeline", async ({ atOpening, fromThePipeline, gate }) => {
  const demo = await importedDemo();
  if (atOpening !== undefined) {
    expect(await demo.post("release-order", JSON.parse(atOpening))).toBe("gate-pass");
  }
  const shown = ArtifactShownSchema.parse(await HANDLERS.getFinding(demo.deps, request({ findingId: demo.releaseOrder }))).data.artifact;
  expect(await demo.post("release-order", JSON.parse(fromThePipeline))).toBe(gate);
  const runsBefore = await demo.checkRunsOf(demo.releaseOrder);

  expect(
    await HANDLERS.runCheck(demo.deps, request({ findingId: demo.releaseOrder, revisionJson: JSON.stringify(shown.resource, null, 2), expectedArtifactHash: shown.hash })),
  ).toEqual({ ok: false, error: { code: "CONFLICT", message: "Another change was saved at the same time. Refresh and try again." } });
  expect(await demo.gate()).toBe(gate);
  expect(await demo.checkRunsOf(demo.releaseOrder)).toEqual(runsBefore);
});

// Butir 8: what the demo holds is synthetic.
test("every text of the demo that names a person or a drug says that it is synthetic", () => {
  for (const text of [BUNDLE, FIXED_ARTIFACT]) {
    const named = [...text.matchAll(/"(?:reference|text)": "([^"]*)"/g)].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((value) => !/synthetic/i.test(value))).toEqual([]);
  }
});
