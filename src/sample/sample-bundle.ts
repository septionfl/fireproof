import type { AssessmentBundle } from "../app/assessment";
import { normalizeSnapshot } from "../engine/snapshot";
import { CASE_T } from "./case-t";
import integrationF from "./fixtures/integration-f.json";
import orderB from "./fixtures/order-b.json";
import orderD1 from "./fixtures/order-d.v1.json";
import orderD2 from "./fixtures/order-d.v2.json";
import orderE1 from "./fixtures/order-e.v1.json";
import orderE2 from "./fixtures/order-e.v2.json";
import planA from "./fixtures/plan-a.json";
import planC from "./fixtures/plan-c.json";
import usCore311 from "./specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import usCore610 from "./specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";

// docs/PROVENANCE.md: the package of each bundled US Core file, and the day of the download.
const US_CORE_PACKAGES = "https://packages.fhir.org/hl7.fhir.us.core/";
const US_CORE_DOWNLOADED = "2026-12-09";

const REQUESTER = "MedicationRequest.requester";

// Plan Task 13, "Isi sample bundle": seven synthetic artifacts, one for each verdict that the demo
// shows. The loader of the sample imports it with the origin BUNDLED, which makes the attested run
// of case-t simulated evidence. D-17: its time is a UTC timestamp.
// D-36 point 5: the definitions and the artifacts are JSON modules that every call shares, so the
// caller gets a copy. A caller that changed its bundle would otherwise change the sample of
// everyone after it.
export function buildSampleBundle(): AssessmentBundle {
  const usCore = normalizeSnapshot(usCore610).canonical;
  const caseT = normalizeSnapshot(CASE_T.target.structureDefinition).canonical;
  const check = (artifactName: string, revision: number, against: "SOURCE" | "TARGET"): AssessmentBundle["evidence"][number] => ({
    kind: "CHECK",
    artifactName,
    revision,
    against,
    profileCanonical: usCore,
    elementId: REQUESTER,
  });
  const requesterOf = (artifactName: string, applicability: "APPLICABLE" | "UNRESOLVED"): AssessmentBundle["mappings"][number] => ({
    artifactName,
    profileCanonical: usCore,
    elementId: REQUESTER,
    applicability,
  });
  return structuredClone({
    name: "Meridian sample migration",
    specPairs: [
      {
        synthetic: false,
        source: { structureDefinition: usCore311, sourceUrl: `${US_CORE_PACKAGES}3.1.1`, accessedAt: US_CORE_DOWNLOADED },
        target: { structureDefinition: usCore610, sourceUrl: `${US_CORE_PACKAGES}6.1.0`, accessedAt: US_CORE_DOWNLOADED },
      },
      // Plan Task 13: the pair of Case T is added when its profile is another one.
      ...(caseT === usCore ? [] : [{ synthetic: CASE_T.mode === "SYNTHETIC", source: CASE_T.source, target: CASE_T.target }]),
    ],
    artifacts: [
      { name: "plan-a", revisions: [planA] },
      { name: "order-b", revisions: [orderB] },
      { name: "plan-c", revisions: [planC] },
      { name: "order-d", revisions: [orderD1, orderD2] },
      { name: "order-e", revisions: [orderE1, orderE2] },
      { name: "integration-f", revisions: [integrationF] },
      { name: "case-t", revisions: [CASE_T.artifactMissing] },
    ],
    evidence: [
      check("plan-a", 0, "SOURCE"),
      check("order-b", 0, "SOURCE"),
      check("plan-c", 0, "TARGET"),
      check("order-d", 0, "SOURCE"),
      check("order-d", 1, "TARGET"),
      check("order-e", 0, "SOURCE"),
      check("integration-f", 0, "SOURCE"),
      {
        kind: "IMPORT",
        artifactName: "case-t",
        revision: 0,
        profileCanonical: caseT,
        elementId: CASE_T.elementId,
        result: "PASS",
        evaluator: { name: "partner-test-harness", version: "2.3" },
        executionRef: "sample:partner-run-0042",
        executedAt: "2025-11-03T00:00:00Z",
        approved: true,
      },
    ],
    mappings: [
      requesterOf("plan-a", "APPLICABLE"),
      requesterOf("order-b", "APPLICABLE"),
      requesterOf("plan-c", "APPLICABLE"),
      requesterOf("order-d", "APPLICABLE"),
      requesterOf("order-e", "APPLICABLE"),
      requesterOf("integration-f", "UNRESOLVED"),
      { artifactName: "case-t", profileCanonical: caseT, elementId: CASE_T.elementId, applicability: "APPLICABLE" },
    ],
  });
}
