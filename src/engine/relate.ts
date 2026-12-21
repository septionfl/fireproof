import type { ElementConstraint, MaxCard, Proven } from "./types";

export type Relation = "ENTAILS" | "DISJOINT" | "OVERLAPS" | "UNDETERMINED_INTENT" | "INVALID_SHAPE";

function upperBound(max: MaxCard): number {
  return max === "*" ? Number.POSITIVE_INFINITY : max;
}

export function bounds(proven: Proven & { kind: "EXACT" | "INTERVAL" }): [number, number] {
  return proven.kind === "EXACT" ? [proven.count, proven.count] : [proven.min, upperBound(proven.max)];
}

// With a conditional rule, the lowest allowed count depends on the intent. It is at least 1 for an
// intent the rule names, and the element's min for every other valid intent. A missing intent, or
// one that is no code of the binding, does not tell which applies. So the answer is undefined, even
// for a count that both would allow.
function lowestAllowedCount(constraint: ElementConstraint, intent: string | undefined): number | undefined {
  const rule = constraint.conditional;
  if (rule === undefined) {
    return constraint.min;
  }
  if (intent === undefined || !rule.validValues.includes(intent)) {
    return undefined;
  }
  return rule.values.includes(intent) ? Math.max(constraint.min, 1) : constraint.min;
}

// Evidence that the rule allows only in part proves neither that the rule holds nor that it is
// broken. So it is OVERLAPS and not one of the other two.
export function relate(proven: Proven, constraint: ElementConstraint): Relation {
  if (proven.kind === "INVALID_SHAPE") {
    return "INVALID_SHAPE";
  }
  const lowestAllowed = lowestAllowedCount(constraint, proven.intent);
  if (lowestAllowed === undefined) {
    return "UNDETERMINED_INTENT";
  }
  const highestAllowed = upperBound(constraint.max);
  const [lowestProven, highestProven] = bounds(proven);
  if (lowestProven >= lowestAllowed && highestProven <= highestAllowed) {
    return "ENTAILS";
  }
  if (highestProven < lowestAllowed || lowestProven > highestAllowed) {
    return "DISJOINT";
  }
  return "OVERLAPS";
}
