import { expect, test } from "vitest";

import type { EvidenceProvenance, EvidenceRecord, Remediation } from "../../src/app/types";
import type { Change } from "../../src/engine/types";
import {
  BASIS_SHORT,
  CHANGE_CLASS_LABELS,
  SPEC_LOZENGES,
  VERDICT_APPEARANCE,
  chosenValue,
  describeChange,
  evidenceSourceLabel,
  isTooLargeToImport,
  isTooLargeToRevalidate,
  newestFirst,
  recoveryActions,
  specHeading,
  utf8Bytes,
  workItemText,
} from "../../src/frontend/labels";
import { recoveryOf, type AssessmentListItem, type WorkItemView } from "../../src/resolvers/views";

// Produces: every value below is the plan's, and the mapping gives the first label of
// the change classes.
test("every verdict has the appearance that the plan gives it", () => {
  expect(VERDICT_APPEARANCE).toEqual({
    RETAINED: "success",
    VERIFIED: "success",
    CONFLICT: "removed",
    REVALIDATE: "moved",
    UNKNOWN: "default",
    NOT_APPLICABLE: "default",
  });
});

test("every label of a specification has its lozenge text", () => {
  expect(SPEC_LOZENGES).toEqual({
    PUBLISHED: "Published HL7 US Core",
    SYNTHETIC: "Synthetic specification",
    CUSTOM: "Custom specification (source not verified)",
  });
});

test("every basis has its short name", () => {
  expect(BASIS_SHORT).toEqual({ SERVER_CHECK: "Server check", ADMIN_ATTESTED: "Admin-attested", SIMULATED: "Simulated" });
});

// The first class is MAPPED_SUPPORTED, "Supported changes on mapped claims", where the plan
// has MAPPED_EVALUATED.
test("every class of change has its label", () => {
  expect(CHANGE_CLASS_LABELS).toEqual({
    MAPPED_SUPPORTED: "Supported changes on mapped claims",
    MAPPED_UNRESOLVED: "On mapped claims that need context",
    SUPPORTED_UNMAPPED: "Supported, but no claim is mapped",
    NOT_EVALUATED: "Not evaluated by ContextGuard",
  });
});

test.each([
  { label: "PUBLISHED" as const, heading: "US Core 3.1.1 → 6.1.0" },
  { label: "SYNTHETIC" as const, heading: "Specification 3.1.1 → 6.1.0" },
  { label: "CUSTOM" as const, heading: "Specification 3.1.1 → 6.1.0" },
])("the heading of a $label specification is $heading", ({ label, heading }) => {
  expect(specHeading({ label, sourceVersion: "3.1.1", targetVersion: "6.1.0" })).toBe(heading);
});

// Copy describeChange.
test.each<{ name: string; change: Change; text: string }>([
  {
    name: "the requester of Case R",
    change: { type: "CARDINALITY_CHANGED", elementId: "MedicationRequest.requester", from: { min: 1, max: 1 }, to: { min: 0, max: 1 }, direction: "RELAXED" },
    text: "MedicationRequest.requester: 1..1 → 0..1 (relaxed)",
  },
  {
    name: "a cardinality without an upper bound",
    change: { type: "CARDINALITY_CHANGED", elementId: "MedicationRequest.dosageInstruction", from: { min: 0, max: "*" }, to: { min: 1, max: "*" }, direction: "TIGHTENED" },
    text: "MedicationRequest.dosageInstruction: 0..* → 1..* (tightened)",
  },
  {
    name: "a cardinality that changed both ways",
    change: { type: "CARDINALITY_CHANGED", elementId: "MedicationRequest.note", from: { min: 0, max: 1 }, to: { min: 1, max: "*" }, direction: "MIXED" },
    text: "MedicationRequest.note: 0..1 → 1..* (mixed)",
  },
  {
    name: "a changed condition",
    change: { type: "CONDITION_CHANGED", elementId: "MedicationRequest.requester", from: [], to: ["us-core-21"] },
    text: "MedicationRequest.requester: required-when rule changed",
  },
  {
    name: "an added invariant that is supported",
    change: { type: "INVARIANT_ADDED", key: "us-core-21", elementId: "MedicationRequest", supported: true },
    text: "Invariant us-core-21 added on MedicationRequest",
  },
  {
    name: "an added invariant that is not supported",
    change: { type: "INVARIANT_ADDED", key: "syn-1", elementId: "MedicationRequest", supported: false },
    text: "Invariant syn-1 added on MedicationRequest (not evaluated)",
  },
  {
    name: "a removed invariant",
    change: { type: "INVARIANT_REMOVED", key: "syn-1", elementId: "MedicationRequest", supported: true },
    text: "Invariant syn-1 removed on MedicationRequest",
  },
  {
    name: "a changed invariant that is not supported",
    change: { type: "INVARIANT_CHANGED", key: "syn-1", elementId: "MedicationRequest", supported: false },
    text: "Invariant syn-1 changed on MedicationRequest (not evaluated)",
  },
  { name: "an added element", change: { type: "ELEMENT_ADDED", elementId: "MedicationRequest.medication" }, text: "MedicationRequest.medication added" },
  { name: "a removed element", change: { type: "ELEMENT_REMOVED", elementId: "MedicationRequest.medication" }, text: "MedicationRequest.medication removed" },
  {
    name: "another change of the definition",
    change: { type: "UNSUPPORTED_FIELD_CHANGED", elementId: "MedicationRequest.status" },
    text: "MedicationRequest.status: other definition changed (not evaluated)",
  },
])("describeChange of $name", ({ change, text }) => {
  expect(describeChange(change)).toBe(text);
});

