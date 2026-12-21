import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { answerGate } from "../../src/ci/gate";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import axidOrder from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import { ciDeps } from "../helpers/ci-deps";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

function textOf(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
}

// The URL of the gate is a secret as the token is, because whoever has it can send tokens of the
// right form, and each such call costs a read of app storage. The id of an assessment is no secret.
// The example holds no token.
test("the example workflow takes the URL and the token from secrets, and the id of the assessment from variables", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate.yml");

  expect(workflow.match(/\$\{\{ *(?:secrets|vars)\.[A-Za-z_]+ *\}\}/g)).toEqual([
    "${{ secrets.CONTEXTGUARD_GATE_URL }}",
    "${{ vars.CONTEXTGUARD_ASSESSMENT_ID }}",
    "${{ secrets.CONTEXTGUARD_TOKEN }}",
  ]);
  expect(workflow).not.toContain("cg1_");
});

// The artifact gate: the workflow that sends an artifact keeps the same secrets, and the name of
// the artifact and the path of its file are no secrets. It sends one artifact with a POST, and the
// answer to it is its result, with the exits of the read-only gate's workflow: a GET after it
// would answer for whatever another pipeline or a revalidation in the app stored in between.
test("the example workflow of the artifact gate takes the URL and the token from secrets, posts one artifact, and ends with the answer to it", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate-with-artifact.yml");
  const gate = textOf("examples/github-actions/contextguard-gate.yml");
  const lastLines = (text: string): string[] => text.trimEnd().split(/\r?\n/).slice(-2);

  expect([...new Set(workflow.match(/\$\{\{ *(?:secrets|vars)\.[A-Za-z_]+ *\}\}/g))]).toEqual([
    "${{ secrets.CONTEXTGUARD_GATE_URL }}",
    "${{ vars.CONTEXTGUARD_ASSESSMENT_ID }}",
    "${{ vars.CONTEXTGUARD_ARTIFACT_NAME }}",
    "${{ vars.CONTEXTGUARD_ARTIFACT_FILE }}",
    "${{ secrets.CONTEXTGUARD_TOKEN }}",
  ]);
  expect(workflow).not.toContain("cg1_");
  expect(workflow).toContain("artifacts: [{name: $name, resource: $artifact[0]}]");
  expect(workflow).toContain("-X POST");
  expect(workflow).not.toContain("Ask ContextGuard");
  expect(lastLines(workflow)).toEqual(lastLines(gate));
  expect(lastLines(gate)).toEqual([`          [ "$answer" = '{"gate":"pass"}' ] && exit 0`, "          exit 1"]);
});

// The run of a step that calls the gate, line by line.
function stepsThatCallTheGate(workflow: string): string[][] {
  return workflow
    .split("      - ")
    .filter((step) => step.includes("curl "))
    .map((step) => step.split(/\r?\n/).map((line) => line.trim()));
}

// --slurpfile reads every JSON value of the file into an array (jq manual). The body is built only
// from a file of exactly one value: a build that wrote two would have the first sent and the second
// never checked. jq -e exits with 4 when select gives no value, as for an empty file or one of
// several values, and the step ends with exit 2 before the POST, with a text that holds nothing of
// the file.
test("the workflow of the artifact gate builds the body only from an artifact file of exactly one JSON value, and ends with exit 2 before the POST otherwise", () => {
  const [lines = []] = stepsThatCallTheGate(textOf("examples/github-actions/contextguard-gate-with-artifact.yml"));
  const body = lines.findIndex((line) => line.endsWith("> body.json || { echo \"ContextGuard could not check the artifact.\"; exit 2; }"));
  const post = lines.findIndex((line) => line.includes("curl ") && line.includes("-X POST"));

  expect(lines[body]).toBe(
    `jq -en --arg id "$ASSESSMENT_ID" --arg name "$ARTIFACT_NAME" --slurpfile artifact "$ARTIFACT_FILE" 'select(($artifact | length) == 1) | {assessmentId: $id, artifacts: [{name: $name, resource: $artifact[0]}]}' > body.json || { echo "ContextGuard could not check the artifact."; exit 2; }`,
  );
  expect(post).toBeGreaterThan(body);
});

