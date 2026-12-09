import { expect, test } from "vitest";

import { diffSnapshots, IncomparableSpecsError } from "../../src/engine/diff";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { Card, ElementDef, SpecSnapshot } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withAddedConstraint, withChangedConstraint, withConstraintCopied, withElementFields, withoutElement } from "../helpers/raw-definition";
import type { RawDefinition } from "../helpers/raw-definition";

const ROOT = "MedicationRequest";
const REQ = "MedicationRequest.requester";
const DOSAGE = "MedicationRequest.dosageInstruction";
const INTENT = "MedicationRequest.intent";

const s311 = normalizeSnapshot(raw311);
const s610 = normalizeSnapshot(raw610);
const v1 = normalizeSnapshot(syntheticV1);
const v2 = normalizeSnapshot(syntheticV2);

// withCard and withField change the raw JSON and normalize it again.
function withCard(definition: RawDefinition, card: Card): SpecSnapshot {
  return normalizeSnapshot(withElementFields(definition, DOSAGE, { min: card.min, max: String(card.max) }));
}

function withField(definition: RawDefinition, elementId: string, field: string, value: unknown): SpecSnapshot {
  return normalizeSnapshot(withElementFields(definition, elementId, { [field]: value }));
}

function withInvariantField(definition: RawDefinition, key: string, field: string, value: string): SpecSnapshot {
  return normalizeSnapshot(withChangedConstraint(definition, key, (constraint) => ({ ...constraint, [field]: value })));
}

function ownersOf(spec: SpecSnapshot, key: string): string[] {
  return spec.invariants.filter((invariant) => invariant.key === key).flatMap((invariant) => invariant.elementIds);
}

test("synthetic pair has exactly one tightening", () => {
  expect(diffSnapshots(v1, v2)).toEqual([{ type: "CARDINALITY_CHANGED", elementId: DOSAGE,
    from: { min: 0, max: "*" }, to: { min: 1, max: "*" }, direction: "TIGHTENED" }]);
});

test("US Core 3.1.1 → 6.1.0 relaxes requester and adds supported us-core-21", () => {
  const changes = diffSnapshots(s311, s610);
  expect(changes).toContainEqual({ type: "CARDINALITY_CHANGED", elementId: REQ,
    from: { min: 1, max: 1 }, to: { min: 0, max: 1 }, direction: "RELAXED" });
  expect(changes).toContainEqual({ type: "INVARIANT_ADDED", key: "us-core-21", elementId: ROOT, supported: true });
  expect(changes).toContainEqual({ type: "CONDITION_CHANGED", elementId: REQ, from: [], to: ["us-core-21"] });
});

// "*" counts as infinite. The first two rows are the plan's. In the
// last two rows both upper bounds are numbers above 1.
const DIRECTION_CASES: { name: string; from: Card; to: Card; direction: string }[] = [
  { name: "1..1 → 0..*", from: { min: 1, max: 1 }, to: { min: 0, max: "*" }, direction: "RELAXED" },
  { name: "0..1 → 1..*", from: { min: 0, max: 1 }, to: { min: 1, max: "*" }, direction: "MIXED" },
  { name: "0..* → 0..1", from: { min: 0, max: "*" }, to: { min: 0, max: 1 }, direction: "TIGHTENED" },
  { name: "1..* → 0..1", from: { min: 1, max: "*" }, to: { min: 0, max: 1 }, direction: "MIXED" },
  { name: "0..2 → 0..3", from: { min: 0, max: 2 }, to: { min: 0, max: 3 }, direction: "RELAXED" },
  { name: "0..3 → 0..2", from: { min: 0, max: 3 }, to: { min: 0, max: 2 }, direction: "TIGHTENED" },
];

test.each(DIRECTION_CASES)("$name is $direction", ({ from, to, direction }) => {
  expect(diffSnapshots(withCard(syntheticV1, from), withCard(syntheticV1, to))).toEqual([
    { type: "CARDINALITY_CHANGED", elementId: DOSAGE, from, to, direction },
  ]);
});

test("semantic field change is reported as unsupported", () => {
  expect(diffSnapshots(v1, withField(syntheticV1, DOSAGE, "mustSupport", true))).toEqual([
    { type: "UNSUPPORTED_FIELD_CHANGED", elementId: DOSAGE },
  ]);
});

// CG-21. Both packages were read for the two cardinalities: 1..1 in 3.1.1 and 0..1 in 6.1.0.
test("published 3.1.1 → 6.1.0 also relaxes authoredOn (real change, not our synthetic one)", () => {
  expect(diffSnapshots(s311, s610)).toContainEqual({ type: "CARDINALITY_CHANGED", elementId: "MedicationRequest.authoredOn",
    from: { min: 1, max: 1 }, to: { min: 0, max: 1 }, direction: "RELAXED" });
});

test("different profiles are incomparable", () => {
  expect(() => diffSnapshots(v1, s610)).toThrow(IncomparableSpecsError);
});

test("a snapshot compared with itself has no change", () => {
  expect(diffSnapshots(s610, s610)).toEqual([]);
});

test("an element that only one snapshot has is reported as added or removed", () => {
  const withoutDosage = normalizeSnapshot(withoutElement(syntheticV1, DOSAGE));
  expect(diffSnapshots(v1, withoutDosage)).toEqual([{ type: "ELEMENT_REMOVED", elementId: DOSAGE }]);
  expect(diffSnapshots(withoutDosage, v1)).toEqual([{ type: "ELEMENT_ADDED", elementId: DOSAGE }]);
});

// Supported is taken from the target invariant, and from the source invariant when
// the target no longer has it.
test("a removed invariant takes supported from the source", () => {
  expect(diffSnapshots(s610, s311)).toContainEqual({ type: "INVARIANT_REMOVED", key: "us-core-21", elementId: ROOT, supported: true });
});

