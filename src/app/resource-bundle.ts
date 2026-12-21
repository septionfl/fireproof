import { hashJson } from "../engine/canonical";
import { MEDICATION_REQUEST_REQUESTER, usCoreMedicationRequestCanonical, usCoreMedicationRequestPair } from "../sample/us-core-pair";
import type { AssessmentBundle } from "./assessment";

export type CheckAgainst = "SOURCE" | "TARGET";

// Names come from positions and a hash, never from a resource's id or text. A pasted value then
// never reaches a name that the page, a work item or the connector shows. Each resource gets only
// a check that the server runs, never an imported run, so nothing in the import is simulated.
export function buildResourceBundle(resources: readonly Record<string, unknown>[], against: CheckAgainst): AssessmentBundle {
  const profileCanonical = usCoreMedicationRequestCanonical();
  const artifacts = resources.map((resource, index) => ({ name: `medicationrequest-${String(index + 1)}`, revisions: [resource] }));
  return {
    name: `MedicationRequest import ${hashJson({ resources, against }).slice(0, 8)}`,
    specPairs: [usCoreMedicationRequestPair()],
    artifacts,
    evidence: artifacts.map(({ name }) => ({ kind: "CHECK", artifactName: name, revision: 0, against, profileCanonical, elementId: MEDICATION_REQUEST_REQUESTER })),
    mappings: artifacts.map(({ name }) => ({ artifactName: name, profileCanonical, elementId: MEDICATION_REQUEST_REQUESTER, applicability: "APPLICABLE" })),
  };
}
