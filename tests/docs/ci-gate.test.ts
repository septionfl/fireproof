import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

function textOf(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
}

// T1: the URL of the gate is a secret as the token is, because whoever has it can send tokens of
// the right form, and each such call costs a read of app storage. The id of an assessment is no
// secret. The example holds no token.
test("the example workflow takes the URL and the token from secrets, and the id of the assessment from variables", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate.yml");

  expect(workflow.match(/\$\{\{ *(?:secrets|vars)\.[A-Za-z_]+ *\}\}/g)).toEqual([
    "${{ secrets.CONTEXTGUARD_GATE_URL }}",
    "${{ vars.CONTEXTGUARD_ASSESSMENT_ID }}",
    "${{ secrets.CONTEXTGUARD_TOKEN }}",
  ]);
  expect(workflow).not.toContain("cg1_");
});

// T1 for artifact submissions: the workflow that sends an artifact keeps the same secrets, and the name of the
// artifact and the path of its file are no secrets. It sends one artifact (K8) with a POST, then
// asks the gate, and its exits are those of the workflow for GET.
test("the example workflow of stage B takes the URL and the token from secrets, posts one artifact, then asks the gate", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate-with-artifact.yml");
  const gate = textOf("examples/github-actions/contextguard-gate.yml");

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
  const askTheGate = (text: string): string => text.slice(text.indexOf("      - name: Ask ContextGuard"));
  expect(askTheGate(workflow)).toBe(askTheGate(gate));
});

// What a pipeline gets back. The README states each answer that is not a failing
// gate with its status and its body as the manifest has them, so that a pipeline can be written
// from the README alone.
test("the README states every answer of the gate with its status and its body as the manifest has them", () => {
  const answers = [...textOf("manifest.yml").matchAll(/statusCode: (\d+)\r?\n\s+contentType: application\/json\r?\n\s+body: '([^']*)'/g)].map((match) => ({
    statusCode: match[1],
    body: match[2],
  }));
  const readme = textOf("README.md");

  expect(answers).toHaveLength(18);
  const stated = answers.filter(({ body }) => !body.startsWith('{"gate":"fail"'));
  expect(stated).toHaveLength(11);
  for (const { statusCode, body } of stated) {
    expect(readme).toContain(`| ${statusCode} | \`${body}\` |`);
  }
});

// The reads of a GET hold right after an import, and grow with each check (tests/ci/reads-of-a-gate.test.ts).
test("the README gives the reads of a GET right after an import, and after a check of the demo", () => {
  const readme = textOf("README.md");

  expect(readme).toContain("One GET that evaluates an assessment right after its import reads 22 keys of app storage for the demo");
  expect(readme).toContain('the demo reads 24 keys after the fix of release-order, and 24 after "Run check" of it');
});