const TO_DO = { statusName: "To Do", category: "new" as const };

// The screen supplies five of the texts, and the duplicate rule supplies the one of a duplicate.
test.each<{ name: string; workItem: WorkItemView; text: string }>([
  { name: "an issue", workItem: { key: "MHI-1", status: TO_DO, forCurrentRevision: true }, text: "MHI-1" },
  { name: "NONE", workItem: "NONE", text: "—" },
  { name: "PENDING", workItem: "PENDING", text: "Creating…" },
  { name: "UNCERTAIN", workItem: "UNCERTAIN", text: "Status unknown" },
  { name: "UNAVAILABLE", workItem: "UNAVAILABLE", text: "Unavailable" },
  { name: "DUPLICATE", workItem: "DUPLICATE", text: "Multiple work items" },
])("the work item text of $name is $text", ({ workItem, text }) => {
  expect(workItemText(workItem)).toBe(text);
});

test("utf8Bytes counts bytes, not characters", () => {
  expect(utf8Bytes("é")).toBe(2);
  expect(utf8Bytes("order")).toBe(5);
});

// What is measured is the payload as it is sent, {"bundleJson": text}, which is what the
// resolver measures against the same limit. The envelope adds 17 bytes to a text without
// characters that JSON escapes.
test.each([
  { name: "an envelope of exactly 400,000 bytes", text: "x".repeat(399_983), tooLarge: false },
  { name: "an envelope of 400,001 bytes", text: "x".repeat(399_984), tooLarge: true },
  { name: "a text below the limit whose escaped form is above it", text: '"'.repeat(199_992), tooLarge: true },
  { name: "a text of two-byte characters whose envelope is 400,001 bytes", text: "é".repeat(199_992), tooLarge: true },
  { name: "a text of two-byte characters whose envelope is 399,999 bytes", text: "é".repeat(199_991), tooLarge: false },
])("$name is too large to import: $tooLarge", ({ text, tooLarge }) => {
  expect(isTooLargeToImport(text)).toBe(tooLarge);
});

const NOW = "2026-12-12T03:02:00.000Z";
const PENDING_TIMEOUT_MS = 60_000;

function pendingSince(startedAt: string): Remediation {
  return { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt, forArtifactHash: "a".repeat(64) };
}

function uncertainUntil(retryNotBefore: string): Remediation {
  return { state: "UNCERTAIN", correlationKey: "0123456789ab", since: "2026-12-12T03:00:00.000Z", retryNotBefore, forArtifactHash: "a".repeat(64) };
}

// The recovery is the one that getFinding answers with
// (recoveryOf), and the two actions are offered from retryNotBefore on, for both states.
// Nothing is offered for a work item that has no open outcome.
test.each<{ name: string; remediation: Remediation | undefined; actions: string[] }>([
  { name: "a create that started 120 seconds ago (R10)", remediation: pendingSince("2026-12-12T03:00:00.000Z"), actions: ["CHECK_AGAIN", "CREATE_ANYWAY"] },
  { name: "a create that started 10 seconds ago (R10)", remediation: pendingSince("2026-12-12T03:01:50.000Z"), actions: [] },
  { name: "a create that started exactly 60 seconds ago", remediation: pendingSince("2026-12-12T03:01:00.000Z"), actions: ["CHECK_AGAIN", "CREATE_ANYWAY"] },
  { name: "an unknown outcome whose time has come", remediation: uncertainUntil("2026-12-12T03:01:00.000Z"), actions: ["CHECK_AGAIN", "CREATE_ANYWAY"] },
  { name: "an unknown outcome whose time is now", remediation: uncertainUntil(NOW), actions: ["CHECK_AGAIN", "CREATE_ANYWAY"] },
  { name: "an unknown outcome whose time has not come", remediation: uncertainUntil("2026-12-12T03:02:00.001Z"), actions: [] },
  {
    name: "a created work item",
    remediation: { state: "CREATED", correlationKey: "0123456789ab", issueId: "10000", issueKey: "MHI-1", createdAt: "2026-12-12T03:00:00.000Z", forArtifactHash: "a".repeat(64) },
    actions: [],
  },
  { name: "no work item", remediation: undefined, actions: [] },
])("the recovery actions for $name are $actions", ({ remediation, actions }) => {
  expect(recoveryActions(recoveryOf(remediation, PENDING_TIMEOUT_MS), NOW)).toEqual(actions);
});

