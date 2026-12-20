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

// What a pipeline gets back. The README states each answer that is not a failing
// gate with its status and its body as the manifest has them, so that a pipeline can be written
// from the README alone.
test("the README states every answer of the gate with its status and its body as the manifest has them", () => {
  const answers = [...textOf("manifest.yml").matchAll(/statusCode: (\d+)\r?\n\s+contentType: application\/json\r?\n\s+body: '([^']*)'/g)].map((match) => ({
    statusCode: match[1],
    body: match[2],
  }));
  const readme = textOf("README.md");

  expect(answers).toHaveLength(14);
  const stated = answers.filter(({ body }) => !body.startsWith('{"gate":"fail"'));
  expect(stated).toHaveLength(7);
  for (const { statusCode, body } of stated) {
    expect(readme).toContain(`| ${statusCode} | \`${body}\` |`);
  }
});
