import { CASE_T } from "../../src/sample/case-t";

// The profile of the synthetic pair of Case T, and the one element of it that the engine checks.
const SYNTHETIC_PROFILE = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";
const DOSAGE = "MedicationRequest.dosageInstruction";

function twoDigits(count: number): string {
  return String(count).padStart(2, "0");
}

// A bundle at the limits of an import, for the measurement of getAssessment on the tenant: 8
// artifacts, 16 mappings and 32 evidence seeds, 4 for each artifact. Every artifact and every seed
// is one of its own, so that none is stored once for two. The bundle is what a user pastes
// (scripts/make-max-bundle.ts writes it to a file), so the module imports the sample of Case T and
// nothing else, and its bundle has no type of the app.
export function buildMaxBundle() {
  const names = Array.from({ length: 8 }, (_, index) => `max-${twoDigits(index + 1)}`);
  const claim = (artifactName: string, elementId: string) => ({ artifactName, profileCanonical: SYNTHETIC_PROFILE, elementId, applicability: "APPLICABLE" });
  return {
    name: "Maximum synthetic bundle (R13)",
    specPairs: [{ synthetic: true, source: CASE_T.source, target: CASE_T.target }],
    // Every second artifact has a dosage instruction, so the checks pass for half of them.
    artifacts: names.map((name, index) => ({
      name,
      revisions: [
        {
          resourceType: "MedicationRequest",
          id: name,
          status: "active",
          intent: "order",
          medicationCodeableConcept: { text: "Synthetic drug" },
          subject: { reference: "Patient/synthetic-1" },
          ...(index % 2 === 0 ? { dosageInstruction: [{ text: "Synthetic: once daily" }] } : {}),
        },
      ],
    })),
    // One server check and 3 attested runs for each artifact. A run is told from another by its
    // reference.
    evidence: names.flatMap((artifactName) => [
      { kind: "CHECK", artifactName, revision: 0, against: "TARGET", profileCanonical: SYNTHETIC_PROFILE, elementId: DOSAGE },
      ...Array.from({ length: 3 }, (_, index) => ({
        kind: "IMPORT",
        artifactName,
        revision: 0,
        profileCanonical: SYNTHETIC_PROFILE,
        elementId: DOSAGE,
        result: "PASS",
        evaluator: { name: "synthetic-test-harness", version: "1.0" },
        executionRef: `max:${artifactName}:run-${twoDigits(index + 1)}`,
        executedAt: "2026-12-01T00:00:00Z",
        approved: true,
      })),
    ]),
    // Two claims for every artifact. Only the dosage instruction is a rule that the engine
    // evaluates; the other is a finding that is stored and read all the same.
    mappings: [...names.map((name) => claim(name, DOSAGE)), ...names.map((name) => claim(name, "MedicationRequest.intent"))],
  };
}
