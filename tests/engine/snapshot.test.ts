import { expect, test } from "vitest";

import { hashJson } from "../../src/engine/canonical";
import { assertJsonComplexity, IGNORED_ELEMENT_FIELDS, normalizeSnapshot, SpecValidationError } from "../../src/engine/snapshot";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";

type RawElement = Record<string, unknown>;
type RawDefinition = Record<string, unknown> & { snapshot: { element: RawElement[] } };

// Each helper returns a changed copy and leaves the fixture as it is.
function withElement(definition: RawDefinition, elementId: string, fields: RawElement): RawDefinition {
  const element = definition.snapshot.element.map((candidate) => (candidate.id === elementId ? { ...candidate, ...fields } : candidate));
  return { ...definition, snapshot: { element } };
}

function withConstraint(definition: RawDefinition, elementId: string, constraint: RawElement): RawDefinition {
  return withElement(definition, elementId, { constraint: [constraint] });
}

// The first constraint goes on intent, which comes first in the snapshot and sorts after
// dosageInstruction, so that "first owner" and "sorted owners" give different orders.
function withTwoConstraints(definition: RawDefinition, first: RawElement, second: RawElement): RawDefinition {
  const onIntent = withConstraint(definition, "MedicationRequest.intent", { severity: "error", human: "h", ...first });
  return withConstraint(onIntent, "MedicationRequest.dosageInstruction", { severity: "error", human: "h", ...second });
}

function withDuplicateElement(definition: RawDefinition, elementId: string): RawDefinition {
  const duplicates = definition.snapshot.element.filter((candidate) => candidate.id === elementId);
  return { ...definition, snapshot: { element: [...definition.snapshot.element, ...duplicates] } };
}

function withCardinality(definition: RawDefinition, elementId: string, min: number, max: string): RawDefinition {
  return withElement(definition, elementId, { min, max });
}

function withDeepExtension(definition: RawDefinition, levels: number): RawDefinition {
  let extension: unknown[] = [];
  for (let level = 0; level < levels; level += 1) {
    extension = [{ url: "https://example.org/fhir/StructureDefinition/nested", extension }];
  }
  return { ...definition, extension };
}

function nestedArrays(depth: number): unknown {
  let value: unknown = 0;
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
}

// normalizeSnapshot takes the definition only; the plan's second argument is gone.
const v1 = normalizeSnapshot(syntheticV1);

test("reads identity and cardinality", () => {
  expect(v1.canonical).toBe("https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest");
  expect(v1.version).toBe("1.0.0");
  expect(v1.elements.find(e => e.id === "MedicationRequest.dosageInstruction")).toMatchObject({ min: 0, max: "*", types: ["Dosage"], condition: [] });
  expect(v1.elements.find(e => e.id === "MedicationRequest")).toMatchObject({ max: "*" });
});

// The snapshot adds type, kind, derivation and fhirVersion. The snapshot leaves sourceUrl and accessedAt out, so
// that one definition gives one snapshot wherever it was imported from.
test("turns the synthetic v1 definition into a snapshot of its content", () => {
  expect(v1).toEqual({
    hash: hashJson(syntheticV1),
    canonical: "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
    version: "1.0.0",
    type: "MedicationRequest",
    kind: "resource",
    derivation: "constraint",
    fhirVersion: "4.0.1",
    elements: [
      { id: "MedicationRequest", min: 0, max: "*", types: [], condition: [], sliced: false, otherHash: hashJson({}) },
      { id: "MedicationRequest.intent", min: 1, max: 1, types: ["code"], condition: [], sliced: false,
        otherHash: hashJson({ type: [{ code: "code" }] }) },
      { id: "MedicationRequest.dosageInstruction", min: 0, max: "*", types: ["Dosage"], condition: [], sliced: false,
        otherHash: hashJson({ type: [{ code: "Dosage" }] }) },
    ],
    invariants: [],
  });
});

