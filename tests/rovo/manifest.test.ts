import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { EXPLANATIONS, VERDICT_LABELS } from "../../src/engine/explain";
import { GROUP_LABELS } from "../../src/engine/group";
import { ASSURANCE_AGENT } from "../../src/frontend/labels";

// The manifest is read as text. The prompt of the agent is a literal block,
// so a label or an explanation that is in it is in the file character for character.
const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");
const lines = manifest.split("\n");

// The glossary is the three tables of the engine, copied word for
// word. A code and its text are on one line, so a text under the wrong code is found too.
test.each([
  { table: "verdict", entries: Object.entries(VERDICT_LABELS) },
  { table: "group", entries: Object.entries(GROUP_LABELS) },
  { table: "reason code", entries: Object.entries(EXPLANATIONS) },
])("the glossary of the prompt has every $table with its text", ({ entries }) => {
  expect(entries.filter(([code, text]) => !lines.some((line) => line.includes(code) && line.includes(text)))).toEqual([]);
});

test("the prompt has the sentences of the plan, and the name that was decided for the agent", () => {
  // Decided 14 Dec: the first sentence has the name of the agent, which Forge holds to 30 characters.
  expect(manifest).toContain("You are ContextGuard Assurance Agent. You explain ContextGuard results; you never decide them.");
  expect(manifest).not.toContain("Assurance Assistant");
  expect(manifest).toContain("Always call get-assessment-status before answering.");
  expect(manifest).toContain("The action returns codes only. Translate them with the glossary below and quote each label exactly.");
  expect(manifest).toContain("Every verdict covers one selected claim on one synthetic artifact revision; say so.");
  expect(manifest).toContain("Never say that an artifact or system is compliant with US Core, HL7, FHIR, or any regulation.");
  expect(manifest).toContain("If the action returns an error or no assessment, say so and suggest opening ContextGuard in the Jira project.");
  expect(manifest).toContain("You cannot create work items, change verdicts, or run checks; tell the user to do that in ContextGuard.");
  expect(manifest).toContain("A work item that is Done in Jira does not resolve a finding; only a passing check does.");
  expect(manifest).toContain('ADMIN_ATTESTED: "admin-attested external evidence, not independently verified"');
  expect(manifest).toContain('SIMULATED: "simulated evidence from the demo data"');
});

// The agent passes a project key that the user named, calls the action without one otherwise,
// and asks only when the action says that it knows no project. Decided 14 Dec: a key that stands
// beside another question is not asked for a second time.
test("the prompt says when the agent asks for the Jira project key, and that a key anywhere in a message is not asked for again", () => {
  expect(manifest).toContain("If the user names a Jira project key anywhere in a message, also next to another question, pass it as projectKey and do not ask for it again.");
  expect(manifest).toContain("If the action answers that no Jira project is known, ask the user for the Jira project key");
});

// Decided 14 Dec, after a try in Rovo Chat: the agent put codes in brackets behind the labels.
test("the prompt keeps the codes themselves out of an answer", () => {
  expect(manifest).toContain(
    "Never show the codes themselves in an answer (for example REVALIDATE, NEEDS_ACTION, EVIDENCE_INSUFFICIENT or SIMULATED), not even in brackets; show only the label or the text that the glossary gives for them.",
  );
});

// Decided 14 Dec, after a try in Rovo Chat: the agent gave "from version 3.1.1 to 6.1.0" to the
// finding of the synthetic specification too.
test("the prompt gives versions to a finding of the published specification only", () => {
  expect(manifest).toContain(
    'Give version numbers only for a finding whose specLabel is PUBLISHED; for a finding whose specLabel is SYNTHETIC, say "the synthetic specification" and give no version.',
  );
});

// Decided 14 Dec: a custom specification is named with the note that the page of the app gives
// it (AUD-12), and it has no version in the answer of the action either.
test("the prompt names a custom specification with the note that its source is not verified, and gives it no version", () => {
  expect(manifest).toContain('For a finding whose specLabel is CUSTOM, say "a custom specification (source not verified)" and give no version.');
});

// Decided 14 Dec, after a try in Rovo Chat: for a project that was not found the agent did not
// suggest opening ContextGuard. The one answer that is followed by a question, not by the
// suggestion, is the one asking for a project key.
test("the prompt ends every error with the suggestion to open ContextGuard, except the one that asks for a project", () => {
  expect(manifest).toContain("If the action returns an error or no assessment, say so and suggest opening ContextGuard in the Jira project.");
  expect(manifest).toContain(
    "Except when no Jira project is known, do this for every error, also for a project that is not found or not accessible: end the answer by suggesting that the user open ContextGuard in the Jira project.",
  );
});

