import { expect, test, vi } from "vitest";

import { hashJson } from "../../src/engine/canonical";
import { constraintHash, isRootLevel, resolveConstraint } from "../../src/engine/constraint";
import { recognizeInvariant } from "../../src/engine/registry";
import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "../../src/engine/registry-data";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { SpecSnapshot } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withAddedConstraint, withChangedConstraint, withElementFields } from "../helpers/raw-definition";
import type { RawDefinition } from "../helpers/raw-definition";

const US_CORE_MR = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";
const SYN = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";
const REQ = "MedicationRequest.requester";
const DOSAGE = "MedicationRequest.dosageInstruction";
const COND = { invariantKey: "us-core-21", field: "intent",
  values: ["order", "original-order", "reflex-order", "filler-order", "instance-order"],
  validValues: ["proposal", "plan", "order", "original-order", "reflex-order", "filler-order", "instance-order", "option"] };
// The expression of us-core-21 in the bundled 6.1.0 profile, as the command, Step 3
// prints it. It has no space between 'reflex-order' and or.
const US_CORE_21_EXPRESSION =
  "(intent='order' or intent='original-order' or intent='reflex-order'or intent='filler-order' or intent='instance-order') implies requester.exists()";
// An error invariant that is not registered and names requester.
const NAMES_REQUESTER = { key: "cg-x", severity: "error", human: "h", expression: "requester.exists() or status = 'draft'" };

const s311 = normalizeSnapshot(raw311);
const s610 = normalizeSnapshot(raw610);
const v1 = normalizeSnapshot(syntheticV1);
const v2 = normalizeSnapshot(syntheticV2);

function withExpression(definition: RawDefinition, key: string, change: (expression: string) => string): SpecSnapshot {
  return normalizeSnapshot(withChangedConstraint(definition, key, (constraint) => ({
    ...constraint,
    expression: typeof constraint.expression === "string" ? change(constraint.expression) : constraint.expression,
  })));
}

function withSeverity(definition: RawDefinition, key: string, severity: string): SpecSnapshot {
  return normalizeSnapshot(withChangedConstraint(definition, key, (constraint) => ({ ...constraint, severity })));
}

function withCondition(definition: RawDefinition, elementId: string, keys: string[]): SpecSnapshot {
  return normalizeSnapshot(withElementFields(definition, elementId, { condition: keys }));
}

function withTypes(definition: RawDefinition, elementId: string, codes: string[]): SpecSnapshot {
  return normalizeSnapshot(withElementFields(definition, elementId, { type: codes.map((code) => ({ code })) }));
}

function withCardinality(definition: RawDefinition, elementId: string, min: number, max: string): SpecSnapshot {
  return normalizeSnapshot(withElementFields(definition, elementId, { min, max }));
}

function withCanonical(definition: RawDefinition, url: string): SpecSnapshot {
  return normalizeSnapshot({ ...definition, url });
}

// These two tests call resolveConstraint on the real profiles. The schema adds
// representation, which the registry sets and resolveConstraint copies.
test("3.1.1 requester is unconditional 1..1", () => {
  expect(resolveConstraint(s311, REQ)).toStrictEqual({ kind: "ELEMENT", profileCanonical: US_CORE_MR, elementId: REQ,
    min: 1, max: 1, representation: "SINGLE", valueKind: "complex", allowedTypes: ["Reference"] });
});

test("6.1.0 requester is 0..1 with us-core-21", () => {
  expect(resolveConstraint(s610, REQ)).toStrictEqual({ kind: "ELEMENT", profileCanonical: US_CORE_MR, elementId: REQ,
    min: 0, max: 1, representation: "SINGLE", valueKind: "complex", allowedTypes: ["Reference"], conditional: COND });
});

test("synthetic dosageInstruction resolves in both versions", () => {
  expect(resolveConstraint(v1, DOSAGE)).toStrictEqual({ kind: "ELEMENT", profileCanonical: SYN, elementId: DOSAGE,
    min: 0, max: "*", representation: "ARRAY", valueKind: "complex", allowedTypes: ["Dosage"] });
  expect(resolveConstraint(v2, DOSAGE)).toMatchObject({ kind: "ELEMENT", min: 1, max: "*" });
});

