import type { AssessmentBundle } from "../app/assessment";
import { normalizeSnapshot } from "../engine/snapshot";
import usCore311 from "./specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import usCore610 from "./specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";

// docs/PROVENANCE.md: each bundled US Core file's package, and its download date.
const US_CORE_PACKAGES = "https://packages.fhir.org/hl7.fhir.us.core/";
const US_CORE_DOWNLOADED = "2026-12-09";

export const MEDICATION_REQUEST_REQUESTER = "MedicationRequest.requester";

// The sample and an import of resources share this pair. The definitions are JSON modules that
// every call shares, so the caller gets a copy it may change. Keys keep their order, because the
// sample's hash depends on it.
export function usCoreMedicationRequestPair(): AssessmentBundle["specPairs"][number] {
  return structuredClone({
    synthetic: false,
    source: { structureDefinition: usCore311, sourceUrl: `${US_CORE_PACKAGES}3.1.1`, accessedAt: US_CORE_DOWNLOADED },
    target: { structureDefinition: usCore610, sourceUrl: `${US_CORE_PACKAGES}6.1.0`, accessedAt: US_CORE_DOWNLOADED },
  });
}

export function usCoreMedicationRequestCanonical(): string {
  return normalizeSnapshot(usCore610).canonical;
}
