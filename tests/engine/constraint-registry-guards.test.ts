import { afterEach, expect, test, vi } from "vitest";

import { resolveConstraint } from "../../src/engine/constraint";
import { findSupportedClaim, recognizeInvariant } from "../../src/engine/registry";
import type { SupportedClaim, SupportedInvariant } from "../../src/engine/registry-data";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { withAddedConstraint, withElementFields } from "../helpers/raw-definition";

// The registry of the MVP cannot reach three rules of resolveConstraint: both of its claims have a
// type with a shape validator, and its one invariant applies to the one element that lists it. In
// this file the two registry lookups answer for a registry that can. A lookup that a test does not
// replace is the real one.
vi.mock(import("../../src/engine/registry"), async (importOriginal) => {
  const registry = await importOriginal();
  return {
    ...registry,
    findSupportedClaim: vi.fn(registry.findSupportedClaim),
    recognizeInvariant: vi.fn(registry.recognizeInvariant),
  };
});

const realRegistry = await vi.importActual<typeof import("../../src/engine/registry")>("../../src/engine/registry");

afterEach(() => {
  vi.mocked(findSupportedClaim).mockReset();
  vi.mocked(recognizeInvariant).mockReset();
});

const US_CORE_MR = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";
const REQ = "MedicationRequest.requester";
const REQUESTER_CLAIM: SupportedClaim = { profileCanonical: US_CORE_MR, elementId: REQ, valueKind: "complex",
  representation: "SINGLE", allowedTypes: ["Reference"], invariantKeys: ["us-core-21"] };
const s610 = normalizeSnapshot(raw610);

// Only Reference and Dosage have a shape validator. The definition gives the element the type of
// the claim, because resolveConstraint answers TYPE_MISMATCH when the two differ.
test("a claim for a complex type without a shape validator → UNSUPPORTED TYPE_NOT_SUPPORTED", () => {
  const spec = normalizeSnapshot(withElementFields(raw610, REQ, { type: [{ code: "Timing" }] }));
  vi.mocked(findSupportedClaim).mockReturnValue({ ...REQUESTER_CLAIM, allowedTypes: ["Timing"] });
  expect(resolveConstraint(spec, REQ)).toStrictEqual({ kind: "UNSUPPORTED", profileCanonical: US_CORE_MR, elementId: REQ,
    detail: "TYPE_NOT_SUPPORTED" });
});

// The rule is about complex types. A primitive element may be registered for Case T.
test("a claim for a primitive type needs no shape validator", () => {
  vi.mocked(findSupportedClaim).mockReturnValue({ profileCanonical: US_CORE_MR, elementId: "MedicationRequest.status",
    valueKind: "primitive", representation: "SINGLE", allowedTypes: ["code"], invariantKeys: [] });
  expect(resolveConstraint(s610, "MedicationRequest.status")).toStrictEqual({ kind: "ELEMENT", profileCanonical: US_CORE_MR,
    elementId: "MedicationRequest.status", min: 1, max: 1, representation: "SINGLE", valueKind: "primitive", allowedTypes: ["code"] });
});

// An ELEMENT constraint holds one conditional rule.
test("two recognized conditions on one element → UNSUPPORTED MULTIPLE_CONDITIONS", () => {
  const secondInvariant: SupportedInvariant = { profileCanonical: US_CORE_MR, key: "cg-second", severity: "error",
    expressionHash: "not compared here", ownerElementId: "MedicationRequest", appliesTo: REQ,
    rule: { invariantKey: "cg-second", field: "intent", values: ["plan"], validValues: ["plan", "order"] } };
  const spec = normalizeSnapshot(withAddedConstraint(
    withElementFields(raw610, REQ, { condition: ["us-core-21", "cg-second"] }),
    "MedicationRequest",
    { key: "cg-second", severity: "error", human: "h", expression: "intent.exists()" },
  ));
  vi.mocked(findSupportedClaim).mockReturnValue({ ...REQUESTER_CLAIM, invariantKeys: ["us-core-21", "cg-second"] });
  vi.mocked(recognizeInvariant).mockImplementation((invariant, profileCanonical) =>
    invariant.key === "cg-second" ? secondInvariant : realRegistry.recognizeInvariant(invariant, profileCanonical));
  expect(resolveConstraint(spec, REQ)).toMatchObject({ kind: "UNSUPPORTED", detail: "MULTIPLE_CONDITIONS" });
});

// The field appliesTo must be the element of the claim.
test("a condition whose registered invariant applies to another element → UNSUPPORTED", () => {
  vi.mocked(recognizeInvariant).mockImplementation((invariant, profileCanonical) => {
    const supported = realRegistry.recognizeInvariant(invariant, profileCanonical);
    return supported === undefined ? undefined : { ...supported, appliesTo: "MedicationRequest.intent" };
  });
  expect(resolveConstraint(s610, REQ)).toMatchObject({ kind: "UNSUPPORTED", detail: "UNRECOGNIZED_INVARIANT:us-core-21" });
});