// A step checks the status before anything reads or prints the answer: a status that is not 200
// may come from Forge or a proxy before the handler, with a body that ContextGuard never wrote. It
// prints an answer of 200 only after jq has found it to be one of the answers of the gate, and
// otherwise a text of its own. curl -s, without -S: an error of curl can name the host of the URL,
// which is a secret.
test.each(["contextguard-gate.yml", "contextguard-gate-with-artifact.yml"])("each step of %s that calls the gate checks the status before it reads or prints the answer, and prints only an answer that it has checked", (name) => {
  const steps = stepsThatCallTheGate(textOf(`examples/github-actions/${name}`));

  expect(steps).toHaveLength(1);
  for (const lines of steps) {
    const call = lines.findIndex((line) => line.includes("curl "));
    const statusCheck = lines.findIndex((line) => line.startsWith('[ "$status" = "200" ] ||'));
    expect(lines[call]).toMatch(/curl -s -o answer\.json /);
    expect(statusCheck).toBe(call + 1);
    const usesOfTheAnswer = lines.flatMap((line, index) => (line.includes("answer.json") && index !== call ? [index] : []));
    expect(usesOfTheAnswer.length).toBeGreaterThan(0);
    expect(usesOfTheAnswer.every((index) => index > statusCheck)).toBe(true);
    expect(lines.filter((line) => /\bcat\b/.test(line))).toEqual([]);
    const prints = lines.filter((line) => /\becho\b/.test(line));
    expect(prints.filter((line) => !line.includes('echo "$answer"') && /echo "[^"]*\$(?!status\b)/.test(line))).toEqual([]);
    const shown = lines.findIndex((line) => line === 'echo "$answer"');
    expect(shown).toBeGreaterThan(statusCheck);
    expect(lines[shown - 1]).toMatch(/^\[ -n "\$answer" \] \|\| \{ echo "ContextGuard could not [a-z ]+\."; exit 2; \}$/);
    expect(lines.find((line) => line.startsWith("answer=$(jq -cs "))).toContain('select(. == {gate: "pass"} or ');
  }
});

// What a pipeline gets back. The CI gate guide states each answer that is not a failing gate with its
// status and its body as the manifest has them, so that a pipeline can be written from the guide
// alone.
test("the CI gate guide states every answer of the gate with its status and its body as the manifest has them", () => {
  const answers = [...textOf("manifest.yml").matchAll(/statusCode: (\d+)\r?\n\s+contentType: application\/json\r?\n\s+body: '([^']*)'/g)].map((match) => ({
    statusCode: match[1],
    body: match[2],
  }));
  const guide = textOf("docs/CI_GATE.md");

  expect(answers).toHaveLength(18);
  const stated = answers.filter(({ body }) => !body.startsWith('{"gate":"fail"'));
  expect(stated).toHaveLength(11);
  for (const { statusCode, body } of stated) {
    expect(guide).toContain(`| ${statusCode} | \`${body}\` |`);
  }
});

// What the table does not hold: an answer that does not come from the handler of the gate.
test("the CI gate guide says that the table holds the answers of the handler only, and what the workflows do with another answer", () => {
  const guide = textOf("docs/CI_GATE.md");

  expect(guide).toContain("The table holds the answers of the handler of the gate only.");
  expect(guide).toContain('the example workflows print only "ContextGuard could not evaluate the gate (HTTP <status>)."');
  expect(guide).not.toContain("Forge sends only the answers of this table");
});

// One pipeline sends one artifact to one assessment, and the answer to its POST is its result. A
// gate over the artifacts of one build would need the answers bound to the revisions that the build
// sent, which nothing does, so it is a limit and not a step to repeat.
test("the CI gate guide makes the answer to the POST the result of the build, and a gate over several artifacts of one build a limit", () => {
  const guide = textOf("docs/CI_GATE.md");
  const workflow = textOf("examples/github-actions/contextguard-gate-with-artifact.yml");

  expect(guide).not.toContain("To send several artifacts, send one POST for each, then ask the gate.");
  expect(workflow).not.toContain("For more artifacts, repeat");
  expect(guide).toContain("- One pipeline sends one artifact to one assessment. A gate over several artifacts of one build is not supported:");
  expect(guide).toContain("The workflow that sends an artifact ends with the answer to its POST, and does not ask the gate again:");
  expect(guide).toContain("The workflow that only asks the gate answers for the assessment as it is stored when it asks, whoever wrote it last");
});

