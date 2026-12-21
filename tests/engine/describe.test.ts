import { expect, test } from "vitest";

import { describeConstraint, describeProven } from "../../src/engine/explain";
import type { Constraint, Proven } from "../../src/engine/types";
import { D1, D2, R311, R610 } from "../helpers/sample-constraints";

test.each<{ name: string; constraint: Constraint; text: string }>([
  { name: "requester in US Core 3.1.1", constraint: R311, text: "1..1" },
  { name: "dosageInstruction in the synthetic 1.0.0", constraint: D1, text: "0..*" },
  { name: "dosageInstruction in the synthetic 2.0.0", constraint: D2, text: "1..*" },
  {
    name: "requester in US Core 6.1.0, with us-core-21",
    constraint: R610,
    text: "0..1; required when intent is one of: order, original-order, reflex-order, filler-order, instance-order (us-core-21)",
  },
  {
    name: "a rule that is not evaluated",
    constraint: { kind: "UNSUPPORTED", profileCanonical: R610.profileCanonical, elementId: "MedicationRequest.medication[x]", detail: "choice element" },
    text: "Not evaluated: choice element",
  },
])("describeConstraint gives the text of $name", ({ constraint, text }) => {
  expect(describeConstraint(constraint)).toBe(text);
});

test.each<{ name: string; proven: Proven; text: string }>([
  { name: "an exact count without an intent", proven: { kind: "EXACT", count: 1 }, text: "Observed count 1, intent missing or not a FHIR code" },
  { name: "an exact count with the intent order", proven: { kind: "EXACT", count: 0, intent: "order" }, text: "Observed count 0, intent order" },
  { name: "an exact count with the intent plan", proven: { kind: "EXACT", count: 1, intent: "plan" }, text: "Observed count 1, intent plan" },
  {
    name: "an exact count with an intent that is no FHIR code",
    proven: { kind: "EXACT", count: 0, intent: "synthetic-unlisted-code" },
    text: "Observed count 0, intent missing or not a FHIR code",
  },
  { name: "an interval", proven: { kind: "INTERVAL", min: 1, max: "*" }, text: "Proven range 1..*" },
  { name: "a shape that cannot be read", proven: { kind: "INVALID_SHAPE", detail: "requester is an array" }, text: "Unreadable value shape" },
])("describeProven gives the text of $name", ({ proven, text }) => {
  expect(describeProven(proven)).toBe(text);
});