test("an invariant whose expression or severity differs is reported as changed", () => {
  const tidied = withInvariantField(raw610, "us-core-21", "expression", "intent.exists() implies requester.exists()");
  const downgraded = withInvariantField(raw610, "us-core-21", "severity", "warning");
  expect(diffSnapshots(s610, tidied)).toEqual([{ type: "INVARIANT_CHANGED", key: "us-core-21", elementId: ROOT, supported: false }]);
  expect(diffSnapshots(tidied, s610)).toEqual([{ type: "INVARIANT_CHANGED", key: "us-core-21", elementId: ROOT, supported: true }]);
  expect(diffSnapshots(s610, downgraded)).toEqual([{ type: "INVARIANT_CHANGED", key: "us-core-21", elementId: ROOT, supported: false }]);
});

test("an invariant whose human text alone differs is not reported", () => {
  expect(diffSnapshots(s610, withInvariantField(raw610, "us-core-21", "human", "reworded"))).toEqual([]);
});

// Us-core-21 on a second element is no longer the registered invariant, so
// resolveConstraint stops evaluating requester, while expression and severity stay the same.
const usCore21AlsoOnIntent = normalizeSnapshot(withConstraintCopied(raw610, "us-core-21", ROOT, INTENT));

test("an invariant that is no longer supported is reported as changed", () => {
  expect(diffSnapshots(s610, usCore21AlsoOnIntent)).toEqual([{ type: "INVARIANT_CHANGED", key: "us-core-21", elementId: ROOT, supported: false }]);
});

test("an invariant that becomes supported is reported as changed", () => {
  expect(diffSnapshots(usCore21AlsoOnIntent, s610)).toEqual([{ type: "INVARIANT_CHANGED", key: "us-core-21", elementId: ROOT, supported: true }]);
});

// The root of the bundled 6.1.0 profile has no ele-1. With it the invariant has one more owner and
// another first owner, and the registry recognizes it as little as before.
test("an invariant whose owners alone differ, with the same support, is not reported", () => {
  const ele1AlsoOnRoot = normalizeSnapshot(withConstraintCopied(raw610, "ele-1", INTENT, ROOT));
  expect(ownersOf(ele1AlsoOnRoot, "ele-1")).toEqual([ROOT, ...ownersOf(s610, "ele-1")]);
  expect(diffSnapshots(s610, ele1AlsoOnRoot)).toEqual([]);
});

// The condition keys are compared sorted.
test("condition keys in another order are not a change", () => {
  const listed = withField(syntheticV1, DOSAGE, "condition", ["inv-a", "inv-b"]);
  const reordered = withField(syntheticV1, DOSAGE, "condition", ["inv-b", "inv-a"]);
  expect(diffSnapshots(listed, reordered)).toEqual([]);
  expect(diffSnapshots(v1, reordered)).toEqual([{ type: "CONDITION_CHANGED", elementId: DOSAGE, from: [], to: ["inv-a", "inv-b"] }]);
});

test("slicing added to an element is one unsupported change", () => {
  expect(diffSnapshots(v1, withField(syntheticV1, DOSAGE, "slicing", { rules: "open" }))).toEqual([
    { type: "UNSUPPORTED_FIELD_CHANGED", elementId: DOSAGE },
  ]);
});

// Sliced is compared on its own, apart from otherHash.
test("a slicing flag that differs is reported when otherHash is the same", () => {
  const slicedOnly = { ...v1, elements: v1.elements.map((element) => (element.id === DOSAGE ? { ...element, sliced: true } : element)) };
  expect(diffSnapshots(v1, slicedOnly)).toEqual([{ type: "UNSUPPORTED_FIELD_CHANGED", elementId: DOSAGE }]);
});

// The output is ordered by element id, then type, then key.
test("changes are ordered by element id, then type, then key", () => {
  const invariant = (key: string) => ({ key, severity: "error", human: "h", expression: `${key}.exists()` });
  const changed = withElementFields(
    withAddedConstraint(withAddedConstraint(withoutElement(syntheticV1, INTENT), ROOT, invariant("inv-b")), ROOT, invariant("inv-a")),
    DOSAGE,
    { min: 1, condition: ["inv-b"], mustSupport: true },
  );
  expect(diffSnapshots(v1, normalizeSnapshot(changed))).toEqual([
    { type: "INVARIANT_ADDED", key: "inv-a", elementId: ROOT, supported: false },
    { type: "INVARIANT_ADDED", key: "inv-b", elementId: ROOT, supported: false },
    { type: "CARDINALITY_CHANGED", elementId: DOSAGE, from: { min: 0, max: "*" }, to: { min: 1, max: "*" }, direction: "TIGHTENED" },
    { type: "CONDITION_CHANGED", elementId: DOSAGE, from: [], to: ["inv-b"] },
    { type: "UNSUPPORTED_FIELD_CHANGED", elementId: DOSAGE },
    { type: "ELEMENT_REMOVED", elementId: INTENT },
  ]);
});

// A locale-aware comparison (en-US) puts the slice first. The order is by code unit, so that it
// does not depend on the machine.
test("element ids are ordered by code unit, a child before a slice of the same element", () => {
  const added = (id: string): ElementDef => ({ id, min: 0, max: 1, types: [], condition: [], sliced: false, otherHash: "" });
  const target = {
    ...v1,
    elements: [...v1.elements, added("MedicationRequest.category:us-core"), added("MedicationRequest.category.coding")],
  };
  expect(diffSnapshots(v1, target)).toEqual([
    { type: "ELEMENT_ADDED", elementId: "MedicationRequest.category.coding" },
    { type: "ELEMENT_ADDED", elementId: "MedicationRequest.category:us-core" },
  ]);
});
