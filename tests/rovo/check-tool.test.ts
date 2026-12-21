import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";

import { COULD_NOT_COMPLETE } from "../../src/resolvers/handlers";
import { checkMedicationRequestTool, type CheckToolResult } from "../../src/rovo/check-tool";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));

afterEach(() => {
  vi.restoreAllMocks();
});

const RULE = {
  claim: "MedicationRequest.requester",
  usCore311: "1..1 (required, exactly one)",
  usCore610: "0..1 (optional, at most one); required when intent is one of: order, original-order, reflex-order, filler-order, instance-order (us-core-21)",
};
const SCOPE = "Checks one rule only: MedicationRequest.requester, with us-core-21 in US Core 6.1.0. It doesn't establish US Core or FHIR conformance. Nothing is stored.";
const NO_INPUT = { ok: false, message: "Give one or more MedicationRequest resources as JSON text in resourceJson." };
const INTENT_UNDECIDED = "cannot decide: the intent is missing or not a FHIR code";
const SHAPE_UNDECIDED = "cannot decide: the requester has a shape ContextGuard can't evaluate";
const NOT_A_CODE = "missing or not a FHIR code";
const UNDECIDED_SUMMARY = "ContextGuard can't decide for at least one version. See the result of each version.";

function without(resource: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(resource).filter(([key]) => !keys.includes(key)));
}

function checkOf(resources: unknown): CheckToolResult {
  return checkMedicationRequestTool({ resourceJson: JSON.stringify(resources) });
}

// The official US Core 6.1.0 examples, and what the engine gives each version for them.
test.each([
  { name: "the Axid order", resource: axid, intent: "order", requester: "present", usCore311: "passes", usCore610: "passes", summary: "Passes in US Core 3.1.1 and in 6.1.0." },
  { name: "the Axid order without its requester", resource: without(axid, "requester"), intent: "order", requester: "missing", usCore311: "fails", usCore610: "fails", summary: "Fails in US Core 3.1.1 and in 6.1.0." },
  { name: "the Tylenol plan", resource: tylenol, intent: "plan", requester: "present", usCore311: "passes", usCore610: "passes", summary: "Passes in US Core 3.1.1 and in 6.1.0." },
  {
    name: "the Tylenol plan without its requester",
    resource: without(tylenol, "requester"),
    intent: "plan",
    requester: "missing",
    usCore311: "fails",
    usCore610: "passes",
    summary: "Fails in US Core 3.1.1, passes in 6.1.0.",
  },
  {
    name: "the Axid order without its requester and with an intent that is no FHIR code",
    resource: { ...without(axid, "requester"), intent: "banana" },
    intent: NOT_A_CODE,
    requester: "missing",
    usCore311: "fails",
    usCore610: INTENT_UNDECIDED,
    summary: UNDECIDED_SUMMARY,
  },
  {
    name: "the Axid order without its requester and its intent",
    resource: without(axid, "requester", "intent"),
    intent: NOT_A_CODE,
    requester: "missing",
    usCore311: "fails",
    usCore610: INTENT_UNDECIDED,
    summary: UNDECIDED_SUMMARY,
  },
  {
    name: "the Axid order whose requester is an array",
    resource: { ...axid, requester: [axid.requester] },
    intent: "order",
    requester: "present",
    usCore311: SHAPE_UNDECIDED,
    usCore610: SHAPE_UNDECIDED,
    summary: UNDECIDED_SUMMARY,
  },
])("$name: 3.1.1 $usCore311, 6.1.0 $usCore610", ({ resource, intent, requester, usCore311, usCore610, summary }) => {
  expect(checkOf(resource)).toStrictEqual({
    ok: true,
    data: { rule: RULE, results: [{ resource: 1, intent, requester, usCore311, usCore610, summary }], skipped: 0, scope: SCOPE },
  });
});

test("an intent that is no FHIR code is in no part of the answer", () => {
  const answer = JSON.stringify(checkOf({ ...without(axid, "requester"), intent: "banana" }));
  expect(answer).not.toContain("banana");
});

