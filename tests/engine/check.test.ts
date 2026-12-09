import { expect, test } from "vitest";

import { CheckInputError, observeElement, runTargetedCheck } from "../../src/engine/check";
import { relate } from "../../src/engine/relate";
import type { ElementConstraint } from "../../src/engine/types";
import { D2, R610 } from "../helpers/sample-constraints";

type Observation = { kind: "EXACT"; count: number } | { kind: "INVALID_SHAPE"; detail: string };
type ObserveCase = { name: string; resource: unknown; constraint: ElementConstraint; expected: Observation };

const mr = (fields: object) => ({ resourceType: "MedicationRequest", ...fields });
const DAR = { extension: [{ url: "http://hl7.org/fhir/StructureDefinition/data-absent-reason", valueCode: "unknown" }] };

// Constraints that the test makes. The schema adds representation.
const AUTH: ElementConstraint = { kind: "ELEMENT", profileCanonical: "t", elementId: "MedicationRequest.authoredOn",
  min: 0, max: 1, representation: "SINGLE", valueKind: "primitive", allowedTypes: ["dateTime"] };
const URIS: ElementConstraint = { kind: "ELEMENT", profileCanonical: "t", elementId: "MedicationRequest.instantiatesUri",
  min: 0, max: "*", representation: "ARRAY", valueKind: "primitive", allowedTypes: ["uri"] };
const primitive = (type: string): ElementConstraint => ({ ...AUTH, elementId: "MedicationRequest.value", allowedTypes: [type] });

const PROTOCOL_A = "https://example.org/protocol/a";
const PROTOCOL_B = "https://example.org/protocol/b";

