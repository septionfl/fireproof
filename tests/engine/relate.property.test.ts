import fc from "fast-check";
import { expect, test } from "vitest";

import { relate } from "../../src/engine/relate";
import type { Card, ElementConstraint, MaxCard, Proven } from "../../src/engine/types";

type Measured = Extract<Proven, { kind: "EXACT" | "INTERVAL" }>;

// Whole numbers 0..5 and "*", and a min that is never above the max.
const count = fc.integer({ min: 0, max: 5 });
const range: fc.Arbitrary<Card> = count.chain((min) =>
  fc.oneof(fc.integer({ min, max: 5 }), fc.constant<MaxCard>("*")).map((max) => ({ min, max })),
);

const unconditional: fc.Arbitrary<ElementConstraint> = range.map(({ min, max }) => ({
  kind: "ELEMENT",
  profileCanonical: "t",
  elementId: "MedicationRequest.dosageInstruction",
  min,
  max,
  representation: "ARRAY",
  valueKind: "complex",
  allowedTypes: ["Dosage"],
}));

// A constraint without a condition does not read the intent, so the evidence has one in some runs
// and none in the others.
const intent = fc.constantFrom("plan", "order");
const exact: fc.Arbitrary<Measured> = fc.record({ kind: fc.constant("EXACT"), count, intent }, { requiredKeys: ["kind", "count"] });
const interval: fc.Arbitrary<Measured> = fc
  .tuple(range, fc.option(intent, { nil: undefined }))
  .map(([{ min, max }, provenIntent]) =>
    provenIntent === undefined ? { kind: "INTERVAL", min, max } : { kind: "INTERVAL", min, max, intent: provenIntent },
  );

// The expected relation is worked out on sets of counts and not on bounds. No bound in this domain
// is above 5, so 6 stands for every count above it: a range holds 6 exactly when it has no upper
// bound.
const COUNTS = [0, 1, 2, 3, 4, 5, 6];

function countsIn(card: Card): number[] {
  return COUNTS.filter((candidate) => candidate >= card.min && (card.max === "*" || candidate <= card.max));
}

function countsProven(proven: Measured): number[] {
  return proven.kind === "EXACT" ? [proven.count] : countsIn(proven);
}

function relationOfSets(provenCounts: number[], allowedCounts: number[]): string {
  const provenAndAllowed = provenCounts.filter((candidate) => allowedCounts.includes(candidate));
  if (provenAndAllowed.length === provenCounts.length) {
    return "ENTAILS";
  }
  return provenAndAllowed.length === 0 ? "DISJOINT" : "OVERLAPS";
}

test("evidence entails a rule when the rule allows all its counts, is disjoint when it allows none, and overlaps otherwise", () => {
  fc.assert(
    fc.property(fc.oneof(exact, interval), unconditional, (proven, constraint) => {
      expect(relate(proven, constraint)).toBe(relationOfSets(countsProven(proven), countsIn(constraint)));
    }),
  );
});

test("an exact count never overlaps", () => {
  fc.assert(
    fc.property(exact, unconditional, (proven, constraint) => {
      expect(relate(proven, constraint)).not.toBe("OVERLAPS");
    }),
  );
});

test("without a condition the intent is never undetermined", () => {
  fc.assert(
    fc.property(fc.oneof(exact, interval), unconditional, (proven, constraint) => {
      expect(relate(proven, constraint)).not.toBe("UNDETERMINED_INTENT");
    }),
  );
});
