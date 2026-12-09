import { expect, test } from "vitest";

import { runTargetedCheck } from "../../src/engine/check";
import { relate } from "../../src/engine/relate";
import type { Relation } from "../../src/engine/relate";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { ElementConstraint } from "../../src/engine/types";
import { CASE_T } from "../../src/sample/case-t";
import { elementConstraint } from "../helpers/sample-constraints";

const SYN = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";

// The constraints of the Case T element in the source and in the
// target specification, which the plan calls S and T. elementConstraint throws unless the
// constraint has kind ELEMENT.
const SOURCE = elementConstraint(CASE_T.source.structureDefinition, CASE_T.elementId);
const TARGET = elementConstraint(CASE_T.target.structureDefinition, CASE_T.elementId);

// Step 6 decision of 9 Dec (docs/CASE_T.md): no published tightening passes the filter, so Case T
// is the synthetic pair. The one-liner and the source URLs are the project owner's, word for word.
test("Case T is the labelled synthetic case", () => {
  expect(CASE_T).toMatchObject({
    mode: "SYNTHETIC",
    source: { sourceUrl: "synthetic" },
    target: { sourceUrl: "synthetic" },
    elementId: "MedicationRequest.dosageInstruction",
    oneLiner: "Synthetic specification 2.0.0 makes dosage instructions required: every medication request must now include at least one.",
  });
});

// The one-liner names version 2.0.0, so the target has to be that version.
test("the pair is versions 1.0.0 and 2.0.0 of the synthetic profile", () => {
  const source = normalizeSnapshot(CASE_T.source.structureDefinition);
  const target = normalizeSnapshot(CASE_T.target.structureDefinition);
  expect([source.canonical, source.version]).toEqual([SYN, "1.0.0"]);
  expect([target.canonical, target.version]).toEqual([SYN, "2.0.0"]);
});

test("the element is optional in the source and required in the target, without a condition", () => {
  expect(SOURCE.min).toBe(0);
  expect(TARGET.min).toBeGreaterThanOrEqual(1);
  expect(SOURCE.conditional).toBeUndefined();
  expect(TARGET.conditional).toBeUndefined();
});

// The first two rows are the proof that the upgrade causes the failure, and
// that the artifact did not fail before it.
test.each<{ name: string; artifact: unknown; constraint: ElementConstraint; relation: Relation }>([
  { name: "artifactMissing vs source", artifact: CASE_T.artifactMissing, constraint: SOURCE, relation: "ENTAILS" },
  { name: "artifactMissing vs target", artifact: CASE_T.artifactMissing, constraint: TARGET, relation: "DISJOINT" },
  { name: "artifactFixed vs source", artifact: CASE_T.artifactFixed, constraint: SOURCE, relation: "ENTAILS" },
  { name: "artifactFixed vs target", artifact: CASE_T.artifactFixed, constraint: TARGET, relation: "ENTAILS" },
])("$name is $relation", ({ artifact, constraint, relation }) => {
  expect(relate(runTargetedCheck(artifact, constraint), constraint)).toBe(relation);
});

// Id case-t and the reference Patient/synthetic-1. The other fields are the
// ones the plan gives every artifact of the sample bundle.
const MISSING = {
  resourceType: "MedicationRequest",
  id: "case-t",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
};

test("artifactMissing is a synthetic MedicationRequest without the element", () => {
  expect(CASE_T.artifactMissing).toEqual(MISSING);
});

test("artifactFixed is the same resource with one synthetic dosage instruction", () => {
  expect(CASE_T.artifactFixed).toEqual({ ...MISSING, dosageInstruction: [{ text: "Synthetic: once daily" }] });
});
