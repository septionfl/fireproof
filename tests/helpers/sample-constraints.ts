import { resolveConstraint } from "../../src/engine/constraint";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { ElementConstraint } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";

export function elementConstraint(rawDefinition: unknown, elementId: string): ElementConstraint {
  const constraint = resolveConstraint(normalizeSnapshot(rawDefinition), elementId);
  if (constraint.kind !== "ELEMENT") {
    throw new Error(`${elementId} resolves to UNSUPPORTED ${constraint.detail}`);
  }
  return constraint;
}

// The constraints of the bundled specs. tests/engine/constraint.test.ts pins what
// each of them contains: requester is 1..1 in US Core 3.1.1 and 0..1 with us-core-21 in 6.1.0, and
// the synthetic dosageInstruction is 0..* in v1 and 1..* in v2.
export const R311 = elementConstraint(raw311, "MedicationRequest.requester");
export const R610 = elementConstraint(raw610, "MedicationRequest.requester");
export const D1 = elementConstraint(syntheticV1, "MedicationRequest.dosageInstruction");
export const D2 = elementConstraint(syntheticV2, "MedicationRequest.dosageInstruction");