// The JSON form follows the base element, so a profile that limits dosageInstruction to 0..1
// still gets an array.
test("dosageInstruction limited to 0..1 keeps representation ARRAY", () => {
  expect(resolveConstraint(withCardinality(syntheticV1, DOSAGE, 0, "1"), DOSAGE)).toMatchObject({ kind: "ELEMENT",
    min: 0, max: 1, representation: "ARRAY" });
});

test.each([
  { name: "tidied expression", detail: "UNRECOGNIZED_INVARIANT:us-core-21",
    spec: withExpression(raw610, "us-core-21", (expression) => expression.replace("'reflex-order'or", "'reflex-order' or")) },
  { name: "severity downgraded to warning", detail: "UNRECOGNIZED_INVARIANT:us-core-21",
    spec: withSeverity(raw610, "us-core-21", "warning") },
  { name: "invariant unlinked from requester", detail: "INVARIANT_NOT_LINKED:us-core-21", spec: withCondition(raw610, REQ, []) },
  { name: "requester type changed", detail: "TYPE_MISMATCH", spec: withTypes(raw610, REQ, ["CodeableConcept"]) },
  { name: "conditional with max 0", detail: "EMPTY_EFFECTIVE_CONSTRAINT", spec: withCardinality(raw610, REQ, 0, "0") },
  { name: "profile copied under another canonical", detail: "NOT_IN_REGISTRY",
    spec: withCanonical(raw610, "https://example.org/fhir/StructureDefinition/copy") },
  // The invariant must belong to the registered element alone.
  { name: "us-core-21 also defined on intent", detail: "UNRECOGNIZED_INVARIANT:us-core-21",
    spec: normalizeSnapshot(withAddedConstraint(raw610, "MedicationRequest.intent",
      { key: "us-core-21", severity: "error", human: "h", expression: US_CORE_21_EXPRESSION })) },
  // A condition key that the claim does not list.
  { name: "requester with a condition that the registry does not list", detail: "UNRECOGNIZED_INVARIANT:ele-1",
    spec: withCondition(raw610, REQ, ["us-core-21", "ele-1"]) },

  { name: "requester sliced", detail: "SLICED_ELEMENT",
    spec: normalizeSnapshot(withElementFields(raw610, REQ, { slicing: { rules: "open" } })) },
])("$name → UNSUPPORTED $detail", ({ spec, detail }) => {
  expect(resolveConstraint(spec, REQ)).toMatchObject({ kind: "UNSUPPORTED", detail });
});

test.each([
  ["MedicationRequest.nope", "ELEMENT_NOT_IN_SPEC"],
  ["MedicationRequest.dosageInstruction.text", "NOT_IN_REGISTRY"],
  ["MedicationRequest.category:us-core", "NOT_IN_REGISTRY"],
  ["MedicationRequest.category", "NOT_IN_REGISTRY"],
  ["MedicationRequest.medication[x]", "NOT_IN_REGISTRY"],
  ["MedicationRequest.authoredOn", "NOT_IN_REGISTRY"],
])("%s → %s", (elementId, detail) => {
  expect(resolveConstraint(s610, elementId)).toMatchObject({ kind: "UNSUPPORTED", detail });
});

// A definition is supported only as a constraint on an R4 resource whose type is the first
// segment of the element id. 4.3.0 is R4B, which a check for "4." would let through.
test.each([
  { name: "kind is not resource", fields: { kind: "logical" } },
  { name: "derivation is not constraint", fields: { derivation: "specialization" } },
  { name: "fhirVersion does not start with 4.0.", fields: { fhirVersion: "4.3.0" } },
  { name: "type is not the first segment of the element id", fields: { type: "Observation" } },
])("a definition whose $name → UNSUPPORTED SPEC_NOT_SUPPORTED", ({ fields }) => {
  const spec = normalizeSnapshot({ ...raw610, ...fields });
  expect(resolveConstraint(spec, REQ)).toMatchObject({ kind: "UNSUPPORTED", detail: "SPEC_NOT_SUPPORTED" });
});

