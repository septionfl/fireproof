import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "vitest";

import { VERDICT_LABELS } from "../../src/engine/explain";

const DOCUMENTS = ["README.md", ...readdirSync("docs").filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)];

// The target of every relative Markdown link, without its anchor. A link to a site is not followed.
function relativeLinksOf(path: string): string[] {
  const text = readFileSync(path, "utf8");
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^[a-z]+:/.test(target) && !target.startsWith("#"))
    .map((target) => target.split("#")[0] ?? "");
}

test.each(DOCUMENTS)("every relative link in %s leads to a file of the repository", (path) => {
  const broken = relativeLinksOf(path).filter((target) => !existsSync(join(dirname(path), target)));

  expect(broken).toEqual([]);
});

test("the README links every document that its list of documentation names", () => {
  const linked = relativeLinksOf("README.md");

  for (const name of ["DEMO_WALKTHROUGH", "SAMPLE", "BUNDLE_FORMAT", "CI_GATE", "MCP", "TEAMWORK_GRAPH", "ARCHITECTURE", "LIMITATIONS", "JUDGE_QA", "PROVENANCE", "CASE_T"]) {
    expect(linked).toContain(`docs/${name}.md`);
  }
});

// The README is what a visitor reads first: no token, no URL of a web trigger.
test("the README holds no token, no web trigger URL", () => {
  const readme = readFileSync("README.md", "utf8");

  expect(readme).not.toContain("cg1_");
  expect(readme).not.toMatch(/webtrigger|\/x1\//i);
  expect(readme).not.toMatch(/\bD-\d{2}\b|\bTask \d|\bstages? [AB]\b|\b(Refinement|Point) \d/);
});

test("the README stays under 2000 words", () => {
  expect(readFileSync("README.md", "utf8").split(/\s+/).filter((word) => word !== "").length).toBeLessThanOrEqual(2000);
});

// The texts of buttons, tabs and titles that the README and the walkthrough quote in backticks. Each
// is in the source of the screens, so a document never names a button that the app does not have.
const SCREEN_TEXTS: Record<string, string[]> = {
  "README.md": [
    "Load sample migration (US Core 3.1.1 → 6.1.0)",
    "Release gate: blocked",
    "Inspect",
    "Import your data",
    "Use example: Axid order",
    "Import and check",
    "Ask the Assurance Agent",
    "Run check",
    "Update artifact and revalidate",
    "Revalidate",
  ],
  "docs/DEMO_WALKTHROUGH.md": [
    "Settings",
    "Reset demo data",
    "Load sample migration (US Core 3.1.1 → 6.1.0)",
    "Release gate: blocked",
    "Show",
    "Inspect",
    "Run check",
    "Create work item",
    "Assessments",
    "Update artifact and revalidate",
    "Revalidate",
    "Import your data",
    "Assessment bundle (JSON)",
    "Import",
    "MedicationRequest resources",
    "Use example: Axid order",
    "Use example: Tylenol (self-prescribed)",
    "Import and check",
  ],
};

function sourceOfTheScreens(): string {
  return readdirSync("src/frontend", { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .map((name) => readFileSync(join("src/frontend", name), "utf8"))
    .join("\n");
}

test.each(Object.keys(SCREEN_TEXTS))("every button text that %s quotes is a text of the screens", (path) => {
  const document = readFileSync(path, "utf8");
  const source = sourceOfTheScreens();
  const texts = SCREEN_TEXTS[path] ?? [];

  expect(texts.filter((text) => !document.includes(`\`${text}\``))).toEqual([]);
  expect(texts.filter((text) => !source.includes(text))).toEqual([]);
});

// The verdicts that the README quotes in backticks are the labels of the app.
test("every verdict that the README quotes in backticks is a label of the app", () => {
  const readme = readFileSync("README.md", "utf8");
  const quoted = ["Selected check passed", "Confirmed conflict"];

  expect(quoted.filter((label) => !readme.includes(`\`${label}\``))).toEqual([]);
  expect(quoted.filter((label) => !Object.values(VERDICT_LABELS).includes(label))).toEqual([]);
});