// The prompt holds the answer of the agent to what the action gives, in the sentences
// that the UI quotes, word for word.
test("the prompt holds an answer to the latest result of the action and the glossary", () => {
  expect(lines).toContain(
    "        Answer only from the latest action result and the glossary below. If the requested information is absent, say that ContextGuard does not provide it. Do not fill gaps using general knowledge, earlier project results, or assumptions.",
  );
});

// A work item can be Done and not be counted, for one that was made for an earlier
// revision of its artifact. The finding says which it is.
test("the prompt calls a work item Done in Jira but not verified only for a finding that the action marks", () => {
  expect(manifest).toContain('Call a work item "Done in Jira but not verified" only when doneInJiraNotVerified is true for its finding.');
});

// The one action of the agent reads, and the ping of the spike is gone.
test("the agent has the one action get-assessment-status, which reads, and the function that the manifest names for it is exported", () => {
  expect(lines.filter((line) => line.includes("actionVerb:"))).toEqual(["      actionVerb: GET"]);
  expect(manifest).toContain("    - key: get-assessment-status\n");
  expect(manifest).toContain("      actions:\n        - get-assessment-status\n");
  expect(manifest).toContain("        projectKey:\n");
  expect(manifest).not.toContain("ping");
  expect(manifest).toContain("      function: rovo-status\n");
  expect(manifest).toContain("    - key: rovo-status\n      handler: rovo/index.rovoGetAssessmentStatus\n");
  expect(readFileSync(new URL("../../src/rovo/index.ts", import.meta.url), "utf8")).toContain("export function rovoGetAssessmentStatus(");
});

// Forge takes at most 23 characters for the key of a function (manifest reference, "Function").
// The rule is in the validator behind `forge lint`, not in the schema of the manifest, and lint
// refused the first key of this function for it (14 Dec); so it is held here too.
test("every function key of the manifest has at most 23 characters", () => {
  const start = lines.indexOf("  function:");
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  const entries = lines.slice(start + 1, end);
  const keys = entries.flatMap((line) => /^ {4}- key: (\S+)$/.exec(line)?.slice(1) ?? []);

  expect(keys.filter((key) => key.length > 23)).toEqual([]);
  // Every function has a handler, so no entry was passed over.
  expect(keys).toHaveLength(entries.filter((line) => line.startsWith("      handler: ")).length);
  expect(keys).toContain("resolver");
});

// The third starter, for the project that is open.
const STARTERS = [
  "Which claims need action after the specification upgrade, and why?",
  "Which work items are Done in Jira but not yet verified?",
  "Summarize this project's ContextGuard assessment.",
];

// Decided 14 Dec: the starters name no project, because a judge has another one than MHI.
// Forge takes at most 30 characters for the name of an agent and 85 for a starter.
test("the conversation starters name no project, and the name and the starters are within the lengths that Forge takes", () => {
  expect(lines.filter((line) => /^ {8}- "/.test(line))).toEqual(STARTERS.map((starter) => `        - "${starter}"`));
  expect(STARTERS.every((starter) => starter.length <= 85)).toBe(true);
  expect(manifest).not.toContain("MHI");
  expect(manifest).toContain("      name: ContextGuard Assurance Agent\n");
  expect("ContextGuard Assurance Agent".length).toBeLessThanOrEqual(30);
});

// Three starters, and each is a text. Every entry of the list is in quotes, so that YAML
// reads none of them as anything else, and a text in those quotes is read here as JSON reads it.
test("the agent has three conversation starters, and each is a text", () => {
  const entries = lines.slice(lines.indexOf("      conversationStarters:") + 1, lines.indexOf("      actions:"));

  expect(entries.map((entry): unknown => JSON.parse(entry.replace(/^ {8}- /, "")))).toStrictEqual(STARTERS);
  expect(STARTERS).toHaveLength(3);
});

// Rovo.open takes an agent of the same app, by the key and the name of its module. The
// page of the assessment has them from src/frontend/labels.ts.
test("the agent that the page of an assessment opens is the one of the manifest", () => {
  expect(lines).toContain(`    - key: ${ASSURANCE_AGENT.agentKey}`);
  expect(lines).toContain(`      name: ${ASSURANCE_AGENT.agentName}`);
});