// The limit of eight counts MedicationRequest resources, as the input's description in the manifest
// says, so a line of another resource adds none.
test("nine lines of NDJSON, a Patient and eight orders, give eight results and one skipped resource", () => {
  const ndjson = [JSON.stringify({ resourceType: "Patient", id: "synthetic-1" }), ...Array.from({ length: 8 }, () => JSON.stringify(axid))].join("\n");
  const answer = checkMedicationRequestTool({ resourceJson: ndjson });
  expect(answer.ok && [answer.data.results.length, answer.data.skipped]).toEqual([8, 1]);
});

test("lines of resources give one result each, in their order", () => {
  const ndjson = [JSON.stringify(without(axid, "requester")), JSON.stringify(without(tylenol, "requester"))].join("\n");
  const answer = checkMedicationRequestTool({ resourceJson: ndjson });
  expect(answer.ok && answer.data.results.map(({ resource, intent, usCore311, usCore610 }) => [resource, intent, usCore311, usCore610])).toEqual([
    [1, "order", "fails", "fails"],
    [2, "plan", "fails", "passes"],
  ]);
});

test("a Bundle with a Patient beside the order counts the Patient as skipped", () => {
  const bundle = { resourceType: "Bundle", type: "collection", entry: [{ resource: axid }, { resource: { resourceType: "Patient" } }] };
  const answer = checkOf(bundle);
  expect(answer.ok && [answer.data.results.length, answer.data.skipped]).toEqual([1, 1]);
});

test.each([
  { name: "no resourceJson", payload: {} },
  { name: "a number", payload: { resourceJson: 7 } },
  { name: "an empty text", payload: { resourceJson: "" } },
  { name: "no payload", payload: undefined },
])("$name asks for resources as JSON text", ({ payload }) => {
  expect(checkMedicationRequestTool(payload)).toStrictEqual(NO_INPUT);
});

test("a text above 400 KB is too large, and the limit holds for its bytes", () => {
  expect(checkMedicationRequestTool({ resourceJson: " ".repeat(400_001) })).toStrictEqual({ ok: false, message: "Too large. The limit is 400 KB." });
  // é is two bytes in UTF-8.
  expect(checkMedicationRequestTool({ resourceJson: "é".repeat(200_001) })).toStrictEqual({ ok: false, message: "Too large. The limit is 400 KB." });
});

test.each([
  { name: "a Patient alone", text: JSON.stringify({ resourceType: "Patient" }), message: "No MedicationRequest found. 1 other resource was skipped." },
  { name: "a text that is no JSON", text: "{", message: "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line." },
  { name: "nine orders", text: JSON.stringify(Array.from({ length: 9 }, () => axid)), message: "Up to 8 MedicationRequest resources per import. This text has 9." },
  { name: "an order with a number of no finite value", text: '{"resourceType":"MedicationRequest","x":1e999}', message: "MedicationRequest 1 has a number that is too large." },
])("$name gives the message of the parser", ({ text, message }) => {
  expect(checkMedicationRequestTool({ resourceJson: text })).toStrictEqual({ ok: false, message });
});

test("an error that is not one of the input gives the fixed text, and logs its name once", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const payload = {
    get resourceJson(): string {
      throw new TypeError("synthetic failure");
    },
  };
  expect(checkMedicationRequestTool(payload)).toStrictEqual({ ok: false, message: COULD_NOT_COMPLETE });
  expect(logged.mock.calls).toEqual([[JSON.stringify({ handler: "rovoCheckMedicationRequest", code: "UPSTREAM", error: "TypeError" })]]);
});

// The texts that a refusal can have: fixed texts, and the parser's with a number.
const REFUSALS = [
  /^Give one or more MedicationRequest resources as JSON text in resourceJson\.$/,
  /^Too large\. The limit is 400 KB\.$/,
  /^The input failed validation\.$/,
  /^Paste at least one MedicationRequest resource\.$/,
  /^The text isn't valid JSON\. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line\.$/,
  /^Line \d+ isn't valid JSON\.$/,
  /^Item \d+ isn't a FHIR resource\. Each item needs a resourceType\.$/,
  /^Bundle entry \d+ has no resource\.$/,
  /^No MedicationRequest found\.( \d+ other resources? (was|were) skipped\.)?$/,
  /^Up to 8 MedicationRequest resources per import\. This text has \d+\.$/,
  /^MedicationRequest \d+ (is larger than 100 KB|is nested too deeply\. The limit is 21 levels|has too many values|has a number that is too large)\.$/,
  /^These MedicationRequest resources have too many values together\.$/,
];

