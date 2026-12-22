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

// The guides that the README lists, which the repository publishes with it.
const GUIDES = ["DEMO_WALKTHROUGH", "SAMPLE", "BUNDLE_FORMAT", "CI_GATE", "MCP", "TEAMWORK_GRAPH", "ARCHITECTURE", "LIMITATIONS", "JUDGE_QA", "PROVENANCE", "CASE_T"].map((name) => `docs/${name}.md`);

test("the README links every document that its list of documentation names", () => {
  const linked = relativeLinksOf("README.md");

  for (const guide of GUIDES) {
    expect(linked).toContain(guide);
  }
});

// The README is what a visitor reads first: it holds no token and no URL of a web trigger.
test("the README holds no token and no web trigger URL", () => {
  const readme = readFileSync("README.md", "utf8");

  expect(readme).not.toContain("cg1_");
  expect(readme).not.toMatch(/webtrigger|\/x1\//i);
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
    "Assessments",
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

// Comments name texts that no screen draws: block comments, also those in JSX, and line comments.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/\s.*$/gm, "");
}

function sourceOfTheScreens(): string {
  return readdirSync("src/frontend", { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .map((name) => withoutComments(readFileSync(join("src/frontend", name), "utf8")))
    .join("\n");
}

function literally(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, (character) => `\\${character}`);
}

// A text that a screen draws is the whole text of a JSX element, or a whole string, such as the label
// of an example or the title of a message. A part of a longer text is neither.
function isDrawnBy(source: string, text: string): boolean {
  return new RegExp(`>\\s*${literally(text)}\\s*<`).test(source) || new RegExp(`(["'\`])${literally(text)}\\1`).test(source);
}

test.each(Object.keys(SCREEN_TEXTS))("every button text that %s quotes is a whole text that a screen draws", (path) => {
  const document = readFileSync(path, "utf8");
  const source = sourceOfTheScreens();
  const texts = SCREEN_TEXTS[path] ?? [];

  expect(texts.filter((text) => !document.includes(`\`${text}\``))).toEqual([]);
  expect(texts.filter((text) => !isDrawnBy(source, text))).toEqual([]);
});

test("a text that a comment names, or a part of a longer text, is not one that a screen draws", () => {
  const source = sourceOfTheScreens();

  expect(isDrawnBy(source, "Import your data")).toBe(true);
  expect(isDrawnBy(source, "Import your")).toBe(false);
  expect(isDrawnBy(withoutComments('// The button "Synthetic button".\n<Text>Other</Text>'), "Synthetic button")).toBe(false);
  expect(isDrawnBy(withoutComments("{/* <Button>Synthetic button</Button> */}\n<Text>Other</Text>"), "Synthetic button")).toBe(false);
});

// The verdicts that the README quotes in backticks are the labels of the app.
test("every verdict that the README quotes in backticks is a label of the app", () => {
  const readme = readFileSync("README.md", "utf8");
  const quoted = ["Selected check passed", "Confirmed conflict"];

  expect(quoted.filter((label) => !readme.includes(`\`${label}\``))).toEqual([]);
  expect(quoted.filter((label) => !Object.values(VERDICT_LABELS).includes(label))).toEqual([]);
});

// The lines of a document outside its code blocks, without the empty ones. A paragraph and a step of
// a list are each one line in these documents.
function linesOfText(path: string): string[] {
  const lines: string[] = [];
  let inCode = false;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
    } else if (!inCode && line.trim() !== "") {
      lines.push(line);
    }
  }
  return lines;
}

// A line that asks the reader to import or paste data. A quoted message of the app, such as "Paste
// one resource, …", asks nothing, so the paste is looked for outside quotes.
const CHOOSES_IMPORT = /\b[Cc]hoose [`"]Import your data[`"]/;
const PASTES = /\b[Pp]aste (it|the|your|FHIR|one|an)\b/;
const SYNTHETIC_ONLY = "Use synthetic or test data only.";

function asksForData(line: string): boolean {
  return CHOOSES_IMPORT.test(line) || PASTES.test(line.replace(/"[^"]*"/g, '""'));
}

test.each(["README.md", ...GUIDES])("every line of %s that asks for data says to use synthetic or test data only, itself or in the line after it", (path) => {
  const lines = linesOfText(path);

  expect(lines.filter((line, index) => asksForData(line) && !line.includes(SYNTHETIC_ONLY) && !(lines[index + 1] ?? "").includes(SYNTHETIC_ONLY))).toEqual([]);
});

test("the documents that ask for data are the README and the guides to the walkthrough, a bundle, the CI gate and the questions", () => {
  expect(["README.md", ...GUIDES].filter((path) => linesOfText(path).some(asksForData))).toEqual([
    "README.md",
    "docs/DEMO_WALKTHROUGH.md",
    "docs/BUNDLE_FORMAT.md",
    "docs/CI_GATE.md",
    "docs/JUDGE_QA.md",
  ]);
});

// The README opens with what ContextGuard decides. It says once, where it describes the release
// gate, what blocks a release and that retained evidence needs no new check. The guide to the CI
// gate says both in its first paragraph.
const OPENING = "ContextGuard is an Atlassian Forge app for Jira. When a FHIR specification changes, it decides, claim by claim, whether the evidence you recorded still proves the new rule, and shows which findings need action before a release. Its release gate passes only when no finding needs action or context, and a CI pipeline that asks the gate can block the release.";
const NEEDS_A_PIPELINE = "Blocking a release requires a CI pipeline that enforces the gate.";
const RETAINED_EVIDENCE = "Retained evidence, including approved external evidence, can satisfy a claim without a new check.";

test("the README opens with what ContextGuard decides, and says once what blocks a release and that retained evidence needs no new check", () => {
  const readme = readFileSync("README.md", "utf8");
  const lines = linesOfText("README.md");
  const gate = lines.find((line) => line.startsWith("- The release gate:")) ?? "";
  const ciGate = linesOfText("docs/CI_GATE.md").at(1) ?? "";

  expect(lines.at(1)).toBe(OPENING);
  expect([NEEDS_A_PIPELINE, RETAINED_EVIDENCE].map((sentence) => readme.split(sentence).length - 1)).toEqual([1, 1]);
  expect([gate, ciGate].map((line) => [line.includes(NEEDS_A_PIPELINE), line.includes(RETAINED_EVIDENCE)])).toEqual([
    [true, true],
    [true, true],
  ]);
});

// Forge has KVS transactions, and LIMITATIONS.md says that ContextGuard doesn't use them.
test("no source file calls a KVS transaction, as LIMITATIONS.md says", () => {
  const sources = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));

  expect(readFileSync("docs/LIMITATIONS.md", "utf8")).toContain("ContextGuard does not use KVS transactions.");
  expect(sources.filter((name) => /\.transact\(/.test(readFileSync(join("src", name), "utf8")))).toEqual([]);
});