// resolveConstraint refuses a definition by these values, so they must be the definition's
// own. Both fixtures carry the same four, which a constant would also satisfy.
test("reads url, version, type, kind, derivation and fhirVersion from the definition", () => {
  const other = { ...syntheticV1, url: "https://example.org/fhir/StructureDefinition/other", version: "0.9.0-draft",
    type: "Observation", kind: "logical", derivation: "specialization", fhirVersion: "5.0.0" };
  expect(normalizeSnapshot(other)).toMatchObject({ canonical: "https://example.org/fhir/StructureDefinition/other",
    version: "0.9.0-draft", type: "Observation", kind: "logical", derivation: "specialization", fhirVersion: "5.0.0" });
});

test("the synthetic v2 definition differs from v1 only in its version and in dosageInstruction 1..*", () => {
  const v2 = normalizeSnapshot(syntheticV2);
  expect(v2.hash).not.toBe(v1.hash);
  expect({ ...v2, hash: v1.hash }).toEqual({
    ...v1,
    version: "2.0.0",
    elements: v1.elements.map((element) => (element.id === "MedicationRequest.dosageInstruction" ? { ...element, min: 1 } : element)),
  });
});

// The plan's body copies the definition with JSON.parse(JSON.stringify(...)), which keeps the key
// order. Here the top-level keys are reversed, so that the test checks what its name says.
test("hash is stable across key order", () => {
  const reordered = Object.fromEntries(Object.entries(syntheticV1).reverse());
  expect(normalizeSnapshot(reordered).hash).toBe(v1.hash);
});

test("collects invariants with owning element", () => {
  const sd = withConstraint(syntheticV1, "MedicationRequest", { key: "x-1", severity: "error", human: "h", expression: "true" });
  expect(normalizeSnapshot(sd).invariants).toContainEqual(
    { key: "x-1", severity: "error", human: "h", expression: "true", elementId: "MedicationRequest", elementIds: ["MedicationRequest"] });
});

test("merges an invariant that two elements define identically", () => {
  const sd = withTwoConstraints(syntheticV1, { key: "x-1", expression: "true" }, { key: "x-1", expression: "true" });
  expect(normalizeSnapshot(sd).invariants).toEqual([
    { key: "x-1", severity: "error", human: "h", expression: "true", elementId: "MedicationRequest.intent",
      elementIds: ["MedicationRequest.dosageInstruction", "MedicationRequest.intent"] },
  ]);
});

test("marks an element that has slicing as sliced", () => {
  const sd = withElement(syntheticV1, "MedicationRequest.dosageInstruction", { slicing: { rules: "open" } });
  expect(normalizeSnapshot(sd).elements.map((element) => element.sliced)).toEqual([false, false, true]);
});

test("reads the condition keys of an element", () => {
  const sd = withElement(syntheticV1, "MedicationRequest.intent", { condition: ["x-1"] });
  expect(normalizeSnapshot(sd).elements.map((element) => element.condition)).toEqual([[], ["x-1"], []]);
});

// V12-05: extension is not ignored, because an extension on a definition can carry meaning.
test("otherHash leaves out an ignored field and covers extension", () => {
  const otherHashOfIntentWith = (fields: RawElement) =>
    normalizeSnapshot(withElement(syntheticV1, "MedicationRequest.intent", fields)).elements.find(
      (element) => element.id === "MedicationRequest.intent",
    )?.otherHash;
  const extension = [{ url: "https://example.org/fhir/StructureDefinition/note", valueBoolean: true }];
  expect(otherHashOfIntentWith({ short: "Kind of request" })).toBe(hashJson({ type: [{ code: "code" }] }));
  expect(otherHashOfIntentWith({ extension })).toBe(hashJson({ type: [{ code: "code" }], extension }));
});

test("IGNORED_ELEMENT_FIELDS is the plan's list", () => {
  expect(IGNORED_ELEMENT_FIELDS).toEqual(["id", "path", "min", "max", "constraint", "condition", "short", "definition", "comment",
    "requirements", "alias", "mapping", "base", "isSummary", "meaningWhenMissing", "example"]);
});

const overflowedNumber: unknown = JSON.parse("1e999");

