import { expect, test } from "vitest";

import { classifyChange } from "../../src/engine/classify";
import { diffSnapshots } from "../../src/engine/diff";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { Change, ChangeClass, SpecSnapshot } from "../../src/engine/types";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withAddedConstraint, withChangedConstraint, withElementFields, withoutElement } from "../helpers/raw-definition";

const ROOT = "MedicationRequest";
const REQ = "MedicationRequest.requester";
const AUTHORED_ON = "MedicationRequest.authoredOn";
const INTENT = "MedicationRequest.intent";

const s311 = normalizeSnapshot(raw311);
const s610 = normalizeSnapshot(raw610);
const CHANGES = diffSnapshots(s311, s610);

type Mapping = [string, "APPLICABLE" | "UNRESOLVED"];
type Pair = { source: SpecSnapshot; target: SpecSnapshot };
const PUBLISHED: Pair = { source: s311, target: s610 };

function classOf(change: Change, mappings: Mapping[], pair: Pair = PUBLISHED): ChangeClass {
  return classifyChange(change, { ...pair, mappings: new Map(mappings) });
}

// A test that names a change which the diff does not have, or has twice, fails here.
function changeOn(changes: Change[], type: Change["type"], elementId: string): Change {
  const found = changes.filter((change) => change.type === type && change.elementId === elementId);
  if (found.length !== 1) {
    throw new Error(`${String(found.length)} changes of type ${type} on ${elementId}`);
  }
  return found[0];
}

// The mapping names the first class MAPPED_SUPPORTED.
const MAPPING_ROWS: { name: string; mappings: Mapping[]; expected: ChangeClass }[] = [
  { name: "an applicable mapping", mappings: [[REQ, "APPLICABLE"]], expected: "MAPPED_SUPPORTED" },
  { name: "an unresolved mapping", mappings: [[REQ, "UNRESOLVED"]], expected: "MAPPED_UNRESOLVED" },
  { name: "no mapping", mappings: [], expected: "SUPPORTED_UNMAPPED" },
];

test.each(MAPPING_ROWS)("the cardinality change of requester with $name is $expected", ({ mappings, expected }) => {
  expect(classOf(changeOn(CHANGES, "CARDINALITY_CHANGED", REQ), mappings)).toBe(expected);
});

// The event of us-core-21 is on the root element, where the profile defines the
// invariant, and it is classified through the element that the registry says the invariant
// applies to.
const US_CORE_21_ADDED = changeOn(CHANGES, "INVARIANT_ADDED", ROOT);

test("the us-core-21 event is on the root element and the registry supports it", () => {
  expect(US_CORE_21_ADDED).toStrictEqual({ type: "INVARIANT_ADDED", key: "us-core-21", elementId: ROOT, supported: true });
});

test.each(MAPPING_ROWS)("the us-core-21 event with $name of requester is $expected", ({ mappings, expected }) => {
  expect(classOf(US_CORE_21_ADDED, mappings)).toBe(expected);
});

test("a mapping of the root element does not map the us-core-21 event", () => {
  expect(classOf(US_CORE_21_ADDED, [[ROOT, "APPLICABLE"]])).toBe("SUPPORTED_UNMAPPED");
});

// A condition change is supported like a cardinality change, when the element
// resolves to a constraint in the target. intent is no claim of the registry.
test("the condition change of requester is supported, and that of intent is not evaluated", () => {
  const mappings: Mapping[] = [[REQ, "APPLICABLE"], [INTENT, "APPLICABLE"]];
  expect(classOf(changeOn(CHANGES, "CONDITION_CHANGED", REQ), mappings)).toBe("MAPPED_SUPPORTED");
  expect(classOf(changeOn(CHANGES, "CONDITION_CHANGED", INTENT), mappings)).toBe("NOT_EVALUATED");
});

test("the cardinality change of authoredOn is not evaluated", () => {
  const mappings: Mapping[] = [[REQ, "APPLICABLE"], [AUTHORED_ON, "APPLICABLE"]];
  expect(classOf(changeOn(CHANGES, "CARDINALITY_CHANGED", AUTHORED_ON), mappings)).toBe("NOT_EVALUATED");
});

test("another definition change on requester is not evaluated, although requester is mapped", () => {
  expect(classOf(changeOn(CHANGES, "UNSUPPORTED_FIELD_CHANGED", REQ), [[REQ, "APPLICABLE"]])).toBe("NOT_EVALUATED");
});

function countByClass(changes: Change[], mappings: Mapping[]): Record<ChangeClass, number> {
  const counts: Record<ChangeClass, number> = { MAPPED_SUPPORTED: 0, MAPPED_UNRESOLVED: 0, SUPPORTED_UNMAPPED: 0, NOT_EVALUATED: 0 };
  for (const change of changes) {
    counts[classOf(change, mappings)] += 1;
  }
  return counts;
}

