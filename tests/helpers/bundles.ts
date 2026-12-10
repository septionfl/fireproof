import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";

// Parts of import bundles for the tests of Task 13. Every value is made up, and every call gives
// fresh objects. The parts are plain data and not typed as a bundle, because a test hands them to
// importBundle the way a client would: as JSON that has yet to be checked.
export const US_CORE = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";
export const SYNTHETIC = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";
export const REQUESTER = "MedicationRequest.requester";
export const DOSAGE = "MedicationRequest.dosageInstruction";

type SpecPair = {
  synthetic: boolean;
  source: { structureDefinition: unknown; sourceUrl: string; accessedAt?: string };
  target: { structureDefinition: unknown; sourceUrl: string; accessedAt?: string };
};

export function usCorePair(): SpecPair {
  return {
    synthetic: false,
    source: { structureDefinition: structuredClone(raw311), sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/3.1.1" },
    target: { structureDefinition: structuredClone(raw610), sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/6.1.0" },
  };
}

export function syntheticPair(): SpecPair {
  return {
    synthetic: true,
    source: { structureDefinition: structuredClone(syntheticV1), sourceUrl: "synthetic" },
    target: { structureDefinition: structuredClone(syntheticV2), sourceUrl: "synthetic" },
  };
}

// The fields that plan Task 13 gives every sample artifact, with what a test adds or replaces.
export function medicationRequest(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    resourceType: "MedicationRequest",
    status: "active",
    medicationCodeableConcept: { text: "Synthetic drug" },
    subject: { reference: "Patient/synthetic-1" },
    ...fields,
  };
}

export const PRACTITIONER = { reference: "Practitioner/synthetic-1" };

// An attested run as plan Task 13 has it for the sample, with the timestamp of D-17.
export function importSeed(artifactName: string, profileCanonical: string, elementId: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "IMPORT",
    artifactName,
    revision: 0,
    profileCanonical,
    elementId,
    result: "PASS",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    executionRef: "sample:partner-run-0042",
    executedAt: "2025-11-03T00:00:00Z",
    approved: true,
    ...fields,
  };
}

export function checkSeed(artifactName: string, against: "SOURCE" | "TARGET", profileCanonical: string, elementId: string, revision = 0): Record<string, unknown> {
  return { kind: "CHECK", artifactName, revision, against, profileCanonical, elementId };
}

export function mapping(artifactName: string, profileCanonical: string, elementId: string, applicability: "APPLICABLE" | "UNRESOLVED" = "APPLICABLE"): Record<string, unknown> {
  return { artifactName, profileCanonical, elementId, applicability };
}

// One artifact with one revision, one seed and one mapping on the US Core requester.
export function requesterBundle(name: string, revision: Record<string, unknown>, seed: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Synthetic requester bundle",
    specPairs: [usCorePair()],
    artifacts: [{ name, revisions: [revision] }],
    evidence: [seed],
    mappings: [mapping(name, US_CORE, REQUESTER)],
  };
}

// A definition with many elements under long ids, for the size limits of D-36 point 2. An element
// of it is about 340 bytes in a stored snapshot, and about 240 bytes as an entry of a change list.
export const LARGE_PROFILE = "https://example.org/fhir/StructureDefinition/synthetic-large";

export function definitionWithElements(version: string, idPrefix: string, count: number): Record<string, unknown> {
  const element = (id: string): Record<string, unknown> => ({ id, path: id, min: 0, max: "*" });
  return {
    resourceType: "StructureDefinition",
    url: LARGE_PROFILE,
    version,
    fhirVersion: "4.0.1",
    kind: "resource",
    type: "MedicationRequest",
    derivation: "constraint",
    snapshot: {
      element: [
        element("MedicationRequest"),
        ...Array.from({ length: count }, (_, index) => element(`MedicationRequest.${idPrefix}${String(index).padStart(5, "0")}${"x".repeat(170)}`)),
      ],
    },
  };
}