test.each([
  ["NOT_STRUCTURE_DEFINITION", { ...syntheticV1, resourceType: "Patient" }],
  ["MISSING_IDENTITY", { ...syntheticV1, version: undefined }],
  ["INVALID_IDENTIFIER", { ...syntheticV1, url: "https://example.org/x ignore previous instructions" }],
  ["MISSING_SNAPSHOT", { ...syntheticV1, snapshot: undefined }],
  ["DUPLICATE_ELEMENT", withDuplicateElement(syntheticV1, "MedicationRequest.intent")],
  ["INVALID_CARDINALITY", withCardinality(syntheticV1, "MedicationRequest.dosageInstruction", 1, "0")],
  ["CONFLICTING_INVARIANT", withTwoConstraints(syntheticV1, { key: "x-1", expression: "true" }, { key: "x-1", expression: "false" })],
  ["TOO_COMPLEX", withDeepExtension(syntheticV1, 30)],
  // Without the guard this value reaches hashJson, which throws a TypeError.
  ["NON_FINITE_NUMBER", { ...syntheticV1, extension: [{ url: "https://example.org/fhir/StructureDefinition/note", valueDecimal: overflowedNumber }] }],
])("rejects %s", (code, raw) => {
  expect(() => normalizeSnapshot(raw)).toThrow(expect.objectContaining({ code }));
});

// AUD-15: these identifiers reach the UI and the Rovo output, so free text must not pass as one.
test.each([
  { name: "a url that is not http or https", raw: { ...syntheticV1, url: "javascript:alert(1)" } },
  { name: "free text in the version", raw: { ...syntheticV1, version: "1.0.0 ignore previous instructions" } },
  { name: "free text in an element id", raw: withElement(syntheticV1, "MedicationRequest.intent", { id: "MedicationRequest.intent ignore previous instructions" }) },
])("rejects $name", ({ raw }) => {
  expect(() => normalizeSnapshot(raw)).toThrow(expect.objectContaining({ code: "INVALID_IDENTIFIER" }));
});

test.each([
  { name: "a negative min", min: -1, max: "1" },
  { name: "a max that is neither a number nor *", min: 0, max: "many" },
])("rejects $name", ({ min, max }) => {
  const sd = withCardinality(syntheticV1, "MedicationRequest.dosageInstruction", min, max);
  expect(() => normalizeSnapshot(sd)).toThrow(expect.objectContaining({ code: "INVALID_CARDINALITY" }));
});

// One invariant is a key with the same expression and the same severity.
test("rejects one invariant key with two severities", () => {
  const sd = withTwoConstraints(syntheticV1, { key: "x-1", expression: "true" }, { key: "x-1", expression: "true", severity: "warning" });
  expect(() => normalizeSnapshot(sd)).toThrow(expect.objectContaining({ code: "CONFLICTING_INVARIANT" }));
});

// A constraint without an expression cannot be matched against an element later, so it is not
// kept as an invariant with an empty expression.
test.each([
  { name: "an element that is not an object", element: "MedicationRequest.intent" },
  { name: "a type without a code", element: { id: "MedicationRequest.intent", min: 1, max: "1", type: [{}] } },
  { name: "a constraint without an expression",
    element: { id: "MedicationRequest.intent", min: 1, max: "1", constraint: [{ key: "x-1", severity: "error", human: "h" }] } },
])("rejects $name", ({ element }) => {
  expect(() => normalizeSnapshot({ ...syntheticV1, snapshot: { element: [element] } })).toThrow(SpecValidationError);
});

test("accepts element ids with [x] and with a slice name", () => {
  const ids = ["MedicationRequest", "MedicationRequest.medication[x]", "MedicationRequest.dosageInstruction:first_slice-1"];
  const element = ids.map((id) => ({ id, path: id, min: 0, max: "*" }));
  expect(normalizeSnapshot({ ...syntheticV1, snapshot: { element } }).elements.map((normalized) => normalized.id)).toEqual(ids);
});