// The answer holds for one moment as far as the gate checks it, a 409 is promised only for a change
// stored before those checks, and a GET can be answered with 409 too.
test("the CI gate guide states the one moment and the 409 as the gate checks them", () => {
  const guide = textOf("docs/CI_GATE.md");

  expect(guide).toContain(
    "after its reads, the gate reads again each key that it found empty of the assessment, of the evidence logs of its artifacts and of the evidence records that those logs list, and answers only when each is still empty and the project was not reset meanwhile. This holds up to those checks at the end of the call: a change that is stored after them is not in the answer, and the next call judges it.",
  );
  expect(guide).toContain("a GET during which the project was reset is answered with 409 at once");
  expect(guide).toContain("A call whose artifact was replaced before the checks at the end of the call is answered with 409; a replacement after them is judged by the next call.");
});

// The reads of a GET hold right after an import, and grow with each check (tests/ci/reads-of-a-gate.test.ts).
// A call can read a key more than once, so the guide counts get operations, as Forge counts them,
// and not keys.
test("the CI gate guide gives the get operations of a GET right after an import, and after a check of the demo", () => {
  const guide = textOf("docs/CI_GATE.md");

  expect(guide).not.toMatch(/reads \d+ keys/);
  expect(guide).toContain("One GET that evaluates an assessment right after its import makes 26 get operations on app storage for the demo, 70 in 74 requests of 10 KB for the sample, and 146 for the largest bundle that an import takes.");
  expect(guide).toContain('for the demo, a GET makes 28 get operations after the fix of release-order, and 28 after "Run check" of it');
});

// The get and set operations of a POST depend on what was stored before it, so each number names
// the state that it begins from, and the order of builds of the demo has numbers of its own
// (tests/ci/reads-of-a-post.test.ts).
test("the CI gate guide gives the get and set operations of a POST with the state that each begins from, and those of the two builds of the demo", () => {
  const guide = textOf("docs/CI_GATE.md");

  expect(guide).toContain("Right after the import of the demo, a POST of the fixed artifact of release-order makes 44 get and 10 set operations.");
  expect(guide).toContain("In the order of builds of the demo, from right after the import:");
});

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

const ListSchema = z.looseObject({ ok: z.literal(true), data: z.array(z.looseObject({ id: z.string() })) });
const TokenSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ token: z.string() }) });

// The guide says that an assessment of "Import your data" works with the gate as any other does,
// and that its artifacts are named by position. The coded Axid order passes US Core 6.1.0, and the
// same order without its requester does not.
test("an assessment of imported MedicationRequest resources passes the gate, and a POST of the order without its requester blocks it", async () => {
  const kv = fakeKv();
  const newGeneration = seqGen();
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-21T03:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
  expect(await HANDLERS.importResources(deps, request({ resourcesText: JSON.stringify(axidOrder), against: "TARGET" }))).toMatchObject({ ok: true });
  const assessmentId = ListSchema.parse(await HANDLERS.listAssessments(deps, request({}))).data.at(0)?.id ?? "";
  const { token } = TokenSchema.parse(await HANDLERS.createCiToken(deps, request({}))).data;
  const gateDeps = { kv, now: deps.now, log: () => undefined };
  const authorization = [`Bearer ${token}`];
  const withoutRequester = Object.fromEntries(Object.entries(axidOrder).filter(([key]) => key !== "requester"));

  const asked = await answerGate(gateDeps, { method: "GET", body: "", path: "/", headers: { authorization }, queryParameters: { assessmentId: [assessmentId] } });
  const posted = await answerGate(gateDeps, {
    method: "POST",
    body: JSON.stringify({ assessmentId, artifacts: [{ name: "medicationrequest-1", resource: withoutRequester }] }),
    path: "/",
    headers: { authorization, "content-type": ["application/json"] },
    queryParameters: {},
  });

  expect(textOf("docs/CI_GATE.md")).toContain("Its artifacts are named medicationrequest-1, medicationrequest-2 and so on");
  expect(asked.outputKey).toBe("gate-pass");
  expect(posted.outputKey).toBe("gate-fail-c");
});

// Settings shows the workflow that the guide names, and the three steps that the guide follows.
test("the CI gate guide follows the three steps of Settings, and names the example workflow that Settings shows", () => {
  const guide = textOf("docs/CI_GATE.md");

  expect(guide).toContain('Under "1. Create a token"');
  expect(guide).toContain('Under "2. Add two secrets"');
  expect(guide).toContain('Under "3. Add the workflow"');
  expect(guide).toContain("It's the same file as [examples/github-actions/contextguard-gate.yml](../examples/github-actions/contextguard-gate.yml)");
});
