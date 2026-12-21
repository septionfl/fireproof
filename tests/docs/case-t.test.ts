import { existsSync, readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { runTargetedCheck } from "../../src/engine/check";
import { relate } from "../../src/engine/relate";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import { CASE_T } from "../../src/sample/case-t";
import { elementConstraint } from "../helpers/sample-constraints";

const CASE_T_DOC = readFileSync("docs/CASE_T.md", "utf8");

// The table of docs/CASE_T.md says, for each fixture, whether the selected check passes against each
// version of the synthetic pair. "passes" is ENTAILS and "fails" is DISJOINT.
function outcomeOf(artifact: unknown, structureDefinition: unknown): string {
  const constraint = elementConstraint(structureDefinition, CASE_T.elementId);
  const relation = relate(runTargetedCheck(artifact, constraint), constraint);
  if (relation === "ENTAILS") {
    return "passes";
  }
  return relation === "DISJOINT" ? "fails" : relation;
}

test("the table of case-t in CASE_T.md is what the selected check gives against each version", () => {
  const rows = [
    ["case-t.missing.json", CASE_T.artifactMissing],
    ["case-t.fixed.json", CASE_T.artifactFixed],
  ] as const;

  for (const [file, artifact] of rows) {
    const row = `| ${file} | ${outcomeOf(artifact, CASE_T.source.structureDefinition)} | ${outcomeOf(artifact, CASE_T.target.structureDefinition)} |`;
    expect(CASE_T_DOC).toContain(row);
  }
});

test("CASE_T.md names the synthetic pair, its element and its one-liner as the sample has them", () => {
  const source = normalizeSnapshot(CASE_T.source.structureDefinition);
  const target = normalizeSnapshot(CASE_T.target.structureDefinition);

  expect(CASE_T_DOC).toContain(`\`${target.canonical}\``);
  expect([source.version, target.version]).toEqual(["1.0.0", "2.0.0"]);
  expect(CASE_T_DOC).toContain("versions 1.0.0 and 2.0.0");
  expect(CASE_T_DOC).toContain(`\`${CASE_T.elementId}\``);
  expect(CASE_T_DOC).toContain(`"${CASE_T.oneLiner}"`);
});

test("the command of CASE_T.md runs a script of the repository", () => {
  expect(CASE_T_DOC).toContain("npx tsx scripts/find-tightening.ts spec-src/3.1.1/package spec-src/6.1.0/package");
  expect(existsSync("scripts/find-tightening.ts")).toBe(true);
  expect(readFileSync(".gitignore", "utf8")).toMatch(/^spec-src\/$/m);
});