// Every event of the diff is in exactly one class, so the classes add up to
// the 26 events from 3.1.1 to 6.1.0. Three of them bear on the requester claim: its cardinality
// change, its condition change and the us-core-21 event.
test.each<{ name: string; mappings: Mapping[]; expected: Record<ChangeClass, number> }>([
  { name: "an applicable mapping of requester", mappings: [[REQ, "APPLICABLE"]],
    expected: { MAPPED_SUPPORTED: 3, MAPPED_UNRESOLVED: 0, SUPPORTED_UNMAPPED: 0, NOT_EVALUATED: 23 } },
  { name: "an unresolved mapping of requester", mappings: [[REQ, "UNRESOLVED"]],
    expected: { MAPPED_SUPPORTED: 0, MAPPED_UNRESOLVED: 3, SUPPORTED_UNMAPPED: 0, NOT_EVALUATED: 23 } },
  { name: "no mapping", mappings: [], expected: { MAPPED_SUPPORTED: 0, MAPPED_UNRESOLVED: 0, SUPPORTED_UNMAPPED: 3, NOT_EVALUATED: 23 } },
])("with $name every event of the diff is in one class", ({ mappings, expected }) => {
  expect(CHANGES).toHaveLength(26);
  expect(countByClass(CHANGES, mappings)).toStrictEqual(expected);
});

// The registry recognizes us-core-21 in this target, but requester is sliced there, so the
// engine does not evaluate the claim that the invariant belongs to.
test("an added invariant whose element is unsupported in the target is not evaluated", () => {
  const pair: Pair = { source: s311, target: normalizeSnapshot(withElementFields(raw610, REQ, { slicing: { rules: "open" } })) };
  const changes = diffSnapshots(pair.source, pair.target);
  const added = changeOn(changes, "INVARIANT_ADDED", ROOT);

  expect(added).toMatchObject({ key: "us-core-21", supported: true });
  expect(classOf(added, [[REQ, "APPLICABLE"]], pair)).toBe("NOT_EVALUATED");
  expect(classOf(changeOn(changes, "CARDINALITY_CHANGED", REQ), [[REQ, "APPLICABLE"]], pair)).toBe("NOT_EVALUATED");
});

// An invariant event is supported only when the constraint of the target carries that
// invariant. From 6.1.0 back to 3.1.1, us-core-21 is removed, and requester is a claim without a
// condition in the target.
test("a removed invariant that the target constraint does not carry is not evaluated", () => {
  const pair: Pair = { source: s610, target: s311 };
  const changes = diffSnapshots(pair.source, pair.target);
  const removed = changeOn(changes, "INVARIANT_REMOVED", ROOT);

  expect(removed).toMatchObject({ key: "us-core-21", supported: true });
  expect(classOf(removed, [[REQ, "APPLICABLE"]], pair)).toBe("NOT_EVALUATED");
  expect(classOf(changeOn(changes, "CARDINALITY_CHANGED", REQ), [[REQ, "APPLICABLE"]], pair)).toBe("MAPPED_SUPPORTED");
});

// A changed invariant is supported like an added one. Here the source has
// us-core-21 with another expression, so the registry recognizes it in the target only.
test("a changed invariant that the target has as the registry knows it is supported", () => {
  const withAnotherExpression = withChangedConstraint(raw610, "us-core-21", (constraint) => ({ ...constraint, expression: "requester.exists()" }));
  const pair: Pair = { source: normalizeSnapshot(withAnotherExpression), target: s610 };
  const changed = changeOn(diffSnapshots(pair.source, pair.target), "INVARIANT_CHANGED", ROOT);

  expect(changed).toMatchObject({ key: "us-core-21", supported: true });
  expect(classOf(changed, [[REQ, "APPLICABLE"]], pair)).toBe("MAPPED_SUPPORTED");
});

// An added or removed element is never supported, also when it is a claim that
// resolves in the target. Here the source has no requester.
test("an added element is not evaluated, although it is a mapped claim", () => {
  const pair: Pair = { source: normalizeSnapshot(withoutElement(raw311, REQ)), target: s610 };
  const added = changeOn(diffSnapshots(pair.source, pair.target), "ELEMENT_ADDED", REQ);

  expect(classOf(added, [[REQ, "APPLICABLE"]], pair)).toBe("NOT_EVALUATED");
});

// An invariant event is supported only when the event says so. diffSnapshots gives no
// such event for this pair, because 6.1.0 has us-core-21 as the registry knows it, so the event is
// written out here.
test("an invariant event that is marked as not supported is not evaluated", () => {
  const notSupported: Change = { type: "INVARIANT_ADDED", key: "us-core-21", elementId: ROOT, supported: false };
  expect(classOf(notSupported, [[REQ, "APPLICABLE"]])).toBe("NOT_EVALUATED");
});

// An invariant event is supported only when the registry recognizes the invariant.
test("an added invariant that the registry does not recognize is not evaluated", () => {
  const unregistered = { key: "cg-y", severity: "error", human: "Synthetic rule", expression: "status.exists()" };
  const pair: Pair = { source: s311, target: normalizeSnapshot(withAddedConstraint(raw610, ROOT, unregistered)) };
  const added = diffSnapshots(pair.source, pair.target).filter((change) => change.type === "INVARIANT_ADDED" && change.key === "cg-y");

  expect(added).toStrictEqual([{ type: "INVARIANT_ADDED", key: "cg-y", elementId: ROOT, supported: false }]);
  expect(classOf(added[0], [[REQ, "APPLICABLE"], [ROOT, "APPLICABLE"]], pair)).toBe("NOT_EVALUATED");
});
