import fc from "fast-check";
import { expect, test } from "vitest";

import { LIMITS } from "../../src/app/repository";
import { MAX_RESOURCES_PER_IMPORT, describeResources, parseMedicationRequests } from "../../src/app/resource-intake";
import { SpecValidationError, assertJsonComplexity } from "../../src/engine/snapshot";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { DEEPLY_NESTED_RESOURCE_TEXT, NESTED_TOO_DEEPLY, medicationRequestOfDepth, nestedArrays, nestedObjects } from "../helpers/deep-resource";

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
    problem: "a second MedicationRequest nested 26 levels deep",
    text: JSON.stringify([axid, PATIENT, medicationRequestOfDepth(26, nestedArrays)]),
    message: "MedicationRequest 2 is nested too deeply. The limit is 25 levels.",
  },
  {
    problem: "a MedicationRequest above 100 KB before one nested too deeply",
    text: JSON.stringify([medicationRequestOfBytes(100_001), medicationRequestOfDepth(26, nestedObjects)]),
    message: "MedicationRequest 2 is nested too deeply. The limit is 25 levels.",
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

function serverRefusesAsTooComplex(resource: unknown): boolean {
  try {
    assertJsonComplexity(resource);
    return false;
  } catch (error) {
    if (error instanceof SpecValidationError && error.code === "TOO_COMPLEX") {
      return true;
    }
    throw error;
  }
}

const LEVELS = Array.from({ length: 40 }, (_, index) => index + 1);
const LEVELS_ABOVE_THE_LIMIT = LEVELS.filter((levels) => levels > 25);

// The preview and the server agree, or a text that the preview shows as ready would fail on import.
test.each([
  { form: "arrays", nest: nestedArrays },
  { form: "objects", nest: nestedObjects },
])("the parser refuses a depth of nested $form exactly where the server's check does", ({ nest }) => {
  const refusedByTheParser = LEVELS.filter((levels) => {
    const intake = parseMedicationRequests(JSON.stringify(medicationRequestOfDepth(levels, nest)));
    return !intake.ok && intake.message === NESTED_TOO_DEEPLY;
  });
  const refusedByTheServer = LEVELS.filter((levels) => serverRefusesAsTooComplex(medicationRequestOfDepth(levels, nest)));
  expect(refusedByTheParser).toEqual(LEVELS_ABOVE_THE_LIMIT);
  expect(refusedByTheServer).toEqual(LEVELS_ABOVE_THE_LIMIT);
});

// The root, its resourceType, the array and the numbers in it. Each number takes two bytes, so these
// resources are also above 100 KB, and the count of values is checked before the size.
function medicationRequestOfValues(values: number): Record<string, unknown> {
  return { resourceType: "MedicationRequest", values: Array.from({ length: values - 3 }, () => 0) };
}

test.each([
  { values: 49_999, message: "MedicationRequest 1 is larger than 100 KB.", tooComplex: false },
  { values: 50_000, message: "MedicationRequest 1 is larger than 100 KB.", tooComplex: false },
  { values: 50_001, message: "MedicationRequest 1 has too many values.", tooComplex: true },
])("a resource of $values values is refused for its count exactly where the server's check refuses it", ({ values, message, tooComplex }) => {
  const resource = medicationRequestOfValues(values);
  expect(serverRefusesAsTooComplex(resource)).toBe(tooComplex);
  expect(parseMedicationRequests(JSON.stringify(resource))).toEqual({ ok: false, message });
});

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
