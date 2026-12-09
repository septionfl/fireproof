import type {
  ArtifactRevision,
  Assessment,
  CheckRun,
  EvidenceRecord,
  Finding,
  HistoryEntry,
  Recorded,
  Versions,
} from "../../src/app/types";
import type { SpecSnapshot } from "../../src/engine/types";

// Records for the repository tests. Every value is made up, and every call gives fresh objects,
// so a test that changes one cannot reach another.
export const PROFILE = "https://example.org/fhir/StructureDefinition/synthetic-medicationrequest";
export const ELEMENT = "MedicationRequest.requester";

function versions(): Versions {
  return { engine: "0.1.0", evaluator: "1.0.0", normalization: "1.0.0", registry: "1.0.0" };
}

export function specSnapshot(hash: string, overrides: Partial<SpecSnapshot> = {}): SpecSnapshot {
  return {
    hash,
    canonical: PROFILE,
    version: "1.0.0",
    type: "MedicationRequest",
    kind: "resource",
    derivation: "constraint",
    fhirVersion: "4.0.1",
    elements: [
      { id: "MedicationRequest", min: 0, max: "*", types: [], condition: [], sliced: false, otherHash: "other-root" },
      { id: ELEMENT, min: 0, max: 1, types: ["Reference"], condition: ["cg-1"], sliced: false, otherHash: "other-requester" },
    ],
    invariants: [
      {
        key: "cg-1",
        severity: "error",
        human: "Synthetic rule",
        expression: "requester.exists()",
        elementId: "MedicationRequest",
        elementIds: ["MedicationRequest"],
      },
    ],
    ...overrides,
  };
}

export function artifactRevision(hash: string, noteText = "Synthetic: once daily"): ArtifactRevision {
  return { hash, resource: { resourceType: "MedicationRequest", status: "active", note: [{ text: noteText }] } };
}

export function evidenceRecord(id: string, overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id,
    assessmentId: "a_1",
    artifactName: "order-d",
    profileCanonical: PROFILE,
    elementId: ELEMENT,
    artifactHash: "artifact-1",
    specHash: "spec-target",
    constraintHash: "constraint-1",
    proven: { kind: "EXACT", count: 1, intent: "order" },
    evaluator: { name: "contextguard-targeted-check", version: "1.0.0" },
    provenance: { origin: "SERVER_CHECK" },
    createdAt: "2026-12-10T01:00:00.000Z",
    createdBy: "synthetic-account-1",
    ...overrides,
  };
}

export function recorded(overrides: Partial<Recorded> = {}): Recorded {
  return {
    verdict: "REVALIDATE",
    reasonCode: "EVIDENCE_INSUFFICIENT",
    basis: "SERVER_CHECK",
    evidenceIds: ["e_1"],
    artifactHash: "artifact-1",
    targetSpecHash: "spec-target",
    constraintHash: "constraint-1",
    ...overrides,
  };
}

export function historyEntry(at: string, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return { ...recorded(), at, actor: "synthetic-account-1", versions: versions(), trigger: "IMPORT", ...overrides };
}

export function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    assessmentId: "a_1",
    artifactName: "order-d",
    profileCanonical: PROFILE,
    elementId: ELEMENT,
    recorded: recorded(),
    history: [historyEntry("2026-12-10T01:00:00.000Z")],
    revision: 0,
    ...overrides,
  };
}

export function assessment(id: string, overrides: Partial<Assessment> = {}): Assessment {
  return {
    id,
    name: "Synthetic migration",
    origin: "CUSTOM",
    createdAt: "2026-12-10T01:00:00.000Z",
    createdBy: "synthetic-account-1",
    versions: versions(),
    specPairs: [
      {
        profileCanonical: PROFILE,
        sourceHash: "spec-source",
        targetHash: "spec-target",
        label: "CUSTOM",
        sourceProvenance: { sourceUrl: "https://example.org/synthetic/source.json", accessedAt: "2026-12-09" },
        targetProvenance: { sourceUrl: "https://example.org/synthetic/target.json" },
      },
    ],
    changes: [
      {
        profileCanonical: PROFILE,
        changes: [
          { type: "CARDINALITY_CHANGED", elementId: ELEMENT, from: { min: 0, max: "*" }, to: { min: 1, max: 1 }, direction: "MIXED" },
        ],
      },
    ],
    mappings: [
      {
        artifactName: "order-d",
        artifactHash: "artifact-1",
        profileCanonical: PROFILE,
        elementId: ELEMENT,
        applicability: "APPLICABLE",
        findingId: "f_1",
      },
    ],
    revision: 0,
    ...overrides,
  };
}

export function checkRun(at: string, overrides: Partial<CheckRun> = {}): CheckRun {
  return {
    at,
    actor: "synthetic-account-1",
    evidenceId: "e_1",
    artifactHash: "artifact-1",
    specHash: "spec-target",
    constraintHash: "constraint-1",
    evaluatorVersion: "1.0.0",
    result: "ENTAILS",
    ...overrides,
  };
}