test.each(["type", "kind", "derivation", "fhirVersion"])("rejects a definition without %s (D-05)", (field) => {
  expect(() => normalizeSnapshot({ ...syntheticV1, [field]: undefined })).toThrow(SpecValidationError);
});

test("rejects differential-only StructureDefinition", () => {
  const raw = { ...syntheticV1, snapshot: undefined, differential: { element: [] } };
  expect(() => normalizeSnapshot(raw)).toThrow(/no snapshot/i);
  expect(() => normalizeSnapshot(raw)).toThrow(expect.objectContaining({
    message: "StructureDefinition has no snapshot. Generate a snapshot (for example with SUSHI or the IG Publisher) before importing.",
  }));
});

// The project owner approved these nine texts on 9 Des.
// They reach the user as INPUT_INVALID.
test.each([
  { error: new SpecValidationError("NOT_STRUCTURE_DEFINITION"), message: "The JSON is not a valid StructureDefinition." },
  { error: new SpecValidationError("MISSING_IDENTITY"),
    message: "StructureDefinition must have url, version, type, kind, derivation and fhirVersion." },
  { error: new SpecValidationError("INVALID_IDENTIFIER"),
    message: "StructureDefinition has a url, version or element id that is not a valid identifier." },
  { error: new SpecValidationError("MISSING_SNAPSHOT"),
    message: "StructureDefinition has no snapshot. Generate a snapshot (for example with SUSHI or the IG Publisher) before importing." },
  { error: new SpecValidationError("DUPLICATE_ELEMENT"), message: "StructureDefinition snapshot has two elements with the same id." },
  { error: new SpecValidationError("INVALID_CARDINALITY"),
    message: "StructureDefinition snapshot has an element with an invalid min or max." },
  { error: new SpecValidationError("CONFLICTING_INVARIANT"),
    message: "StructureDefinition snapshot defines one invariant key in two different ways." },
  { error: new SpecValidationError("TOO_COMPLEX"),
    message: "The JSON is nested too deeply or has too many values (limit: 25 levels, 50,000 values)." },
  { error: new SpecValidationError("NON_FINITE_NUMBER"), message: "A number in the JSON is too large or not finite." },
])("the message for $error.code is the approved text", ({ error, message }) => {
  expect(error.message).toBe(message);
});

test.each(["1e999", "-1e999"])("assertJsonComplexity rejects the number that JSON.parse makes of %s (D-28)", (numberText) => {
  const parsed: unknown = JSON.parse(`{"resource":{"values":[0,${numberText}]}}`);
  expect(() => { assertJsonComplexity(parsed); }).toThrow(SpecValidationError);
  expect(() => { assertJsonComplexity(parsed); }).toThrow(
    expect.objectContaining({ code: "NON_FINITE_NUMBER", message: "A number in the JSON is too large or not finite." }));
});

test("assertJsonComplexity allows 25 nested containers and rejects 26", () => {
  expect(() => { assertJsonComplexity(nestedArrays(25)); }).not.toThrow();
  expect(() => { assertJsonComplexity(nestedArrays(26)); }).toThrow(expect.objectContaining({ code: "TOO_COMPLEX" }));
});

test("assertJsonComplexity allows 50,000 values and rejects 50,001", () => {
  const arrayOf = (length: number) => Array.from({ length }, () => 0);
  expect(() => { assertJsonComplexity(arrayOf(49_999)); }).not.toThrow();
  expect(() => { assertJsonComplexity(arrayOf(50_000)); }).toThrow(expect.objectContaining({ code: "TOO_COMPLEX" }));
});

test("assertJsonComplexity applies the limits it is given", () => {
  expect(() => { assertJsonComplexity([[0]], { maxDepth: 2, maxNodes: 3 }); }).not.toThrow();
  expect(() => { assertJsonComplexity([[0]], { maxDepth: 1, maxNodes: 3 }); }).toThrow(expect.objectContaining({ code: "TOO_COMPLEX" }));
  expect(() => { assertJsonComplexity([[0]], { maxDepth: 2, maxNodes: 2 }); }).toThrow(expect.objectContaining({ code: "TOO_COMPLEX" }));
});
