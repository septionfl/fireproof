import { recognizeInvariant } from "./registry";
import type { Card, Change, ElementDef, InvariantDef, MaxCard, SpecSnapshot } from "./types";

type CardinalityDirection = Extract<Change, { type: "CARDINALITY_CHANGED" }>["direction"];

export class IncomparableSpecsError extends Error {
  constructor() {
    super();
    this.name = "IncomparableSpecsError";
  }
}

// "*" counts as infinite.
function upperBound(max: MaxCard): number {
  return max === "*" ? Number.POSITIVE_INFINITY : max;
}

// TIGHTENED when the new cardinality allows nothing that the old one did not, and
// RELAXED when it forbids nothing that the old one allowed. Equal cardinalities do not get here,
// so the two never hold together.
function cardinalityDirection(from: Card, to: Card): CardinalityDirection {
  if (to.min >= from.min && upperBound(to.max) <= upperBound(from.max)) {
    return "TIGHTENED";
  }
  if (to.min <= from.min && upperBound(to.max) >= upperBound(from.max)) {
    return "RELAXED";
  }
  return "MIXED";
}

function changesOfSharedElement(source: ElementDef, target: ElementDef): Change[] {
  const changes: Change[] = [];
  const from: Card = { min: source.min, max: source.max };
  const to: Card = { min: target.min, max: target.max };
  if (from.min !== to.min || from.max !== to.max) {
    changes.push({ type: "CARDINALITY_CHANGED", elementId: target.id, from, to, direction: cardinalityDirection(from, to) });
  }
  // A condition change is a change in the keys, whatever their order, so both
  // lists are sorted first. The event carries the sorted lists.
  const fromKeys = [...source.condition].sort();
  const toKeys = [...target.condition].sort();
  if (fromKeys.length !== toKeys.length || fromKeys.some((key, index) => key !== toKeys[index])) {
    changes.push({ type: "CONDITION_CHANGED", elementId: target.id, from: fromKeys, to: toKeys });
  }
  // The snapshot names sliced apart from otherHash. normalizeSnapshot hashes slicing into otherHash,
  // so between two snapshots that come from it, a different sliced always has a different
  // otherHash with it.
  if (source.otherHash !== target.otherHash || source.sliced !== target.sliced) {
    changes.push({ type: "UNSUPPORTED_FIELD_CHANGED", elementId: target.id });
  }
  return changes;
}

function elementChanges(source: SpecSnapshot, target: SpecSnapshot): Change[] {
  const sourceById = new Map(source.elements.map((element) => [element.id, element]));
  const targetIds = new Set(target.elements.map((element) => element.id));
  const changes: Change[] = [];
  for (const element of target.elements) {
    const sourceElement = sourceById.get(element.id);
    if (sourceElement === undefined) {
      changes.push({ type: "ELEMENT_ADDED", elementId: element.id });
    } else {
      changes.push(...changesOfSharedElement(sourceElement, element));
    }
  }
  for (const element of source.elements) {
    if (!targetIds.has(element.id)) {
      changes.push({ type: "ELEMENT_REMOVED", elementId: element.id });
    }
  }
  return changes;
}

function isRecognized(invariant: InvariantDef, profileCanonical: string): boolean {
  return recognizeInvariant(invariant, profileCanonical) !== undefined;
}

function invariantChange(
  type: "INVARIANT_ADDED" | "INVARIANT_REMOVED" | "INVARIANT_CHANGED",
  invariant: InvariantDef,
  profileCanonical: string,
): Change {
  return { type, key: invariant.key, elementId: invariant.elementId, supported: isRecognized(invariant, profileCanonical) };
}

// An invariant is changed when its expression or severity differs. supported and the
// element come from the target invariant, and from the source invariant when the target no longer
// has it.
// INVARIANT_CHANGED is also reported when the registry
// recognizes the invariant on one side and not on the other. An invariant can stop being
// recognized with the same expression and severity, for example when a second element gets it
// too, and resolveConstraint then no longer evaluates the claim. Owners that differ while the
// recognition stays the same, like those of ele-1, are not reported.
function invariantChanges(source: SpecSnapshot, target: SpecSnapshot): Change[] {
  const sourceByKey = new Map(source.invariants.map((invariant) => [invariant.key, invariant]));
  const targetKeys = new Set(target.invariants.map((invariant) => invariant.key));
  const changes: Change[] = [];
  for (const invariant of target.invariants) {
    const sourceInvariant = sourceByKey.get(invariant.key);
    if (sourceInvariant === undefined) {
      changes.push(invariantChange("INVARIANT_ADDED", invariant, target.canonical));
    } else if (
      sourceInvariant.expression !== invariant.expression ||
      sourceInvariant.severity !== invariant.severity ||
      isRecognized(sourceInvariant, source.canonical) !== isRecognized(invariant, target.canonical)
    ) {
      changes.push(invariantChange("INVARIANT_CHANGED", invariant, target.canonical));
    }
  }
  for (const invariant of source.invariants) {
    if (!targetKeys.has(invariant.key)) {
      changes.push(invariantChange("INVARIANT_REMOVED", invariant, source.canonical));
    }
  }
  return changes;
}

// The comparison is by code unit and not by locale, so that the order is the same wherever the
// engine runs.
function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function invariantKeyOf(change: Change): string {
  return "key" in change ? change.key : "";
}

// The output is ordered by element id, then type, then key.
function compareChanges(left: Change, right: Change): number {
  return (
    compareText(left.elementId, right.elementId) ||
    compareText(left.type, right.type) ||
    compareText(invariantKeyOf(left), invariantKeyOf(right))
  );
}

export function diffSnapshots(source: SpecSnapshot, target: SpecSnapshot): Change[] {
  if (source.canonical !== target.canonical) {
    throw new IncomparableSpecsError();
  }
  return [...elementChanges(source, target), ...invariantChanges(source, target)].sort(compareChanges);
}
