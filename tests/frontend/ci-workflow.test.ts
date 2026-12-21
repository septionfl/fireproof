import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { GATE_WORKFLOW } from "../../src/frontend/ci-workflow";

const EXAMPLE = readFileSync("examples/github-actions/contextguard-gate.yml", "utf8");
const FIRST_LINE = "name: ContextGuard gate\n";

// Settings shows the workflow, and the repository has it as a file. The two are one text, so a
// change to one that misses the other fails here.
test("the workflow that Settings shows is the example file from its name to its end", () => {
  const start = EXAMPLE.indexOf(`\n${FIRST_LINE}`) + 1;
  expect(start).toBeGreaterThan(0);
  expect(EXAMPLE.indexOf(`\n${FIRST_LINE}`, start)).toBe(-1);

  expect(GATE_WORKFLOW).toBe(EXAMPLE.slice(start));
  expect(GATE_WORKFLOW.startsWith(FIRST_LINE)).toBe(true);
  expect(GATE_WORKFLOW.endsWith("exit 1\n")).toBe(true);
});

// The URL and the token are secrets of the repository, so the workflow names them and holds neither.
test("the workflow holds no token and no URL", () => {
  expect(GATE_WORKFLOW).not.toContain("cg1_");
  expect(GATE_WORKFLOW).not.toContain("https://");
});
