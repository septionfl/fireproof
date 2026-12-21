import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { CI_GATE_OUTPUTS } from "../../src/ci/gate";
import * as entry from "../../src/ci/index";

// The manifest is read as text, as tests/connector/manifest.test.ts reads it.
const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");
const lines = manifest.split("\n");

// The outputs of the read-only gate and the artifact gate as they were decided: the texts of the
// app that the resolvers answer with (src/resolvers/handlers.ts and src/app/repository.ts), the
// verdict labels of VERDICT_LABELS, the approved copy of the section of the CI gate, and the body
// of method-not-allowed of the artifact gate.
const OUTPUTS: { key: string; statusCode: number; body: string }[] = [
  { key: "gate-pass", statusCode: 200, body: '{"gate":"pass"}' },
  { key: "gate-fail-c", statusCode: 200, body: '{"gate":"fail","blocking":["Confirmed conflict"]}' },
  { key: "gate-fail-r", statusCode: 200, body: '{"gate":"fail","blocking":["Revalidation required"]}' },
  { key: "gate-fail-u", statusCode: 200, body: '{"gate":"fail","blocking":["Insufficient context"]}' },
  { key: "gate-fail-cr", statusCode: 200, body: '{"gate":"fail","blocking":["Confirmed conflict","Revalidation required"]}' },
  { key: "gate-fail-cu", statusCode: 200, body: '{"gate":"fail","blocking":["Confirmed conflict","Insufficient context"]}' },
  { key: "gate-fail-ru", statusCode: 200, body: '{"gate":"fail","blocking":["Revalidation required","Insufficient context"]}' },
  { key: "gate-fail-cru", statusCode: 200, body: '{"gate":"fail","blocking":["Confirmed conflict","Revalidation required","Insufficient context"]}' },
  { key: "input-invalid", statusCode: 400, body: '{"error":"The input failed validation."}' },
  { key: "rules-changed", statusCode: 400, body: '{"error":"Re-import this assessment to use the current rules."}' },
  { key: "unauthorized", statusCode: 401, body: '{"error":"The token is missing or not valid."}' },
  { key: "not-found", statusCode: 404, body: '{"error":"This item could not be found."}' },
  { key: "method-not-allowed", statusCode: 405, body: '{"error":"Use GET for the gate or POST for an artifact."}' },
  { key: "saved-at-the-same-time", statusCode: 409, body: '{"error":"Another change was saved at the same time. Refresh and try again."}' },
  { key: "too-large", statusCode: 413, body: '{"error":"Too large. The limit is 100 KB."}' },
  { key: "limit-reached", statusCode: 422, body: '{"error":"Limit reached. Reset demo data to continue."}' },
  { key: "stored-data-unreadable", statusCode: 500, body: '{"error":"Stored data could not be read. A project admin can reset the demo data in Settings."}' },
  { key: "could-not-complete", statusCode: 500, body: '{"error":"ContextGuard could not complete this request. Try again."}' },
];

// A module of the manifest without its comments: the lines from its name to the next line that
// is not deeper than the name.
function linesOfTheModule(name: string): string[] {
  const start = lines.indexOf(`  ${name}:`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  return start < 0 ? [] : lines.slice(start + 1, end).filter((line) => !line.trimStart().startsWith("#"));
}

// The web trigger is static, so Forge sends only these outputs; urlFormat v2 as the reference
// advises for a new web trigger.
test("the web trigger of the CI gate is static, with the outputs of the gate and no other field", () => {
  expect(linesOfTheModule("webtrigger")).toEqual([
    "    - key: contextguard-ci-gate",
    "      function: ci-gate",
    "      urlFormat: v2",
    "      response:",
    "        type: static",
    "        outputs:",
    ...OUTPUTS.flatMap(({ key, statusCode, body }) => [
      `          - key: ${key}`,
      `            statusCode: ${String(statusCode)}`,
      "            contentType: application/json",
      `            body: '${body}'`,
    ]),
  ]);
  expect(lines.filter((line) => line === "  webtrigger:")).toHaveLength(1);
});

// A body in single quotes is the text as it is only while it holds no single quote, and each is
// JSON that the example of the README reads with jq.
test.each(OUTPUTS)("the body of $key is JSON in at most 1024 characters", ({ body }) => {
  expect(body).not.toContain("'");
  expect(body.length).toBeLessThanOrEqual(1024);
  expect(() => {
    JSON.parse(body);
  }).not.toThrow();
});

test("the gate answers only with keys that the manifest has, and the manifest has no key that the gate does not answer with", () => {
  expect([...CI_GATE_OUTPUTS]).toEqual(OUTPUTS.map(({ key }) => key));
});

// The runtime limit of a web trigger is 55 seconds whatever the function says, so the function has
// no timeoutSeconds.
test("the function of the web trigger is the one export of its entry, without timeoutSeconds", () => {
  const functions = linesOfTheModule("function");
  const at = functions.indexOf("    - key: ci-gate");

  expect(at).toBeGreaterThanOrEqual(0);
  expect(functions.slice(at + 1, at + 3).filter((line) => line.startsWith("      "))).toEqual(["      handler: ci/index.handler"]);
  expect(Object.keys(entry)).toEqual(["handler"]);
});
