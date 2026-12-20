import artifactFixed from "./fixtures/case-t.fixed.json";
import artifactMissing from "./fixtures/case-t.missing.json";
import syntheticV1 from "./specs/synthetic/synthetic-v1.json";
import syntheticV2 from "./specs/synthetic/synthetic-v2.json";

export type CaseT = {
  mode: "PUBLISHED" | "SYNTHETIC";
  source: { structureDefinition: unknown; sourceUrl: string };
  target: { structureDefinition: unknown; sourceUrl: string };
  elementId: string;
  oneLiner: string;
  artifactMissing: unknown;
  artifactFixed: unknown;
};

// No change from US Core 3.1.1 to 6.1.0 passes the candidate filter (docs/CASE_T.md), so Case T is
// the synthetic pair, and it is shown with the label "Synthetic" wherever it appears (plan
// refinement 23). The source URLs and the one-liner are the project owner's, word for word.
// D-31: the sample is in reach of the frontend, so this module imports JSON and nothing else.
export const CASE_T: CaseT = {
  mode: "SYNTHETIC",
  source: { structureDefinition: syntheticV1, sourceUrl: "synthetic" },
  target: { structureDefinition: syntheticV2, sourceUrl: "synthetic" },
  elementId: "MedicationRequest.dosageInstruction",
  oneLiner: "Synthetic specification 2.0.0 makes dosage instructions required: every medication request must now include at least one.",
  artifactMissing,
  artifactFixed,
};
