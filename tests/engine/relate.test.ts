import { expect, test } from "vitest";

import { bounds, relate } from "../../src/engine/relate";
import type { ElementConstraint, Proven } from "../../src/engine/types";
import { D1, D2, R311, R610 } from "../helpers/sample-constraints";

// The plan's table, in the plan's order. R311 is requester 1..1, R610 is
// requester 0..1 with us-core-21, D1 is dosageInstruction 0..* and D2 is 1..*.
const PLAN_CASES: { name: string; proven: Proven; constraint: ElementConstraint; relation: string }[] = [
  { name: "R311: EXACT 1", proven: { kind: "EXACT", count: 1 }, constraint: R311, relation: "ENTAILS" },
  { name: "R311: EXACT 0", proven: { kind: "EXACT", count: 0 }, constraint: R311, relation: "DISJOINT" },
  { name: "R311: EXACT 2", proven: { kind: "EXACT", count: 2 }, constraint: R311, relation: "DISJOINT" },
  { name: "R610: EXACT 1, intent order", proven: { kind: "EXACT", count: 1, intent: "order" }, constraint: R610,
    relation: "ENTAILS" },
  { name: "R610: EXACT 0, intent plan", proven: { kind: "EXACT", count: 0, intent: "plan" }, constraint: R610,
    relation: "ENTAILS" },
  { name: "R610: EXACT 0, intent proposal", proven: { kind: "EXACT", count: 0, intent: "proposal" }, constraint: R610,
    relation: "ENTAILS" },
  { name: "R610: EXACT 0, intent order", proven: { kind: "EXACT", count: 0, intent: "order" }, constraint: R610,
    relation: "DISJOINT" },
  { name: "R610: EXACT 0, no intent", proven: { kind: "EXACT", count: 0 }, constraint: R610, relation: "UNDETERMINED_INTENT" },
  { name: "R610: EXACT 1, no intent", proven: { kind: "EXACT", count: 1 }, constraint: R610, relation: "UNDETERMINED_INTENT" },
  { name: "R610: EXACT 1, intent foo", proven: { kind: "EXACT", count: 1, intent: "foo" }, constraint: R610,
    relation: "UNDETERMINED_INTENT" },
  { name: "R610: INVALID_SHAPE", proven: { kind: "INVALID_SHAPE", detail: "MALFORMED_REFERENCE" }, constraint: R610,
    relation: "INVALID_SHAPE" },
  { name: "D2: INTERVAL 0..*", proven: { kind: "INTERVAL", min: 0, max: "*" }, constraint: D2, relation: "OVERLAPS" },
  { name: "D2: INTERVAL 1..*", proven: { kind: "INTERVAL", min: 1, max: "*" }, constraint: D2, relation: "ENTAILS" },
  { name: "D2: INTERVAL 0..0", proven: { kind: "INTERVAL", min: 0, max: 0 }, constraint: D2, relation: "DISJOINT" },
  { name: "D1: EXACT 0", proven: { kind: "EXACT", count: 0 }, constraint: D1, relation: "ENTAILS" },
];

test.each(PLAN_CASES)("$name is $relation", ({ proven, constraint, relation }) => {
  expect(relate(proven, constraint)).toBe(relation);
});

// IMP-03: evidence that reaches a bound of the rule from outside holds one count that the rule
// allows, so it overlaps. In the mutation run only the property test, which draws its
// cases at random, failed when these two became DISJOINT.
test.each<{ name: string; proven: Proven; constraint: ElementConstraint }>([
  { name: "D2: INTERVAL 0..1", proven: { kind: "INTERVAL", min: 0, max: 1 }, constraint: D2 },
  { name: "R311: INTERVAL 1..2", proven: { kind: "INTERVAL", min: 1, max: 2 }, constraint: R311 },
])("$name is OVERLAPS", ({ proven, constraint }) => {
  expect(relate(proven, constraint)).toBe("OVERLAPS");
});

// Relate reads the intent of interval evidence as it reads that of an exact count. No
// test had interval evidence against a conditional rule, so none failed when a mutation left the
// intent of an interval out.
test.each<{ name: string; proven: Proven; relation: string }>([
  { name: "R610: INTERVAL 0..1, intent order", proven: { kind: "INTERVAL", min: 0, max: 1, intent: "order" },
    relation: "OVERLAPS" },
  { name: "R610: INTERVAL 0..1, intent plan", proven: { kind: "INTERVAL", min: 0, max: 1, intent: "plan" },
    relation: "ENTAILS" },
  { name: "R610: INTERVAL 0..1, no intent", proven: { kind: "INTERVAL", min: 0, max: 1 }, relation: "UNDETERMINED_INTENT" },
])("$name is $relation", ({ proven, relation }) => {
  expect(relate(proven, R610)).toBe(relation);
});

// For an intent that the rule names, the lowest count allowed is max(min, 1), so a min
// above 1 stays. No bundled rule has one, and no test failed when the mutation run put 1
// in its place.
test("a conditional rule keeps a min above 1 for an intent that it names", () => {
  const atLeastTwo: ElementConstraint = { ...R610, min: 2, max: 3 };
  expect(relate({ kind: "EXACT", count: 1, intent: "order" }, atLeastTwo)).toBe("DISJOINT");
  expect(relate({ kind: "EXACT", count: 2, intent: "order" }, atLeastTwo)).toBe("ENTAILS");
});

// "*" counts as infinite. The classification takes the bounds of evidence from here.
test("the bounds of an exact count are that count twice", () => {
  expect(bounds({ kind: "EXACT", count: 2 })).toEqual([2, 2]);
});

test("the bounds of an interval are its min and max, with infinity for *", () => {
  expect(bounds({ kind: "INTERVAL", min: 1, max: 3 })).toEqual([1, 3]);
  expect(bounds({ kind: "INTERVAL", min: 0, max: "*" })).toEqual([0, Number.POSITIVE_INFINITY]);
});
