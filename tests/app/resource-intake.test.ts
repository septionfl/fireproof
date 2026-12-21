import fc from "fast-check";
import { expect, test } from "vitest";

import { LIMITS } from "../../src/app/repository";
import { buildResourceBundle } from "../../src/app/resource-bundle";
import {
  BUNDLE_NODES_BASE,
  BUNDLE_NODES_PER_RESOURCE,
  MAX_RESOURCES_PER_IMPORT,
  RESOURCE_DEPTH_IN_BUNDLE,
  describeResources,
  parseMedicationRequests,
} from "../../src/app/resource-intake";
import { DEFAULT_COMPLEXITY_LIMITS } from "../../src/engine/complexity-limits";
import { SpecValidationError, assertJsonComplexity } from "../../src/engine/snapshot";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import containedAxid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-contained-oral-axid.json";
import referencedAxid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-referenced-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import {
  DEEPLY_NESTED_RESOURCE_TEXT,
  NESTED_TOO_DEEPLY,
  TOO_MANY_VALUES_TOGETHER,
  medicationRequestOfDepth,
  medicationRequestOfValues,
  medicationRequestsOfValuesTogether,
  nestedArrays,
  nestedObjects,
} from "../helpers/deep-resource";

const PATIENT = { resourceType: "Patient", id: "synthetic-patient-1" };

// A MedicationRequest whose JSON text is exactly this many bytes. The padding is ASCII, so a
// character is a byte.
function medicationRequestOfBytes(bytes: number): Record<string, unknown> {
  const empty = { resourceType: "MedicationRequest", note: [{ text: "" }] };
  return { ...empty, note: [{ text: "a".repeat(bytes - JSON.stringify(empty).length) }] };
}

function searchset(...resources: unknown[]): string {
  return JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: resources.map((resource) => ({ resource })) });
}

test("one resource is one MedicationRequest", () => {
  expect(parseMedicationRequests(JSON.stringify(axid, null, 2))).toEqual({ ok: true, resources: [axid], skipped: 0 });
});

test("a JSON array gives its MedicationRequests in their order", () => {
  expect(parseMedicationRequests(JSON.stringify([tylenol, axid]))).toEqual({ ok: true, resources: [tylenol, axid], skipped: 0 });
});

test("a searchset Bundle gives its MedicationRequests in their order and skips the other resources", () => {
  expect(parseMedicationRequests(searchset(axid, PATIENT, tylenol))).toEqual({ ok: true, resources: [axid, tylenol], skipped: 1 });
});

test("NDJSON with an empty line and CRLF line ends gives one resource per line", () => {
  expect(parseMedicationRequests(`${JSON.stringify(axid)}\r\n\r\n${JSON.stringify(tylenol)}\r\n`)).toEqual({ ok: true, resources: [axid, tylenol], skipped: 0 });
});

// A file saved with a byte order mark keeps it at the start of the text and of its first line.
test.each([
  { form: "one resource", text: `\uFEFF${JSON.stringify(axid)}` },
  { form: "NDJSON", text: `\uFEFF${JSON.stringify(axid)}\n${JSON.stringify(axid)}` },
])("$form after a byte order mark is read", ({ text }) => {
  expect(parseMedicationRequests(text)).toMatchObject({ ok: true, skipped: 0 });
});

// A Bundle inside a Bundle is not opened: it is another resource, and it is skipped.
test("a Bundle inside a Bundle is skipped", () => {
  expect(parseMedicationRequests(searchset(axid, JSON.parse(searchset(tylenol))))).toEqual({ ok: true, resources: [axid], skipped: 1 });
});

const NOT_JSON = "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line.";