// The invariant can be on any element of the snapshot.
test.each([
  { name: "on the root element", elementId: "MedicationRequest" },
  { name: "on another element", elementId: "MedicationRequest.status" },
])("an unregistered error invariant $name that names requester → UNSUPPORTED", ({ elementId }) => {
  const spec = normalizeSnapshot(withAddedConstraint(raw610, elementId, NAMES_REQUESTER));
  expect(resolveConstraint(spec, REQ)).toMatchObject({ kind: "UNSUPPORTED", detail: "UNRECOGNIZED_INVARIANT:cg-x" });
});

// Only an error invariant counts, and only when it names the element as a whole word.
test.each([
  { name: "a warning invariant that names requester", constraint: { ...NAMES_REQUESTER, severity: "warning" } },
  { name: "an error invariant that names requesterType", constraint: { ...NAMES_REQUESTER, expression: "requesterType.exists()" } },
])("$name leaves requester an ELEMENT", ({ constraint }) => {
  const spec = normalizeSnapshot(withAddedConstraint(raw610, "MedicationRequest", constraint));
  expect(resolveConstraint(spec, REQ)).toMatchObject({ kind: "ELEMENT", min: 0, max: 1, conditional: COND });
});

test("bundled us-core-21 is recognized", () => {
  const recognized = s610.invariants
    .filter((invariant) => invariant.key === "us-core-21")
    .map((invariant) => recognizeInvariant(invariant, US_CORE_MR));
  expect(recognized).toMatchObject([{ profileCanonical: US_CORE_MR, key: "us-core-21", severity: "error",
    ownerElementId: "MedicationRequest", appliesTo: REQ, rule: COND }]);
});

test("us-core-21 is not recognized for another profile", () => {
  const recognized = s610.invariants
    .filter((invariant) => invariant.key === "us-core-21")
    .map((invariant) => recognizeInvariant(invariant, "https://example.org/fhir/StructureDefinition/copy"));
  expect(recognized).toEqual([undefined]);
});

test("isRootLevel is true for exactly one dot and no colon", () => {
  expect(["MedicationRequest.requester", "MedicationRequest", "MedicationRequest.dosageInstruction.text",
    "MedicationRequest.category:us-core"].map(isRootLevel)).toEqual([true, false, false, false]);
});

test("constraint hashes differ across versions and are stable", () => {
  const a = constraintHash(resolveConstraint(s311, REQ));
  expect(a).not.toBe(constraintHash(resolveConstraint(s610, REQ)));
  expect(a).toBe(constraintHash(resolveConstraint(s311, REQ)));
  expect(a).toBe(hashJson(resolveConstraint(s311, REQ)));
});

function unfrozenPaths(value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const unfrozenInside = Object.entries(value).flatMap(([key, inner]) => unfrozenPaths(inner, `${path}.${key}`));
  return Object.isFrozen(value) ? unfrozenInside : [path, ...unfrozenInside];
}

// The process shares one registry and every constraint hash is made from it, so no caller may be
// able to change an entry or an array inside one.
test("the registry is frozen, with every entry and every array inside it", () => {
  expect([
    ...unfrozenPaths(SUPPORTED_INVARIANTS, "SUPPORTED_INVARIANTS"),
    ...unfrozenPaths(SUPPORTED_CLAIMS, "SUPPORTED_CLAIMS"),
  ]).toEqual([]);
});

// The types reject sort() on these arrays. This stands for a caller that got around the types.
function sortInPlace(value: unknown): void {
  if (Array.isArray(value)) {
    value.sort();
  }
}

// Sorting validValues for display would change the hash of every later constraint, so stored
// evidence would stop matching. The modules are loaded again for this test, so that a registry that
// can be changed does not reach the other tests.
test("a caller that sorts the valid values of a recognized invariant cannot change the constraint hash", async () => {
  vi.resetModules();
  const isolatedRegistry = await import("../../src/engine/registry");
  const isolatedConstraint = await import("../../src/engine/constraint");
  const hashBefore = isolatedConstraint.constraintHash(isolatedConstraint.resolveConstraint(s610, REQ));
  const recognized = s610.invariants
    .filter((invariant) => invariant.key === "us-core-21")
    .map((invariant) => isolatedRegistry.recognizeInvariant(invariant, US_CORE_MR));

  expect(() => {
    sortInPlace(recognized[0]?.rule.validValues);
  }).toThrow(TypeError);
  expect(isolatedConstraint.constraintHash(isolatedConstraint.resolveConstraint(s610, REQ))).toBe(hashBefore);
});
