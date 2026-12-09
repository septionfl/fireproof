import { expect, test } from "vitest";

import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { ElementDef, SpecSnapshot } from "../../src/engine/types";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";

// normalizeSnapshot takes the definition only. Where each file comes from is in
// docs/PROVENANCE.md.
const s311 = normalizeSnapshot(raw311);
const s610 = normalizeSnapshot(raw610);

function requesterOf(snapshot: SpecSnapshot): ElementDef | undefined {
  return snapshot.elements.find((element) => element.id === "MedicationRequest.requester");
}

test("identity", () => {
  expect(s311.canonical).toBe("http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest");
  expect(s610.canonical).toBe(s311.canonical);
  expect([s311.version, s610.version]).toEqual(["3.1.1", "6.1.0"]);
});

test("Case R premise: requester 1..1 in 3.1.1, 0..1 with us-core-21 in 6.1.0", () => {
  expect(requesterOf(s311)).toMatchObject({ min: 1, max: 1 });
  expect(requesterOf(s610)).toMatchObject({ min: 0, max: 1 });
  expect(requesterOf(s610)?.condition).toContain("us-core-21");
  expect(requesterOf(s610)?.types).toEqual(["Reference"]);
  expect(s610.invariants.find((invariant) => invariant.key === "us-core-21")).toMatchObject({
    severity: "error",
    elementId: "MedicationRequest",
    elementIds: ["MedicationRequest"],
  });
});

// The real profiles must pass
// normalizeSnapshot, which rejects a constraint that has no expression.
test.each([
  { version: "3.1.1", raw: raw311 },
  { version: "6.1.0", raw: raw610 },
])("the real $version profile passes normalizeSnapshot with every element", ({ raw }) => {
  expect(normalizeSnapshot(raw).elements).toHaveLength(raw.snapshot.element.length);
});

// resolveConstraint supports a definition only when it constrains an R4 resource whose type
// is the first segment of the element id.
test.each([s311, s610])("the real $version profile constrains the R4 MedicationRequest resource", (snapshot) => {
  expect(snapshot).toMatchObject({ type: "MedicationRequest", kind: "resource", derivation: "constraint" });
  expect(snapshot.fhirVersion).toMatch(/^4\.0\./);
});

// An error invariant that names the element and is not registered makes the claim
// unsupported. If only us-core-21 names requester, the base invariants cause no false positive.
// The rule calls for this as a test of resolveConstraint, which is defined later.
test("in 6.1.0 the only error invariant that names requester is us-core-21", () => {
  const namingRequester = s610.invariants.filter(
    (invariant) => invariant.severity === "error" && /\brequester\b/.test(invariant.expression),
  );
  expect(namingRequester.map((invariant) => invariant.key)).toEqual(["us-core-21"]);
});
