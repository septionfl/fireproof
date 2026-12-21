import { expect, test } from "vitest";

import { baseMaxByElementId, findTighteningCandidates } from "../../scripts/find-tightening";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { SpecSnapshot } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withElementFields } from "../helpers/raw-definition";
import type { RawElement } from "../helpers/raw-definition";

const SYN = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";
const US_CORE = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";
const DOSAGE = "MedicationRequest.dosageInstruction";

const v1 = normalizeSnapshot(syntheticV1);
const v2 = normalizeSnapshot(syntheticV2);
const s311 = normalizeSnapshot(raw311);
const s610 = normalizeSnapshot(raw610);

test("synthetic tightening is a candidate", () => {
  expect(findTighteningCandidates([{ source: v1, target: v2 }])).toEqual([
    { profileCanonical: SYN, elementId: DOSAGE, types: ["Dosage"], from: { min: 0, max: "*" }, to: { min: 1, max: "*" } },
  ]);
});

test("relaxation is not", () => {
  expect(findTighteningCandidates([{ source: v2, target: v1 }])).toEqual([]);
});

test("requester relaxation in US Core is not", () => {
  const elementIds = findTighteningCandidates([{ source: s311, target: s610 }]).map((candidate) => candidate.elementId);
  expect(elementIds).not.toContain("MedicationRequest.requester");
});

// The synthetic pair, where dosageInstruction is 0..* in v1 and 1..* in v2, with other fields on
// that element in the source and in the target.
function syntheticPair(sourceFields: RawElement, targetFields: RawElement): { source: SpecSnapshot; target: SpecSnapshot } {
  return {
    source: normalizeSnapshot(withElementFields(syntheticV1, DOSAGE, sourceFields)),
    target: normalizeSnapshot(withElementFields(syntheticV2, DOSAGE, targetFields)),
  };
}

const SLICING = { slicing: { rules: "open" } };
const CONDITION = { condition: ["syn-1"] };
const TWO_KINDS = { type: [{ code: "string" }, { code: "Dosage" }] };
const NESTED = { id: "MedicationRequest.dosageInstruction.text" };
const CHOICE = { id: "MedicationRequest.dosage[x]" };

// One row for each rule that the three tests above do not reach. Every row is the synthetic
// tightening with one thing changed, and that thing alone keeps it out.
test.each([
  { name: "a target min that stays 0", pair: syntheticPair({}, { min: 0, max: "1" }) },
  { name: "a source min that is 1 already", pair: syntheticPair({ min: 1 }, { min: 2 }) },
  { name: "a max that rises with the min", pair: syntheticPair({ max: "1" }, {}) },
  { name: "an element below the root level", pair: syntheticPair(NESTED, NESTED) },
  { name: "a choice element", pair: syntheticPair(CHOICE, CHOICE) },
  { name: "slicing in the source", pair: syntheticPair(SLICING, {}) },
  { name: "slicing in the target", pair: syntheticPair({}, SLICING) },
  { name: "no type at all", pair: syntheticPair({ type: [] }, { type: [] }) },
  { name: "another type in the target", pair: syntheticPair({}, { type: [{ code: "Timing" }] }) },
  { name: "a primitive type beside a complex one", pair: syntheticPair(TWO_KINDS, TWO_KINDS) },
  { name: "a condition in the source", pair: syntheticPair(CONDITION, {}) },
  { name: "a condition in the target", pair: syntheticPair({}, CONDITION) },
])("a tightening with $name is not a candidate", ({ pair }) => {
  expect(findTighteningCandidates([pair])).toEqual([]);
});

// The candidates are ordered by canonical, then by element id. The bundled 3.1.1 profile has
// encounter and priority as 0..1, and each target here makes one of them required.
test("candidates are ordered by canonical, then by element id", () => {
  const withRequired = (elementId: string): SpecSnapshot => normalizeSnapshot(withElementFields(raw311, elementId, { min: 1 }));
  const optionalToRequired = { from: { min: 0, max: 1 }, to: { min: 1, max: 1 } };
  const candidates = findTighteningCandidates([
    { source: v1, target: v2 },
    { source: s311, target: withRequired("MedicationRequest.priority") },
    { source: s311, target: withRequired("MedicationRequest.encounter") },
  ]);
  expect(candidates).toEqual([
    { profileCanonical: US_CORE, elementId: "MedicationRequest.encounter", types: ["Reference"], ...optionalToRequired },
    { profileCanonical: US_CORE, elementId: "MedicationRequest.priority", types: ["code"], ...optionalToRequired },
    { profileCanonical: SYN, elementId: DOSAGE, types: ["Dosage"], from: { min: 0, max: "*" }, to: { min: 1, max: "*" } },
  ]);
});

// The types of the two versions are compared as the registry compares them (resolveConstraint),
// sorted first, so their order does not matter.
test("the same types in another order are still a candidate", () => {
  const pair = syntheticPair({ type: [{ code: "Dosage" }, { code: "Timing" }] }, { type: [{ code: "Timing" }, { code: "Dosage" }] });
  expect(findTighteningCandidates([pair])).toEqual([
    { profileCanonical: SYN, elementId: DOSAGE, types: ["Timing", "Dosage"], from: { min: 0, max: "*" }, to: { min: 1, max: "*" } },
  ]);
});

// base.max is read element by element, so one element that has no readable base.max does not hide
// the value of the others.
test("an element without a readable base.max leaves the other elements readable", () => {
  const definition = {
    snapshot: {
      element: [
        { id: "MedicationRequest.priority", base: { max: "1" } },
        { id: "MedicationRequest.note", base: { max: 5 } },
        { id: "MedicationRequest.intent" },
        { id: "MedicationRequest.dosageInstruction", base: { max: "*" } },
      ],
    },
  };
  expect(baseMaxByElementId(definition)).toEqual(
    new Map([
      ["MedicationRequest.priority", "1"],
      ["MedicationRequest.dosageInstruction", "*"],
    ]),
  );
});