test.each([
  { problem: "an empty text", text: "", message: "Paste at least one MedicationRequest resource." },
  { problem: "a text of spaces and line breaks", text: "  \r\n\t \n", message: "Paste at least one MedicationRequest resource." },
  { problem: "one line that is not JSON", text: '{ "resourceType": ', message: NOT_JSON },
  { problem: "one line that is not JSON between empty lines", text: '\n\n{ "resourceType": \n', message: NOT_JSON },
  { problem: "the third line, after an empty one", text: `${JSON.stringify(axid)}\n\n{ "resourceType": `, message: "Line 3 isn't valid JSON." },
  { problem: "an array of a number", text: "[1]", message: "Item 1 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "an object without a resourceType", text: '{"a":1}', message: "Item 1 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "a number", text: "42", message: "Item 1 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "null", text: "null", message: "Item 1 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "a resourceType that is no string", text: JSON.stringify([axid, { resourceType: 7 }]), message: "Item 2 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "the second NDJSON line without a resourceType", text: `${JSON.stringify(axid)}\n{"a":1}`, message: "Item 2 isn't a FHIR resource. Each item needs a resourceType." },
  { problem: "a searchset Bundle without entry, as an empty search answers", text: '{"resourceType":"Bundle","type":"searchset","total":0}', message: "No MedicationRequest found." },
  { problem: "a searchset Bundle with an empty entry", text: '{"resourceType":"Bundle","type":"searchset","total":0,"entry":[]}', message: "No MedicationRequest found." },
  { problem: "a Bundle whose entry is no array", text: '{"resourceType":"Bundle","entry":{}}', message: "Item 1 isn't a FHIR resource. Each item needs a resourceType." },
  {
    problem: "a Bundle entry without a resource",
    text: JSON.stringify({ resourceType: "Bundle", entry: [{ resource: axid }, { fullUrl: "urn:uuid:synthetic" }] }),
    message: "Bundle entry 2 has no resource.",
  },
  { problem: "a Bundle entry that is no object", text: '{"resourceType":"Bundle","entry":["synthetic"]}', message: "Bundle entry 1 has no resource." },
  { problem: "a Bundle entry whose resource is no object", text: '{"resourceType":"Bundle","entry":[{"resource":[]}]}', message: "Bundle entry 1 has no resource." },
  { problem: "an empty array", text: "[]", message: "No MedicationRequest found." },
  { problem: "one other resource", text: JSON.stringify(PATIENT), message: "No MedicationRequest found. 1 other resource was skipped." },
  { problem: "two other resources", text: JSON.stringify([PATIENT, PATIENT]), message: "No MedicationRequest found. 2 other resources were skipped." },
  { problem: "nine MedicationRequests", text: JSON.stringify(Array.from({ length: 9 }, () => axid)), message: "Up to 8 MedicationRequest resources per import. This text has 9." },
  {
    problem: "a second MedicationRequest of 100,001 bytes",
    text: JSON.stringify([axid, medicationRequestOfBytes(100_001)]),
    message: "MedicationRequest 2 is larger than 100 KB.",
  },
  {
    problem: "a second MedicationRequest nested 22 levels deep",
    text: JSON.stringify([axid, PATIENT, medicationRequestOfDepth(22, nestedArrays)]),
    message: "MedicationRequest 2 is nested too deeply. The limit is 21 levels.",
  },
  {
    problem: "a MedicationRequest above 100 KB before one nested too deeply",
    text: JSON.stringify([medicationRequestOfBytes(100_001), medicationRequestOfDepth(22, nestedObjects)]),
    message: "MedicationRequest 2 is nested too deeply. The limit is 21 levels.",
  },
  {
    problem: "a second MedicationRequest with a number that JSON.parse reads as Infinity",
    text: `[${JSON.stringify(axid)},{"resourceType":"MedicationRequest","x":1e999}]`,
    message: "MedicationRequest 2 has a number that is too large.",
  },
  {
    problem: "a number that is too large before a level that is too deep",
    text: `{"resourceType":"MedicationRequest","a":-1e999,"x":${JSON.stringify(nestedArrays(30))}}`,
    message: "MedicationRequest 1 has a number that is too large.",
  },
  {
    problem: "a level that is too deep before a number that is too large",
    text: `{"resourceType":"MedicationRequest","x":${JSON.stringify(nestedArrays(30))},"a":1e999}`,
    message: "MedicationRequest 1 is nested too deeply. The limit is 21 levels.",
  },
  {
    problem: "eight MedicationRequests with one value more together than the bundle of an import takes",
    text: JSON.stringify(medicationRequestsOfValuesTogether(8, 1)),
    message: TOO_MANY_VALUES_TOGETHER,
  },
  {
    problem: "a second MedicationRequest above 100 KB, where the two have too many values together",
    text: JSON.stringify([medicationRequestOfValues(45_000), medicationRequestOfBytes(100_001)]),
    message: "MedicationRequest 2 is larger than 100 KB.",
  },
])("$problem is refused with its message", ({ text, message }) => {
  expect(parseMedicationRequests(text)).toEqual({ ok: false, message });
});

test("eight MedicationRequests, and one of exactly 100,000 bytes, are taken", () => {
  expect(parseMedicationRequests(JSON.stringify(Array.from({ length: 8 }, () => axid)))).toMatchObject({ ok: true, skipped: 0 });
  const largest = medicationRequestOfBytes(100_000);
  expect(JSON.stringify(largest)).toHaveLength(100_000);
  expect(parseMedicationRequests(JSON.stringify(largest))).toEqual({ ok: true, resources: [largest], skipped: 0 });
});

type Check = "TAKEN" | SpecValidationError["code"];

function checkOf(value: unknown, limits = DEFAULT_COMPLEXITY_LIMITS): Check {
  try {
    assertJsonComplexity(value, limits);
    return "TAKEN";
  } catch (error) {
    if (error instanceof SpecValidationError) {
      return error.code;
    }
    throw error;
  }
}

// The server checks each resource, then the bundle that the import builds of them.
function serverCheckOf(resources: Record<string, unknown>[]): Check {
  const checks = [...resources.map((resource) => checkOf(resource)), checkOf(buildResourceBundle(resources, "TARGET"))];
  return checks.find((check) => check !== "TAKEN") ?? "TAKEN";
}

const LEVELS = Array.from({ length: 40 }, (_, index) => index + 1);
const LEVELS_ABOVE_THE_LIMIT = LEVELS.filter((levels) => levels > 21);

// The preview and the server agree, or a text that the preview shows as ready would fail on import.
test.each([
  { form: "arrays", nest: nestedArrays },
  { form: "objects", nest: nestedObjects },
])("the parser refuses a depth of nested $form exactly where the server's checks do", ({ nest }) => {
  const refusedByTheParser = LEVELS.filter((levels) => {
    const intake = parseMedicationRequests(JSON.stringify(medicationRequestOfDepth(levels, nest)));
    return !intake.ok && intake.message === NESTED_TOO_DEEPLY;
  });
  const refusedByTheServer = LEVELS.filter((levels) => serverCheckOf([medicationRequestOfDepth(levels, nest)]) === "TOO_COMPLEX");
  expect(refusedByTheParser).toEqual(LEVELS_ABOVE_THE_LIMIT);
  expect(refusedByTheServer).toEqual(LEVELS_ABOVE_THE_LIMIT);
});

// These resources are also above 100 KB, and the count of values is checked before the size.
test.each([
  { values: 49_999, message: "MedicationRequest 1 is larger than 100 KB.", alone: "TAKEN" },
  { values: 50_000, message: "MedicationRequest 1 is larger than 100 KB.", alone: "TAKEN" },
  { values: 50_001, message: "MedicationRequest 1 has too many values.", alone: "TOO_COMPLEX" },
])("a resource of $values values is refused for its count exactly where the server's check of it alone refuses it", ({ values, message, alone }) => {
  const resource = medicationRequestOfValues(values);
  expect(checkOf(resource)).toBe(alone);
  expect(parseMedicationRequests(JSON.stringify(resource))).toEqual({ ok: false, message });
});

// Each of these resources is within the limits alone. The bundle of their import holds them together.
test.each([2, MAX_RESOURCES_PER_IMPORT])(
  "%i resources with as many values together as the bundle of an import takes are taken, and one value more is refused",
  (count) => {
    const atTheLimit = medicationRequestsOfValuesTogether(count, 0);
    const aboveIt = medicationRequestsOfValuesTogether(count, 1);
    expect(serverCheckOf(atTheLimit)).toBe("TAKEN");
    expect(serverCheckOf(aboveIt)).toBe("TOO_COMPLEX");
    expect(parseMedicationRequests(JSON.stringify(atTheLimit))).toEqual({ ok: true, resources: atTheLimit, skipped: 0 });
    expect(parseMedicationRequests(JSON.stringify(aboveIt))).toEqual({ ok: false, message: TOO_MANY_VALUES_TOGETHER });
  },
);

// The least limit that assertJsonComplexity takes for the value, so what is counted is what the
// server counts.
function leastLimitTaken(value: unknown, limitsOf: (limit: number) => { maxDepth: number; maxNodes: number }): number {
  let low = 1;
  let high = 1_000_000;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (checkOf(value, limitsOf(middle)) === "TAKEN") {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

const nodesOf = (value: unknown): number => leastLimitTaken(value, (maxNodes) => ({ maxDepth: 1_000_000, maxNodes }));
const depthOf = (value: unknown): number => leastLimitTaken(value, (maxDepth) => ({ maxDepth, maxNodes: 1_000_000 }));

const OFFICIAL_EXAMPLES: Record<string, unknown>[] = [axid, tylenol, containedAxid, referencedAxid];

// The parser's limits come from these numbers. Counting real bundles keeps them true when the bundle
// or the definitions in it change.
test.each(Array.from({ length: MAX_RESOURCES_PER_IMPORT }, (_, index) => index + 1))(
  "the bundle of an import of %i resources has the nodes and the depth that the parser counts for them",
  (count) => {
    const resources = [...OFFICIAL_EXAMPLES, ...OFFICIAL_EXAMPLES].slice(0, count);
    const ownNodes = resources.reduce((sum, resource) => sum + nodesOf(resource), 0);
    expect(nodesOf(buildResourceBundle(resources, "TARGET"))).toBe(ownNodes + BUNDLE_NODES_BASE + count * BUNDLE_NODES_PER_RESOURCE);

    const deepest = medicationRequestOfDepth(21, nestedObjects);
    expect(depthOf(deepest)).toBe(21);
    expect(depthOf(buildResourceBundle([...resources.slice(1), deepest], "SOURCE"))).toBe(21 + RESOURCE_DEPTH_IN_BUNDLE);
    expect(21 + RESOURCE_DEPTH_IN_BUNDLE).toBe(DEFAULT_COMPLEXITY_LIMITS.maxDepth);
  },
);

test("a resource nested 150,000 levels deep is refused for its depth, and the parser throws nothing", () => {
  expect(parseMedicationRequests(DEEPLY_NESTED_RESOURCE_TEXT)).toEqual({ ok: false, message: NESTED_TOO_DEEPLY });
});

// Every message, with a NUL where a number goes. A message holds these texts and numbers only.
const FIXED_TEXTS = [
  "Paste at least one MedicationRequest resource.",
  NOT_JSON,
  "Line \u0000 isn't valid JSON.",
  "Item \u0000 isn't a FHIR resource. Each item needs a resourceType.",
  "Bundle entry \u0000 has no resource.",
  "No MedicationRequest found. \u0000 other resource was skipped.",
  "No MedicationRequest found. \u0000 other resources were skipped.",
  "Up to 8 MedicationRequest resources per import. This text has \u0000.",
  "MedicationRequest \u0000 is larger than 100 KB.",
  "MedicationRequest \u0000 is nested too deeply. The limit is \u0000 levels.",
  "MedicationRequest \u0000 has too many values.",
  "MedicationRequest \u0000 has a number that is too large.",
  "These MedicationRequest resources have too many values together.",
].join("\u0000");

// Texts of every form the parser reads, with values that a user could have written.
const pastedText = fc.oneof(
  fc.string(),
  fc.json(),
  fc.array(fc.json()).map((lines) => lines.join("\n")),
  fc.array(fc.record({ resourceType: fc.string(), intent: fc.string() })).map((items) => JSON.stringify(items)),
  fc.array(fc.oneof(fc.string(), fc.record({ resourceType: fc.string() }).map((item) => JSON.stringify(item)))).map((lines) => lines.join("\r\n")),
  fc.array(fc.oneof(fc.record({ fullUrl: fc.string() }), fc.record({ resource: fc.record({ resourceType: fc.string() }) }), fc.string())).map((entry) =>
    JSON.stringify({ resourceType: "Bundle", entry }),
  ),
);

test("a message never quotes the text: every four characters that it shares with the text are fixed text", () => {
  fc.assert(
    fc.property(pastedText, (text) => {
      const intake = parseMedicationRequests(text);
      if (intake.ok) {
        return;
      }
      for (const piece of intake.message.split(/\d+/)) {
        for (let start = 0; start + 4 <= piece.length; start += 1) {
          const window = piece.slice(start, start + 4);
          if (text.includes(window)) {
            expect(FIXED_TEXTS).toContain(window);
          }
        }
      }
    }),
  );
});

// Brackets nested far deeper than the call stack allows: alone, as a resource, in an array, or on a
// line of NDJSON.
const deeplyNestedText = fc
  .record({ levels: fc.integer({ min: 1, max: 150_000 }), open: fc.constantFrom("[", '{"a":'), frame: fc.constantFrom("ALONE", "RESOURCE", "ARRAY", "NDJSON") })
  .map(({ levels, open, frame }) => {
    const nested = `${open.repeat(levels)}0${(open === "[" ? "]" : "}").repeat(levels)}`;
    const resource = `{"resourceType":"MedicationRequest","x":${nested}}`;
    const framed = { ALONE: nested, RESOURCE: resource, ARRAY: `[${JSON.stringify(axid)},${resource}]`, NDJSON: `${JSON.stringify(axid)}\n${resource}` };
    return framed[frame];
  });

test("the parser answers every text and throws nothing, nesting far deeper than the call stack included", () => {
  fc.assert(
    fc.property(fc.oneof(pastedText, deeplyNestedText), (text) => {
      expect(() => parseMedicationRequests(text)).not.toThrow();
    }),
  );
});

test("describeResources gives a position, an intent that is a FHIR code, and whether a requester is there", () => {
  expect(
    describeResources([
      axid,
      tylenol,
      { resourceType: "MedicationRequest", intent: "banana", requester: null },
      { resourceType: "MedicationRequest" },
      { resourceType: "MedicationRequest", intent: 7, requester: { reference: "Practitioner/synthetic-1" } },
    ]),
  ).toEqual([
    { position: 1, intent: "order", hasRequester: true },
    { position: 2, intent: "plan", hasRequester: true },
    { position: 3, intent: undefined, hasRequester: false },
    { position: 4, intent: undefined, hasRequester: false },
    { position: 5, intent: undefined, hasRequester: true },
  ]);
});

test("an import takes as many resources as a bundle takes artifacts", () => {
  expect(MAX_RESOURCES_PER_IMPORT).toBe(LIMITS.maxArtifactsPerBundle);
});