// Texts of many forms: any text, JSON of any value, and resources with any value in their fields.
const anyInput = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 200 }),
  fc.json({ maxDepth: 4 }),
  fc
    .record({ resourceType: fc.oneof(fc.constant("MedicationRequest"), fc.string()), intent: fc.jsonValue(), requester: fc.jsonValue(), extra: fc.jsonValue() }, { requiredKeys: [] })
    .map((resource) => JSON.stringify(resource)),
);

// A refusal is one of the texts above, so it quotes nothing of the input. A 4 characters long piece
// of the input that a refusal holds is one of those texts too.
test("a refusal never quotes the input, and the tool never throws", () => {
  fc.assert(
    fc.property(anyInput, (resourceJson) => {
      const answer = checkMedicationRequestTool({ resourceJson });
      if (!answer.ok) {
        expect(REFUSALS.some((refusal) => refusal.test(answer.message)), answer.message).toBe(true);
      }
    }),
    { numRuns: 500, seed: 20261221 },
  );
});

// A marker that no fixed text holds, put where the input can carry it: in a field of an order, as
// its intent, as its resource type, as a key, and as the whole text. A quote of a part of it is a
// quote too, so no 4 characters long piece of it is in the answer, and so neither is the marker.
test("no 4 characters long piece of a marker of the input is in an answer", () => {
  const marker = fc.stringMatching(/^[jqxz]{6,12}$/);
  fc.assert(
    fc.property(marker, fc.integer({ min: 0, max: 5 }), (text, place) => {
      const inputs = [
        JSON.stringify({ ...axid, intent: text }),
        JSON.stringify({ ...axid, requester: text }),
        JSON.stringify({ resourceType: text }),
        JSON.stringify({ resourceType: "MedicationRequest", [text]: [] }),
        text,
        `${JSON.stringify(axid)}\n${text}`,
      ];
      const answer = JSON.stringify(checkMedicationRequestTool({ resourceJson: inputs[place] }));
      const pieces = Array.from({ length: text.length - 3 }, (_, at) => text.slice(at, at + 4));
      expect(pieces.filter((piece) => answer.includes(piece))).toEqual([]);
    }),
    { numRuns: 300, seed: 20261221 },
  );
});

test("the rule and the scope are the fixed texts", () => {
  const answer = checkOf(axid);
  expect(answer.ok && [answer.data.rule, answer.data.scope]).toEqual([RULE, SCOPE]);
});

// Imports of types are erased in the build, so the walk follows the imports that load code.
function loadsCode(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    return !node.isTypeOnly;
  }
  const clause = node.importClause;
  if (clause === undefined) {
    return true;
  }
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
    return false;
  }
  const bindings = clause.namedBindings;
  const allNamedAreTypes = bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.every((element) => element.isTypeOnly);
  return clause.name !== undefined || !allNamedAreTypes;
}

// Every module that the tool loads, as a path from the repository or as the name of a package.
function modulesLoadedFrom(root: string): string[] {
  const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true };
  const files = [root];
  const packages = new Set<string>();
  for (const file of files) {
    const sourceFile = ts.createSourceFile(file, readFileSync(join(REPOSITORY_ROOT, file), "utf8"), ts.ScriptTarget.Latest);
    for (const statement of sourceFile.statements) {
      if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) && loadsCode(statement)) {
        const specifier = statement.moduleSpecifier.text;
        const resolved = ts.resolveModuleName(specifier, join(REPOSITORY_ROOT, file), options, ts.sys).resolvedModule;
        if (resolved === undefined || resolved.isExternalLibraryImport === true) {
          packages.add(specifier);
        } else {
          const path = relative(REPOSITORY_ROOT, resolved.resolvedFileName).split(sep).join("/");
          if (!files.includes(path)) {
            files.push(path);
          }
        }
      }
    }
  }
  return [...files, ...packages];
}

test("the tool loads neither Forge's storage nor its API nor an adapter", () => {
  const loaded = modulesLoadedFrom("src/rovo/check-tool.ts");
  expect(loaded).toContain("src/engine/relate.ts");
  expect(loaded.filter((module) => module.startsWith("@forge/") || module.startsWith("src/adapters/") || module.startsWith("src/resolvers/"))).toEqual([]);
});
