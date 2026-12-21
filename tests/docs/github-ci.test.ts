import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

const WORKFLOW = readFileSync(".github/workflows/ci.yml", "utf8");

// The repository's own CI runs the checks that a change must pass, and nothing that needs a secret
// or reaches a site: no secret, no deploy, no Forge CLI, and a token that can only read.
test("the CI workflow reads no secret, runs no Forge command and deploys nothing", () => {
  expect(WORKFLOW).not.toContain("secrets.");
  expect(WORKFLOW).not.toMatch(/\bforge\b/i);
  expect(WORKFLOW).not.toMatch(/deploy/i);
  expect(WORKFLOW).toMatch(/^permissions:\r?\n {2}contents: read$/m);
});

test("the CI workflow runs on push and pull request, installs from the lock file, and runs the typecheck, the lint and the tests", () => {
  const runs = [...WORKFLOW.matchAll(/^ {6}- run: (.+)$/gm)].map((match) => match[1]);

  expect(WORKFLOW).toMatch(/^on:\r?\n {2}push:\r?\n {2}pull_request:$/m);
  expect(WORKFLOW).toContain("node-version: 24");
  expect(runs).toEqual(["npm ci", "npm run typecheck", "npm run lint", "npm test"]);
});