function assessmentOf(id: string, createdAt: string): AssessmentListItem {
  return { id, name: "Synthetic", origin: "CUSTOM", createdAt, specs: [] };
}

// Home opens the assessment that was created last, whatever the order of the list
// is. The times are in the canonical form, where a later instant is a greater text.
test("the assessments are put newest first by createdAt, not by their place in the list", () => {
  const first = assessmentOf("a_1", "2026-12-10T09:00:00.000Z");
  const second = assessmentOf("a_2", "2026-12-12T03:00:00.000Z");
  const third = assessmentOf("a_3", "2026-12-11T23:59:59.999Z");
  const listed = [first, second, third];

  expect(newestFirst(listed).map((item) => item.id)).toEqual(["a_2", "a_3", "a_1"]);
  expect(listed.map((item) => item.id)).toEqual(["a_1", "a_2", "a_3"]);
  expect(newestFirst([])).toEqual([]);
});

const FILTERS = [
  { label: "All", value: "ALL" },
  { label: "Needs action", value: "NEEDS_ACTION" },
] as const;

// What a Select reports comes from the host page over the bridge, so it is not one of the
// objects that were given as options, and nothing of it is taken on trust.
test.each<{ name: string; chosen: unknown; value: string | undefined }>([
  { name: "a copy of an option", chosen: { label: "Needs action", value: "NEEDS_ACTION" }, value: "NEEDS_ACTION" },
  { name: "an option with another label", chosen: { label: "Other", value: "ALL" }, value: "ALL" },
  { name: "a value that no option has", chosen: { label: "Needs context", value: "NEEDS_CONTEXT" }, value: undefined },
  { name: "a value that is no text", chosen: { label: "All", value: 0 }, value: undefined },
  { name: "a cleared selection", chosen: null, value: undefined },
  { name: "a text", chosen: "ALL", value: undefined },
  { name: "a list of options", chosen: [{ label: "All", value: "ALL" }], value: undefined },
])("the chosen value of $name is $value", ({ chosen, value }) => {
  expect(chosenValue(FILTERS, chosen)).toBe(value);
});

function evidenceFrom(provenance: EvidenceProvenance): EvidenceRecord {
  return {
    id: "e".repeat(64),
    assessmentId: "a".repeat(64),
    artifactName: "case-t",
    profileCanonical: "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
    elementId: "MedicationRequest.dosageInstruction",
    artifactHash: "1".repeat(64),
    specHash: "2".repeat(64),
    constraintHash: "3".repeat(64),
    proven: { kind: "EXACT", count: 0 },
    evaluator: { name: "contextguard-cardinality", version: "1.0.0" },
    provenance,
    createdAt: "2026-12-12T03:00:00.000Z",
    createdBy: "synthetic-account-1",
  };
}

const EXTERNAL_RUN = { executionRef: "synthetic-run-1", executedAt: "2026-12-01T00:00:00.000Z" };

// An attestation that nobody approved is not called attested.
test.each<{ name: string; provenance: EvidenceProvenance; label: string }>([
  { name: "a check of the server", provenance: { origin: "SERVER_CHECK" }, label: "Server check" },
  {
    name: "an attestation that an admin approved",
    provenance: { origin: "ADMIN_ATTESTED", approvedBy: "synthetic-account-2", ...EXTERNAL_RUN },
    label: "Admin-attested external evidence",
  },
  { name: "an attestation that nobody approved", provenance: { origin: "ADMIN_ATTESTED", ...EXTERNAL_RUN }, label: "Unapproved external evidence" },
  { name: "simulated evidence", provenance: { origin: "SIMULATED", ...EXTERNAL_RUN }, label: "Simulated external evidence" },
])("the source of $name is named as the plan names it", ({ provenance, label }) => {
  expect(evidenceSourceLabel(evidenceFrom(provenance))).toBe(label);
});

// The limit is on the envelope that is sent, { findingId, revisionJson }, and not on the
// text of the revision. The id of a finding has 34 characters, so the envelope adds 68 bytes to an ASCII text.
test.each([
  { name: "an envelope of exactly 110,000 bytes", revisionJson: "x".repeat(109_932), isTooLarge: false },
  { name: "an envelope of 110,001 bytes", revisionJson: "x".repeat(109_933), isTooLarge: true },
  { name: "a text below the limit whose quotes are escaped in the envelope", revisionJson: '"'.repeat(60_000), isTooLarge: true },
  { name: "a text below the limit in characters and above it in bytes", revisionJson: "é".repeat(60_000), isTooLarge: true },
])("a revision in $name is too large to revalidate: $isTooLarge", ({ revisionJson, isTooLarge }) => {
  const findingId = `f_${"0".repeat(32)}`;
  expect(utf8Bytes(JSON.stringify({ findingId, revisionJson })) > 110_000).toBe(isTooLarge);
  expect(isTooLargeToRevalidate(findingId, revisionJson)).toBe(isTooLarge);
});