// The plan's cases, in the plan's order. Seven of them have another expected
// value than in the plan, because the revised constraints replaced the rule behind them.
const PLAN_CASES: ObserveCase[] = [
  { name: "no requester", resource: mr({}), constraint: R610, expected: { kind: "EXACT", count: 0 } },
  { name: "requester null", resource: mr({ requester: null }), constraint: R610, expected: { kind: "EXACT", count: 0 } },
  { name: "requester with a literal reference", resource: mr({ requester: { reference: "Practitioner/s1" } }), constraint: R610,
    expected: { kind: "EXACT", count: 1 } },
  // A Reference that has an extension only is a form that is not counted. The plan counted it.
  { name: "requester with only an extension", resource: mr({ requester: DAR }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "UNSUPPORTED_REFERENCE_FORM" } },
  // The validator of the type gives the detail of the next five. The plan's general rule for
  // complex types gave NOT_AN_OBJECT, EMPTY_OBJECT and NOT_A_REFERENCE.
  { name: "requester false", resource: mr({ requester: false }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" } },
  { name: "requester 123", resource: mr({ requester: 123 }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" } },
  { name: "requester a string", resource: mr({ requester: "Practitioner/s1" }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" } },
  { name: "requester an empty object", resource: mr({ requester: {} }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" } },
  { name: "requester an object with text only", resource: mr({ requester: { text: "x" } }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" } },
  { name: "_requester beside a complex element", resource: mr({ _requester: { extension: [] } }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "EXTENSION_PAIR_ON_COMPLEX" } },
  { name: "requester in an array", resource: mr({ requester: [{ reference: "Practitioner/s1" }] }), constraint: R610,
    expected: { kind: "INVALID_SHAPE", detail: "ARRAY_FOR_SINGLE" } },
  // FHIR JSON has no empty array. The plan counted it as 0.
  { name: "dosageInstruction an empty array", resource: mr({ dosageInstruction: [] }), constraint: D2,
    expected: { kind: "INVALID_SHAPE", detail: "EMPTY_ARRAY" } },
  { name: "dosageInstruction with two items", resource: mr({ dosageInstruction: [{ text: "a" }, { text: "b" }] }), constraint: D2,
    expected: { kind: "EXACT", count: 2 } },
  { name: "dosageInstruction with a null item", resource: mr({ dosageInstruction: [null] }), constraint: D2,
    expected: { kind: "INVALID_SHAPE", detail: "NULL_IN_ARRAY" } },
  { name: "dosageInstruction not in an array", resource: mr({ dosageInstruction: { text: "a" } }), constraint: D2,
    expected: { kind: "INVALID_SHAPE", detail: "NOT_AN_ARRAY" } },
  { name: "authoredOn with a date", resource: mr({ authoredOn: "2025-06-01" }), constraint: AUTH, expected: { kind: "EXACT", count: 1 } },
  { name: "authoredOn with a word", resource: mr({ authoredOn: "yesterday" }), constraint: AUTH,
    expected: { kind: "INVALID_SHAPE", detail: "BAD_VALUE" } },
  { name: "no authoredOn, with an extension pair", resource: mr({ _authoredOn: DAR }), constraint: AUTH,
    expected: { kind: "EXACT", count: 1 } },
  { name: "no authoredOn, with an empty pair", resource: mr({ _authoredOn: {} }), constraint: AUTH,
    expected: { kind: "INVALID_SHAPE", detail: "BAD_EXTENSION_PAIR" } },
];

test.each(PLAN_CASES)("plan case: $name", ({ resource, constraint, expected }) => {
  expect(observeElement(resource, constraint)).toEqual(expected);
});

test("type mismatch", () => {
  expect(() => observeElement({ resourceType: "Patient" }, R610)).toThrow(expect.objectContaining({ code: "RESOURCE_TYPE_MISMATCH" }));
});

test("not a resource", () => {
  expect(() => observeElement("x", R610)).toThrow(expect.objectContaining({ code: "NOT_A_RESOURCE" }));
});

// The resource must be an object. The top value of JSON text can also be null or an
// array, and neither is one. No test covered the two before the mutation run.
test.each([
  { name: "null", resource: null },
  { name: "an array of resources", resource: [mr({})] },
])("$name is not a resource", ({ resource }) => {
  expect(() => observeElement(resource, R610)).toThrow(expect.objectContaining({ code: "NOT_A_RESOURCE" }));
});

// The resolver shows the message of a CheckInputError to the user. The text is the one that plan
// The work-item case has for a revision that is not a resource of the right type.
test.each([
  { name: "a resource of another type", resource: { resourceType: "Patient" } },
  { name: "a value that is not an object", resource: "x" },
])("the error for $name says which resource the revision must be", ({ resource }) => {
  expect(() => observeElement(resource, R610)).toThrow(CheckInputError);
  expect(() => observeElement(resource, R610)).toThrow(/^Revision must be a MedicationRequest resource\.$/);
});

test("check records intent", () => {
  expect(runTargetedCheck(mr({ intent: "plan" }), R610)).toEqual({ kind: "EXACT", count: 0, intent: "plan" });
});

// Intent is added to an EXACT observation, and only when it is a string. The
// observation is stored and hashed, so a key without a value must not be there either.
test("an intent that is not a string is left out", () => {
  expect(runTargetedCheck(mr({ intent: 5 }), R610)).toStrictEqual({ kind: "EXACT", count: 0 });
});

test("an invalid shape carries no intent", () => {
  expect(runTargetedCheck(mr({ intent: "order", requester: false }), R610)).toStrictEqual({ kind: "INVALID_SHAPE",
    detail: "MALFORMED_REFERENCE" });
});

// The supported Reference is a plain object with a relative literal reference, and with type
// and display at most. The second row checks this rule at the check level.
test.each([
  { name: "a reference and a type", requester: { reference: "Practitioner/synthetic-1", type: "Practitioner" } },
  { name: "a reference and a display", requester: { reference: "Practitioner/synthetic-1", display: "x" } },
  { name: "an id of 64 characters", requester: { reference: `Practitioner/${"a".repeat(64)}` } },
])("a Reference with $name is counted", ({ requester }) => {
  expect(observeElement(mr({ requester }), R610)).toEqual({ kind: "EXACT", count: 1 });
});

// Forms that FHIR has and ContextGuard does not evaluate. F39 and F40 have the
// first two values. The third is a logical reference.
test.each([
  { name: "an identifier only", requester: { identifier: {} } },
  { name: "an extension only", requester: { extension: [false] } },
  { name: "a type and an identifier",
    requester: { type: "Practitioner", identifier: { system: "https://example.org/ids", value: "synthetic-1" } } },
  { name: "an absolute URL", requester: { reference: "https://example.org/Practitioner/s1" } },
])("a Reference with $name is an unsupported form", ({ requester }) => {
  expect(observeElement(mr({ requester }), R610)).toEqual({ kind: "INVALID_SHAPE", detail: "UNSUPPORTED_REFERENCE_FORM" });
});

// Reference is a string with the pattern ^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$. A string
// that only starts like a URL and cannot be parsed as one is not an absolute URL.
// A pattern reads an array of one string as that string, so the second row fails when
// the type of reference is not checked.
// A URL parser drops whitespace at both ends of its input, so a reference that has some is no
// absolute URL as it is written (decided 9 Dec).
test.each([
  { name: "a URL that cannot be parsed", requester: { reference: "https://[broken" } },
  { name: "a space before a URL", requester: { reference: " https://example.org/Practitioner/s1" } },
  { name: "a space after a URL", requester: { reference: "https://example.org/Practitioner/s1 " } },
  { name: "a tab before a URL", requester: { reference: "\thttps://example.org/Practitioner/s1" } },
  { name: "a reference in an array", requester: { reference: ["Practitioner/s1"] } },
  { name: "a key that D-02 does not list", requester: { reference: "Practitioner/synthetic-1", id: "r1" } },
  { name: "a display and no reference", requester: { display: "x" } },
  { name: "a resource type in lower case", requester: { reference: "practitioner/synthetic-1" } },
  { name: "no id after the resource type", requester: { reference: "Practitioner/" } },
  { name: "an id of 65 characters", requester: { reference: `Practitioner/${"a".repeat(65)}` } },
  { name: "a version after the id", requester: { reference: "Practitioner/synthetic-1/_history/2" } },
  { name: "an empty type", requester: { reference: "Practitioner/synthetic-1", type: "" } },
  { name: "an empty display", requester: { reference: "Practitioner/synthetic-1", display: "" } },
])("a Reference with $name is malformed", ({ requester }) => {
  expect(observeElement(mr({ requester }), R610)).toEqual({ kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" });
});

test("a Dosage with text, sequence and patientInstruction is counted", () => {
  const dosageInstruction = [{ text: "a", sequence: 1, patientInstruction: "with food" }];
  expect(observeElement(mr({ dosageInstruction }), D2)).toEqual({ kind: "EXACT", count: 1 });
});

// Every other form of a Dosage is not counted. F41 has the first value.
test.each([
  { name: "an item with another key only", dosageInstruction: [{ garbage: true }] },
  { name: "a second item of another form", dosageInstruction: [{ text: "a" }, { garbage: true }] },
  { name: "an item without text", dosageInstruction: [{ sequence: 1 }] },
  { name: "an empty text", dosageInstruction: [{ text: "" }] },
  { name: "a key that D-02 does not list",
    dosageInstruction: [{ text: "a", timing: { code: { text: "daily" } } }] },
  { name: "a sequence that is not a whole number", dosageInstruction: [{ text: "a", sequence: 1.5 }] },
  { name: "an empty patientInstruction", dosageInstruction: [{ text: "a", patientInstruction: "" }] },
  { name: "an item that is not an object", dosageInstruction: ["a"] },
])("dosageInstruction with $name is an unsupported form", ({ dosageInstruction }) => {
  expect(observeElement(mr({ dosageInstruction }), D2)).toEqual({ kind: "INVALID_SHAPE", detail: "UNSUPPORTED_DOSAGE_FORM" });
});

test("an array element that the resource does not have is counted as 0", () => {
  expect(observeElement(mr({}), D2)).toEqual({ kind: "EXACT", count: 0 });
});

// An element that repeats in the base resource is an array, also where a profile limits it
// to 0..1. The count does not depend on max, which only relate compares.
const DOSAGE_LIMITED_TO_ONE: ElementConstraint = { kind: "ELEMENT", profileCanonical: "t",
  elementId: "MedicationRequest.dosageInstruction", min: 0, max: 1, representation: "ARRAY", valueKind: "complex",
  allowedTypes: ["Dosage"] };

test("F42: one item of an array element that is limited to 0..1 entails the rule", () => {
  const proven = runTargetedCheck(mr({ dosageInstruction: [{ text: "a" }] }), DOSAGE_LIMITED_TO_ONE);
  expect(relate(proven, DOSAGE_LIMITED_TO_ONE)).toBe("ENTAILS");
});

test("F43: two items of an array element that is limited to 0..1 are disjoint from the rule", () => {
  const proven = runTargetedCheck(mr({ dosageInstruction: [{ text: "a" }, { text: "b" }] }), DOSAGE_LIMITED_TO_ONE);
  expect(relate(proven, DOSAGE_LIMITED_TO_ONE)).toBe("DISJOINT");
});

// Only Reference and Dosage have a validator. resolveConstraint gives no ELEMENT constraint
// for another complex type, so the test makes one.
const CATEGORY: ElementConstraint = { kind: "ELEMENT", profileCanonical: "t", elementId: "MedicationRequest.category",
  min: 0, max: "*", representation: "ARRAY", valueKind: "complex", allowedTypes: ["CodeableConcept"] };

test("a value of a complex type without a validator is not counted", () => {
  expect(observeElement(mr({ category: [{ text: "x" }] }), CATEGORY)).toEqual({ kind: "INVALID_SHAPE", detail: "TYPE_NOT_SUPPORTED" });
});

// A type that the engine cannot validate is refused before the data is
// read, so that it never gets a count, not even 0. The second row has another fault in its data.
test.each<{ name: string; resource: unknown }>([
  { name: "no such element in the resource", resource: mr({}) },
  { name: "a pair beside the element", resource: mr({ _category: { id: "x" } }) },
])("a complex type without a validator is refused with $name", ({ resource }) => {
  expect(observeElement(resource, CATEGORY)).toEqual({ kind: "INVALID_SHAPE", detail: "TYPE_NOT_SUPPORTED" });
});

// Every primitive type that the plan lists, with a value of that type. false and 0
// are values too.
test.each<{ type: string; value: unknown }>([
  { type: "date", value: "2025" },
  { type: "dateTime", value: "2025-06-01T10:30+07:00" },
  { type: "instant", value: "2025-06-01T10:30:00.123Z" },
  { type: "string", value: "a" },
  { type: "code", value: "active" },
  { type: "uri", value: "urn:example:synthetic" },
  { type: "url", value: "https://example.org/a" },
  { type: "canonical", value: "https://example.org/fhir/PlanDefinition/synthetic|1.0" },
  { type: "id", value: "synthetic-1" },
  { type: "markdown", value: "**a**" },
  { type: "boolean", value: false },
  { type: "integer", value: 0 },
  { type: "positiveInt", value: 1 },
  { type: "unsignedInt", value: 0 },
  { type: "decimal", value: 0.5 },
])("a value of type $type is counted", ({ type, value }) => {
  expect(observeElement(mr({ value }), primitive(type))).toEqual({ kind: "EXACT", count: 1 });
});

test.each<{ type: string; what: string; value: unknown }>([
  { type: "date", what: "a month of one digit", value: "2025-6-1" },
  { type: "dateTime", what: "a time without a zone", value: "2025-06-01T10:30:00" },
  { type: "instant", what: "a number", value: 20250601 },
  { type: "string", what: "an empty string", value: "" },
  { type: "code", what: "a number", value: 5 },
  { type: "boolean", what: "the string true", value: "true" },
  { type: "integer", what: "a fraction", value: 1.5 },
  { type: "positiveInt", what: "a number above the safe integers", value: 2 ** 53 },
  { type: "unsignedInt", what: "a string of digits", value: "1" },
  { type: "decimal", what: "a string of digits", value: "0.5" },
  { type: "decimal", what: "Infinity", value: Number.POSITIVE_INFINITY },
])("$what is a bad value for $type", ({ type, value }) => {
  expect(observeElement(mr({ value }), primitive(type))).toEqual({ kind: "INVALID_SHAPE", detail: "BAD_VALUE" });
});

test("a value of a primitive type that the plan does not list is not counted", () => {
  expect(observeElement(mr({ value: "AAAA" }), primitive("base64Binary"))).toEqual({ kind: "INVALID_SHAPE",
    detail: "UNSUPPORTED_PRIMITIVE_TYPE" });
});

// The same for a primitive type. The first three rows are the cases
// that the decision names, and the last two have another fault in their data.
const BINARY = primitive("base64Binary");
const BINARIES: ElementConstraint = { ...BINARY, max: "*", representation: "ARRAY" };

test.each<{ name: string; resource: unknown; constraint: ElementConstraint }>([
  { name: "a pair and no value", resource: mr({ _value: { id: "x" } }), constraint: BINARY },
  { name: "pairs in an array and no values", resource: mr({ _value: [{ id: "x" }] }), constraint: BINARIES },
  { name: "no such element in the resource", resource: mr({}), constraint: BINARY },
  { name: "a value in an array", resource: mr({ value: ["AAAA"] }), constraint: BINARY },
  { name: "null for both value and pair", resource: mr({ value: null, _value: null }), constraint: BINARY },
])("a primitive type that the plan does not list is refused with $name", ({ resource, constraint }) => {
  expect(observeElement(resource, constraint)).toEqual({ kind: "INVALID_SHAPE", detail: "UNSUPPORTED_PRIMITIVE_TYPE" });
});

// A position is there when its value or its extension pair is valid, and the pair is
// valid with a non-empty extension list or with an id. A value or a pair that is given and wrong
// makes the shape invalid, whatever the other one is. One null with no partner is counted as
// absent, as the plan does for a complex value. A value and a pair that are both null are
// NULL_PAIR, as the plan says for one position.
test.each<{ name: string; resource: unknown; expected: Observation }>([
  { name: "no value and no pair", resource: mr({}), expected: { kind: "EXACT", count: 0 } },
  { name: "a null value", resource: mr({ authoredOn: null }), expected: { kind: "EXACT", count: 0 } },
  { name: "a null pair and no value", resource: mr({ _authoredOn: null }), expected: { kind: "EXACT", count: 0 } },
  { name: "null for both value and pair", resource: mr({ authoredOn: null, _authoredOn: null }),
    expected: { kind: "INVALID_SHAPE", detail: "NULL_PAIR" } },
  { name: "a pair that has an id", resource: mr({ _authoredOn: { id: "a1" } }), expected: { kind: "EXACT", count: 1 } },
  { name: "a pair with an empty extension list", resource: mr({ _authoredOn: { extension: [] } }),
    expected: { kind: "INVALID_SHAPE", detail: "BAD_EXTENSION_PAIR" } },
  { name: "a value and a pair", resource: mr({ authoredOn: "2025-06-01", _authoredOn: DAR }), expected: { kind: "EXACT", count: 1 } },
  { name: "a value beside a bad pair", resource: mr({ authoredOn: "2025-06-01", _authoredOn: {} }),
    expected: { kind: "INVALID_SHAPE", detail: "BAD_EXTENSION_PAIR" } },
  { name: "a bad value beside a pair", resource: mr({ authoredOn: "yesterday", _authoredOn: DAR }),
    expected: { kind: "INVALID_SHAPE", detail: "BAD_VALUE" } },
  { name: "a value in an array", resource: mr({ authoredOn: ["2025-06-01"] }),
    expected: { kind: "INVALID_SHAPE", detail: "ARRAY_FOR_SINGLE" } },
])("authoredOn with $name", ({ resource, expected }) => {
  expect(observeElement(resource, AUTH)).toEqual(expected);
});

// In an array of primitives the value and the pair of one position are at the same
// index of the two arrays, and null fills the place of the one that is absent.
test.each<{ name: string; resource: unknown; expected: Observation }>([
  { name: "two values", resource: mr({ instantiatesUri: [PROTOCOL_A, PROTOCOL_B] }), expected: { kind: "EXACT", count: 2 } },
  { name: "a null value with a pair in its place",
    resource: mr({ instantiatesUri: [PROTOCOL_A, null], _instantiatesUri: [null, DAR] }), expected: { kind: "EXACT", count: 2 } },
  { name: "pairs and no values", resource: mr({ _instantiatesUri: [DAR] }), expected: { kind: "EXACT", count: 1 } },
  { name: "a null value without a pair", resource: mr({ instantiatesUri: [PROTOCOL_A, null] }),
    expected: { kind: "INVALID_SHAPE", detail: "NULL_PAIR" } },
  { name: "null for both value and pair",
    resource: mr({ instantiatesUri: [PROTOCOL_A, null], _instantiatesUri: [null, null] }),
    expected: { kind: "INVALID_SHAPE", detail: "NULL_PAIR" } },
  { name: "null in place of both arrays", resource: mr({ instantiatesUri: null, _instantiatesUri: null }),
    expected: { kind: "INVALID_SHAPE", detail: "NULL_PAIR" } },
  { name: "a bad value", resource: mr({ instantiatesUri: [PROTOCOL_A, ""] }), expected: { kind: "INVALID_SHAPE", detail: "BAD_VALUE" } },
  { name: "a bad pair", resource: mr({ instantiatesUri: [PROTOCOL_A], _instantiatesUri: [{}] }),
    expected: { kind: "INVALID_SHAPE", detail: "BAD_EXTENSION_PAIR" } },
  { name: "a value that is not in an array", resource: mr({ instantiatesUri: PROTOCOL_A }),
    expected: { kind: "INVALID_SHAPE", detail: "NOT_AN_ARRAY" } },
  { name: "an empty array", resource: mr({ instantiatesUri: [] }), expected: { kind: "INVALID_SHAPE", detail: "EMPTY_ARRAY" } },
  { name: "an empty array of pairs", resource: mr({ instantiatesUri: [PROTOCOL_A], _instantiatesUri: [] }),
    expected: { kind: "INVALID_SHAPE", detail: "EMPTY_ARRAY" } },
  { name: "pairs that are not in an array", resource: mr({ instantiatesUri: [PROTOCOL_A], _instantiatesUri: DAR }),
    expected: { kind: "INVALID_SHAPE", detail: "BAD_EXTENSION_PAIR" } },
])("instantiatesUri with $name", ({ resource, expected }) => {
  expect(observeElement(resource, URIS)).toEqual(expected);
});

// The same JSON rule applies to primitive elements. No test failed when the mutation run took the
// JSON form of a primitive from max.
test("an array of primitives that is limited to 0..1 is still read as an array", () => {
  expect(observeElement(mr({ instantiatesUri: [PROTOCOL_A, PROTOCOL_B] }), { ...URIS, max: 1 })).toEqual({ kind: "EXACT", count: 2 });
});
