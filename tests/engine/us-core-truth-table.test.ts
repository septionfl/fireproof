import { expect, test } from "vitest";

import { runTargetedCheck } from "../../src/engine/check";
import { relate } from "../../src/engine/relate";
import type { ElementConstraint } from "../../src/engine/types";
import { R311, R610 } from "../helpers/sample-constraints";

type Outcome = "PASS" | "FAIL";
type Row = { intent: string; requester: "present" | "absent"; r311: Outcome; r610: Outcome };

// Reference cases from the source. The table comes from the official pages of US Core
// 3.1.1 and 6.1.0, as the audit of the plan derived it (audit §6.2). It is not a benchmark that a
// third party validated (V12 §17.3).
const TRUTH_TABLE: Row[] = [
  { intent: "plan", requester: "present", r311: "PASS", r610: "PASS" },
  { intent: "plan", requester: "absent", r311: "FAIL", r610: "PASS" },
  { intent: "proposal", requester: "absent", r311: "FAIL", r610: "PASS" },
  { intent: "option", requester: "absent", r311: "FAIL", r610: "PASS" },
  { intent: "order", requester: "present", r311: "PASS", r610: "PASS" },
  { intent: "order", requester: "absent", r311: "FAIL", r610: "FAIL" },
  { intent: "original-order", requester: "absent", r311: "FAIL", r610: "FAIL" },
  { intent: "reflex-order", requester: "absent", r311: "FAIL", r610: "FAIL" },
  { intent: "filler-order", requester: "absent", r311: "FAIL", r610: "FAIL" },
  { intent: "instance-order", requester: "absent", r311: "FAIL", r610: "FAIL" },
];

const RELATION_OF: Record<Outcome, string> = { PASS: "ENTAILS", FAIL: "DISJOINT" };

function relationOf(row: Row, constraint: ElementConstraint): string {
  const resource =
    row.requester === "present"
      ? { resourceType: "MedicationRequest", intent: row.intent, requester: { reference: "Practitioner/synthetic-1" } }
      : { resourceType: "MedicationRequest", intent: row.intent };
  return relate(runTargetedCheck(resource, constraint), constraint);
}

test.each(TRUTH_TABLE)("intent $intent, requester $requester: $r311 under 3.1.1 and $r610 under 6.1.0", (row) => {
  expect(relationOf(row, R311)).toBe(RELATION_OF[row.r311]);
  expect(relationOf(row, R610)).toBe(RELATION_OF[row.r610]);
});

// This is the relaxation that the video shows. It is asked of what the engine returns
// for the rows, not of the table.
test("no row that passes under 3.1.1 fails under 6.1.0", () => {
  const passes = TRUTH_TABLE.filter((row) => relationOf(row, R311) === "ENTAILS");
  expect(passes.map((row) => `${row.intent}, requester ${row.requester}`)).toEqual(["plan, requester present", "order, requester present"]);
  expect(passes.filter((row) => relationOf(row, R610) === "DISJOINT")).toEqual([]);
});
