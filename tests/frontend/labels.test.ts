import { expect, test } from "vitest";

import { utf8Bytes } from "../../src/app/payload-bytes";
import type { EvidenceProvenance, EvidenceRecord, Remediation } from "../../src/app/types";
import { gateOutputOf } from "../../src/ci/gate";
import { describeConstraint } from "../../src/engine/explain";
import { BLOCKING_VERDICTS, GROUP_LABELS, blockingVerdicts } from "../../src/engine/group";
import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "../../src/engine/registry-data";
import type { Change, ConditionalRule, Constraint, MaxCard, Verdict } from "../../src/engine/types";
import {
  ASSURANCE_AGENT,
  GROUP_HINTS,
  PROFILE_NAMES,
  claimLine,
  invariantLine,
  profileName,
  BASIS_SHORT,
  CHANGE_CLASS_LABELS,
  SPEC_LOZENGES,
  VERDICT_APPEARANCE,
  breakableClaim,
  cardinalityGloss,
  chosenValue,
  claimHeading,
  claimName,
  describeChange,
  displayOrder,
  evidenceSourceLabel,
  formatTime,
  isTooLargeToImport,
  isTooLargeToImportResources,
  isTooLargeToRevalidate,
  assessmentOptions,
  newestFirst,
  nextStepText,
  questionForAgent,
  recommendedAction,
  recoveryActions,
  resourceLineText,
  ruleText,
  specHeading,
  workItemText,
} from "../../src/frontend/labels";
import { recoveryOf, type AssessmentListItem, type FindingRow, type WorkItemView } from "../../src/resolvers/views";

test("every verdict has its appearance", () => {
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

// The first class is MAPPED_SUPPORTED, "Supported changes on mapped claims".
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

// What is measured is the payload as it is sent, {"bundleJson": text}, which is what the resolver
// measures against the same limit. The envelope adds 17 bytes to a text without characters that
// JSON escapes.
test.each([
  { name: "an envelope of exactly 400,000 bytes", text: "x".repeat(399_983), tooLarge: false },
  { name: "an envelope of 400,001 bytes", text: "x".repeat(399_984), tooLarge: true },
  { name: "a text below the limit whose escaped form is above it", text: '"'.repeat(199_992), tooLarge: true },
  { name: "a text of two-byte characters whose envelope is 400,001 bytes", text: "é".repeat(199_992), tooLarge: true },
  { name: "a text of two-byte characters whose envelope is 399,999 bytes", text: "é".repeat(199_991), tooLarge: false },
])("$name is too large to import: $tooLarge", ({ text, tooLarge }) => {
  expect(isTooLargeToImport(text)).toBe(tooLarge);
});

// The resources are sent as {"resourcesText": text, "against": version}. Both versions have six
// letters, so the envelope adds 39 bytes to a text without characters that JSON escapes.
test.each([
  { name: "an envelope of exactly 400,000 bytes", text: "x".repeat(399_961), against: "TARGET", tooLarge: false },
  { name: "an envelope of 400,001 bytes", text: "x".repeat(399_962), against: "SOURCE", tooLarge: true },
  { name: "a text below the limit whose escaped form is above it", text: '"'.repeat(199_981), against: "TARGET", tooLarge: true },
  { name: "a text of two-byte characters whose envelope is 400,001 bytes", text: "é".repeat(199_981), against: "SOURCE", tooLarge: true },
] as const)("resources in $name are too large to import: $tooLarge", ({ text, against, tooLarge }) => {
  expect(isTooLargeToImportResources(text, against)).toBe(tooLarge);
});

test.each([
  { line: { position: 1, intent: "order", hasRequester: true }, text: "1. Intent order, requester present" },
  { line: { position: 2, intent: "plan", hasRequester: false }, text: "2. Intent plan, requester missing" },
  { line: { position: 3, intent: undefined, hasRequester: true }, text: "3. Intent missing or not a FHIR code, requester present" },
  { line: { position: 4, intent: undefined, hasRequester: false }, text: "4. Intent missing or not a FHIR code, requester missing" },
])("the preview line of a resource is $text", ({ line, text }) => {
  expect(resourceLineText(line)).toBe(text);
});

const NOW = "2026-12-12T03:02:00.000Z";
const PENDING_TIMEOUT_MS = 60_000;

function pendingSince(startedAt: string): Remediation {
  return { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt, forArtifactHash: "a".repeat(64) };
}

function uncertainUntil(retryNotBefore: string): Remediation {
  return { state: "UNCERTAIN", correlationKey: "0123456789ab", since: "2026-12-12T03:00:00.000Z", retryNotBefore, forArtifactHash: "a".repeat(64) };
}

// The recovery is the one that getFinding answers with (recoveryOf), and the two actions are
// offered from retryNotBefore on, for both states. Nothing is offered for a work item that has no
// open outcome.
test.each<{ name: string; remediation: Remediation | undefined; actions: string[] }>([
  { name: "a create that started 120 seconds ago", remediation: pendingSince("2026-12-12T03:00:00.000Z"), actions: ["CHECK_AGAIN", "CREATE_ANYWAY"] },
  { name: "a create that started 10 seconds ago", remediation: pendingSince("2026-12-12T03:01:50.000Z"), actions: [] },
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

// Home opens the assessment that was created last, whatever the order of the list is. The times are
// in the canonical form, where a later instant is a greater text.
test("the assessments are put newest first by createdAt, not by their place in the list", () => {
  const first = assessmentOf("a_1", "2026-12-10T09:00:00.000Z");
  const second = assessmentOf("a_2", "2026-12-12T03:00:00.000Z");
  const third = assessmentOf("a_3", "2026-12-11T23:59:59.999Z");
  const listed = [first, second, third];

  expect(newestFirst(listed).map((item) => item.id)).toEqual(["a_2", "a_3", "a_1"]);
  expect(listed.map((item) => item.id)).toEqual(["a_1", "a_2", "a_3"]);
  expect(newestFirst([])).toEqual([]);
});

function tightening(id: string, createdAt: string): AssessmentListItem {
  return { ...assessmentOf(id, createdAt), name: "Synthetic tightening" };
}

const SAMPLE_OF_03_00: AssessmentListItem = { ...assessmentOf("a_0", "2026-12-12T03:00:00.000Z"), name: "Meridian sample migration", origin: "BUNDLED" };

// The option of an assessment is its name and its time, newest first.
test("the options of the Select are the assessments newest first, each with its name and its time", () => {
  expect(assessmentOptions([SAMPLE_OF_03_00, tightening("a_1", "2026-12-12T03:01:00.000Z")], "en-GB", "UTC")).toEqual([
    { label: "Synthetic tightening · 12 Dec 2026, 03:01", value: "a_1" },
    { label: "Meridian sample migration · 12 Dec 2026, 03:00", value: "a_0" },
  ]);
  expect(assessmentOptions([], "en-GB", "UTC")).toEqual([]);
});

// Labels that would be the same have the time with its second, and the other labels stay as they
// are.
test("two assessments with one name in one minute have the second in the time of their options", () => {
  const listed = [tightening("a_1", "2026-12-12T03:01:00.000Z"), SAMPLE_OF_03_00, tightening("a_2", "2026-12-12T03:01:25.000Z")];

  expect(assessmentOptions(listed, "en-GB", "UTC")).toEqual([
    { label: "Synthetic tightening · 12 Dec 2026, 03:01:25", value: "a_2" },
    { label: "Synthetic tightening · 12 Dec 2026, 03:01:00", value: "a_1" },
    { label: "Meridian sample migration · 12 Dec 2026, 03:00", value: "a_0" },
  ]);
});

// Labels that are still the same are numbered in the order of createdAt, and the first of them has
// no number.
test("assessments with one name in one second are numbered in the order in which they were created", () => {
  const listed = [tightening("a_3", "2026-12-12T03:01:25.900Z"), tightening("a_1", "2026-12-12T03:01:25.100Z"), tightening("a_2", "2026-12-12T03:01:25.500Z")];

  expect(assessmentOptions(listed, "en-GB", "UTC")).toEqual([
    { label: "Synthetic tightening · 12 Dec 2026, 03:01:25 (3)", value: "a_3" },
    { label: "Synthetic tightening · 12 Dec 2026, 03:01:25 (2)", value: "a_2" },
    { label: "Synthetic tightening · 12 Dec 2026, 03:01:25", value: "a_1" },
  ]);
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
])("the source of $name is named by its origin and its approval", ({ provenance, label }) => {
  expect(evidenceSourceLabel(evidenceFrom(provenance))).toBe(label);
});

// The limit is on the envelope that is sent, { findingId, revisionJson, expectedArtifactHash }, and
// not on the text of the revision. The id of a finding has 34 characters and the hash of an artifact
// 64, so the envelope adds 158 bytes to an ASCII text.
test.each([
  { name: "an envelope of exactly 110,000 bytes", revisionJson: "x".repeat(109_842), isTooLarge: false },
  { name: "an envelope of 110,001 bytes", revisionJson: "x".repeat(109_843), isTooLarge: true },
  { name: "a text below the limit whose quotes are escaped in the envelope", revisionJson: '"'.repeat(60_000), isTooLarge: true },
  { name: "a text below the limit in characters and above it in bytes", revisionJson: "é".repeat(60_000), isTooLarge: true },
])("a revision in $name is too large to revalidate: $isTooLarge", ({ revisionJson, isTooLarge }) => {
  const findingId = `f_${"0".repeat(32)}`;
  const expectedArtifactHash = "0".repeat(64);
  expect(utf8Bytes(JSON.stringify({ findingId, revisionJson, expectedArtifactHash })) > 110_000).toBe(isTooLarge);
  expect(isTooLargeToRevalidate(findingId, revisionJson, expectedArtifactHash)).toBe(isTooLarge);
});

// The UI pass from here on. Every text and every order below is the one of that spec.

function findingRow(id: string, verdict: Verdict, artifactName: string, elementId: string): FindingRow {
  return { id, verdict, artifactName, elementId, reasonCode: "EVIDENCE_INSUFFICIENT", basis: null, explanation: "", stale: false, workItem: "NONE" };
}

// A confirmed conflict first, then what needs a check, then what needs context, then the rest;
// within one of the four by the name of the artifact, then the claim, then the id.
test("the rows of an assessment are shown with the conflicts first, then by artifact, claim and id", () => {
  const rows = [
    findingRow("f_07", "RETAINED", "plan-a", "MedicationRequest.requester"),
    findingRow("f_06", "NOT_APPLICABLE", "order-b", "MedicationRequest.requester"),
    findingRow("f_05", "UNKNOWN", "integration-f", "MedicationRequest.requester"),
    findingRow("f_04", "REVALIDATE", "order-e", "MedicationRequest.requester"),
    findingRow("f_03", "REVALIDATE", "case-t", "MedicationRequest.dosageInstruction"),
    findingRow("f_02", "VERIFIED", "order-d", "MedicationRequest.requester"),
    findingRow("f_01", "CONFLICT", "order-d", "MedicationRequest.dosageInstruction"),
  ];

  expect(displayOrder(rows).map((row) => row.id)).toEqual(["f_01", "f_03", "f_04", "f_05", "f_06", "f_02", "f_07"]);
  // The rows that were given keep their order.
  expect(rows.map((row) => row.id)).toEqual(["f_07", "f_06", "f_05", "f_04", "f_03", "f_02", "f_01"]);
  expect(displayOrder([])).toEqual([]);
});

test("rows of one verdict and one artifact are ordered by their claim, and then by their id", () => {
  const rows = [
    findingRow("f_b", "CONFLICT", "case-t", "MedicationRequest.requester"),
    findingRow("f_c", "CONFLICT", "case-t", "MedicationRequest.dosageInstruction"),
    findingRow("f_a", "CONFLICT", "case-t", "MedicationRequest.requester"),
  ];

  expect(displayOrder(rows).map((row) => row.id)).toEqual(["f_c", "f_a", "f_b"]);
});

// The texts are compared as they are, not by a locale, where "a" would stand before "Z" and "ä"
// beside "a". The order is the same in every browser.
test("the names of the artifacts are compared as texts, not by a locale", () => {
  const rows = [findingRow("f_1", "RETAINED", "artifact", ""), findingRow("f_2", "RETAINED", "Zeta", ""), findingRow("f_3", "RETAINED", "ärtifact", ""), findingRow("f_4", "RETAINED", "b", "")];

  expect(displayOrder(rows).map((row) => row.artifactName)).toEqual(["Zeta", "artifact", "b", "ärtifact"]);
});

const OPEN_WORK_ITEM: WorkItemView = { key: "MHI-1", status: TO_DO, forCurrentRevision: true };
const DONE_WORK_ITEM: WorkItemView = { key: "MHI-1", status: { statusName: "Done", category: "done" }, forCurrentRevision: true };
const CHECK_FIRST = "Check whether the work item was created before you try again.";
const UPDATE_WITH_THE_FIX = "Update the artifact with the fix, then revalidate.";
const RUN_THE_CHECK = "Run the selected check to see whether the evidence still holds.";

// The table of the panel, row by row and in its order. The button of the action is the one button
// of the panel that is primary.
test.each<{ name: string; finding: Parameters<typeof recommendedAction>[0]; action: ReturnType<typeof recommendedAction>; text: string }>([
  {
    name: "a conflict whose work item has an open outcome",
    finding: { verdict: "CONFLICT", workItem: "UNCERTAIN", hasRecovery: true, offersCreate: false, offersCheck: true },
    action: undefined,
    text: CHECK_FIRST,
  },
  {
    name: "a finding to revalidate whose work item is being created",
    finding: { verdict: "REVALIDATE", workItem: "PENDING", hasRecovery: true, offersCreate: false, offersCheck: true },
    action: undefined,
    text: CHECK_FIRST,
  },
  {
    name: "a conflict without a work item, for a user who can create one",
    finding: { verdict: "CONFLICT", workItem: "NONE", hasRecovery: false, offersCreate: true, offersCheck: true },
    action: "CREATE_WORK_ITEM",
    text: "Create a work item to track the fix, then update the artifact and revalidate.",
  },
  {
    name: "a conflict whose work item is Done",
    finding: { verdict: "CONFLICT", workItem: DONE_WORK_ITEM, hasRecovery: false, offersCreate: false, offersCheck: true },
    action: "REVALIDATE",
    text: "The work item is Done, but no passing check proves the fix. Update the artifact and revalidate.",
  },
  {
    name: "a conflict whose work item is not Done",
    finding: { verdict: "CONFLICT", workItem: OPEN_WORK_ITEM, hasRecovery: false, offersCreate: false, offersCheck: true },
    action: "REVALIDATE",
    text: UPDATE_WITH_THE_FIX,
  },
  {
    name: "a conflict without a work item, for a user who cannot create one",
    finding: { verdict: "CONFLICT", workItem: "NONE", hasRecovery: false, offersCreate: false, offersCheck: true },
    action: "REVALIDATE",
    text: UPDATE_WITH_THE_FIX,
  },
  {
    name: "a conflict whose work item Jira does not show",
    finding: { verdict: "CONFLICT", workItem: "UNAVAILABLE", hasRecovery: false, offersCreate: false, offersCheck: true },
    action: "REVALIDATE",
    text: UPDATE_WITH_THE_FIX,
  },
  {
    name: "a finding to revalidate whose check can be run",
    finding: { verdict: "REVALIDATE", workItem: "NONE", hasRecovery: false, offersCreate: true, offersCheck: true },
    action: "RUN_CHECK",
    text: RUN_THE_CHECK,
  },
  {
    name: "a finding to revalidate that offers no check",
    finding: { verdict: "REVALIDATE", workItem: "NONE", hasRecovery: false, offersCreate: true, offersCheck: false },
    action: undefined,
    text: RUN_THE_CHECK,
  },
  {
    name: "a finding without enough context",
    finding: { verdict: "UNKNOWN", workItem: "NONE", hasRecovery: false, offersCreate: false, offersCheck: true },
    action: undefined,
    text: "ContextGuard cannot decide this claim. Confirm with the integration owner whether it applies.",
  },
  { name: "a check that passed", finding: { verdict: "VERIFIED", workItem: DONE_WORK_ITEM, hasRecovery: false, offersCreate: false, offersCheck: true }, action: undefined, text: "No action needed." },
  { name: "evidence that is retained", finding: { verdict: "RETAINED", workItem: "NONE", hasRecovery: false, offersCreate: false, offersCheck: true }, action: undefined, text: "No action needed." },
  { name: "a claim out of scope", finding: { verdict: "NOT_APPLICABLE", workItem: "NONE", hasRecovery: false, offersCreate: false, offersCheck: false }, action: undefined, text: "No action needed." },
])("the next step of $name is $action, with its fixed text", ({ finding, action, text }) => {
  expect(recommendedAction(finding)).toBe(action);
  expect(nextStepText(finding)).toBe(text);
});

// What a cardinality means, for the five that have a meaning.
test.each<{ min: number; max: MaxCard; gloss: string | undefined }>([
  { min: 0, max: 0, gloss: "not allowed" },
  { min: 0, max: 1, gloss: "optional, at most one" },
  { min: 0, max: "*", gloss: "optional, any number" },
  { min: 1, max: 1, gloss: "required, exactly one" },
  { min: 1, max: "*", gloss: "required, one or more" },
  { min: 0, max: 2, gloss: undefined },
  { min: 2, max: "*", gloss: undefined },
  { min: 1, max: 3, gloss: undefined },
])("the meaning of a cardinality from $min to $max is $gloss", ({ min, max, gloss }) => {
  expect(cardinalityGloss(min, max)).toBe(gloss);
});

function element(min: number, max: MaxCard, conditional?: ConditionalRule): Constraint {
  return {
    kind: "ELEMENT",
    profileCanonical: "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
    elementId: "MedicationRequest.dosageInstruction",
    min,
    max,
    representation: "ARRAY",
    valueKind: "complex",
    allowedTypes: ["Dosage"],
    ...(conditional === undefined ? {} : { conditional }),
  };
}

const US_CORE_21: ConditionalRule = {
  invariantKey: "us-core-21",
  field: "intent",
  values: ["order", "original-order", "reflex-order", "filler-order", "instance-order"],
  validValues: ["proposal", "plan", "order", "original-order", "reflex-order", "filler-order", "instance-order", "option"],
};

// The meaning stands after the cardinality, and before the condition of a rule that has one. The
// engine words the rule (describeConstraint), and its text is not changed.
test.each<{ name: string; constraint: Constraint; text: string }>([
  { name: "a required element", constraint: element(1, "*"), text: "1..* (required, one or more)" },
  {
    name: "a rule with a condition",
    constraint: element(0, 1, US_CORE_21),
    text: "0..1 (optional, at most one); required when intent is one of: order, original-order, reflex-order, filler-order, instance-order (us-core-21)",
  },
  { name: "a cardinality without a meaning", constraint: element(2, 5), text: "2..5" },
  {
    name: "a rule that is not evaluated",
    constraint: { kind: "UNSUPPORTED", profileCanonical: "https://example.org/fhir/StructureDefinition/x", elementId: "X.y", detail: "slicing is not evaluated" },
    text: "Not evaluated: slicing is not evaluated",
  },
])("the line of $name is $text", ({ constraint, text }) => {
  expect(ruleText(constraint, describeConstraint(constraint))).toBe(text);
});

// A time is shown as a date and a time of the reader. ICU puts U+202F before "AM" from version 72
// on, and a space before it.
test("a time is shown with a medium date and a short time, in the locale and the zone that are given", () => {
  expect(formatTime("2026-12-17T03:42:00.000Z", "en-US", "UTC").replaceAll("\u202F", " ")).toBe("Dec 17, 2026, 3:42 AM");
  expect(formatTime("2026-12-17T03:42:00.000Z", "en-US", "Asia/Jakarta").replaceAll("\u202F", " ")).toBe("Dec 17, 2026, 10:42 AM");
  expect(formatTime("2026-12-31T23:30:00.000Z", "en-GB", "Asia/Jakarta")).toBe("1 Jan 2027, 06:30");
});

test("a time without a locale and a zone is the one of the reader", () => {
  const ofTheReader = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date("2026-12-17T03:42:00.000Z"));

  expect(formatTime("2026-12-17T03:42:00.000Z")).toBe(ofTheReader);
});

// A day that the calendar does not have is no time. Date reads 30 February as 2 March, and 29
// February of 2026, which is no leap year, as 1 March. A text that does not begin with a day in the
// stored form has no day to check, and is no time.
test.each(["", "not a time", "2026-13-45T00:00:00.000Z", "2026-02-30T03:42:00.000Z", "2026-02-29T03:42:00.000Z", "12/17/2026", "0000-01-01T03:42:00.000Z"])("a text that is no time is shown as it is: %j", (text) => {
  expect(formatTime(text)).toBe(text);
  expect(formatTime(text, "en-US", "UTC")).toBe(text);
});

// Date.UTC reads the years 0 to 99 as 1900 to 1999, so a day of the years 0001 to 0099 would be
// taken for a day that the calendar does not have. A stored time has a year from 0001 to 9999, so
// the year 0000 is no time.
test.each(["0001-01-01T03:42:00.000Z", "0099-02-28T03:42:00.000Z"])("a time of a year before 0100 is shown as Intl.DateTimeFormat shows it: %s", (iso) => {
  const direct = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(iso));

  expect(formatTime(iso, "en-US", "UTC")).toBe(direct);
  expect(direct).not.toBe(iso);
});

test("29 February of a leap year is a time", () => {
  expect(formatTime("2028-02-29T03:42:00.000Z", "en-US", "UTC").replaceAll("\u202F", " ")).toBe("Feb 29, 2028, 3:42 AM");
});

// A zero-width space (U+200B) after every dot, so that the cell of a claim breaks after a dot and
// not within a word.
test("the claim of a cell can break after every dot, and reads as before", () => {
  expect(breakableClaim("MedicationRequest.dosageInstruction")).toBe("MedicationRequest.\u200BdosageInstruction");
  expect(breakableClaim("MedicationRequest.dispenseRequest.quantity")).toBe("MedicationRequest.\u200BdispenseRequest.\u200Bquantity");
  expect(breakableClaim("MedicationRequest")).toBe("MedicationRequest");
  expect(breakableClaim("MedicationRequest.dosageInstruction").replaceAll("\u200B", "")).toBe("MedicationRequest.dosageInstruction");
});

// The two claims of the sample have a name that a reader understands, word for word. Any other path
// has none, and is shown as it is.
test("claimName names the requester and the dosage instructions, and no other path", () => {
  expect(claimName("MedicationRequest.requester")).toBe("Who requested the medication");
  expect(claimName("MedicationRequest.dosageInstruction")).toBe("Dosage instructions");
  expect(["MedicationRequest.intent", "MedicationRequest.requester.reference", "medicationrequest.requester", "MedicationRequest", ""].map((path) => claimName(path))).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

// The path of a claim is a text of a bundle. Every object has members by these names, and a name
// that was read from an object would be one of them.
test("claimName has no name for a path that is the name of a member of every object", () => {
  expect(["constructor", "toString", "hasOwnProperty", "__proto__"].map((path) => claimName(path))).toEqual([undefined, undefined, undefined, undefined]);
});

test("claimHeading names a claim in its artifact by its name, or by its path where it has no name", () => {
  expect(claimHeading("MedicationRequest.dosageInstruction", "case-t")).toBe("Dosage instructions in case-t");
  expect(claimHeading("MedicationRequest.requester", "order-d")).toBe("Who requested the medication in order-d");
  expect(claimHeading("MedicationRequest.intent", "x")).toBe("MedicationRequest.intent in x");
});

// The question that the button of the assessment page hands to the agent, word for word, and the
// agent that it opens.
test("the question for the agent names the Jira project by its key", () => {
  expect(questionForAgent("MHI")).toBe("Summarize the ContextGuard assessment for Jira project MHI: which claims need action, and which work items are Done in Jira but not verified.");
});

test("the agent that the page opens has the key and the name of the agent module", () => {
  expect(ASSURANCE_AGENT).toStrictEqual({ agentKey: "contextguard-assistant", agentName: "ContextGuard Assurance Agent" });
});

const EVERY_VERDICT: readonly Verdict[] = ["RETAINED", "VERIFIED", "REVALIDATE", "CONFLICT", "UNKNOWN", "NOT_APPLICABLE"];

// The letters of a failing gate's output. A verdict that does not block has none, so a wrong
// blocking verdict makes an output that the gate does not have.
const GATE_LETTERS: Record<Verdict, string> = { CONFLICT: "c", REVALIDATE: "r", UNKNOWN: "u", RETAINED: "-", VERIFIED: "-", NOT_APPLICABLE: "-" };

// Every subset of the verdicts, by the bits of its number.
function subsetsOf(verdicts: readonly Verdict[]): Verdict[][] {
  return Array.from({ length: 2 ** verdicts.length }, (_, bits) => verdicts.filter((_, place) => (bits >> place) % 2 === 1));
}

test("blockingVerdicts names each blocking verdict once, in the order CONFLICT, REVALIDATE, UNKNOWN", () => {
  expect(BLOCKING_VERDICTS).toEqual(["CONFLICT", "REVALIDATE", "UNKNOWN"]);
  expect(blockingVerdicts(["UNKNOWN", "RETAINED", "CONFLICT", "UNKNOWN", "REVALIDATE", "CONFLICT"])).toEqual(["CONFLICT", "REVALIDATE", "UNKNOWN"]);
  expect(blockingVerdicts(["UNKNOWN", "UNKNOWN"])).toEqual(["UNKNOWN"]);
  expect(blockingVerdicts(["RETAINED", "VERIFIED", "NOT_APPLICABLE"])).toEqual([]);
  expect(blockingVerdicts([])).toEqual([]);
});

// The page says what the CI gate answers, so the two follow one rule. Each subset is taken as it
// is, and repeated in the reverse order.
test("the gate passes exactly when blockingVerdicts is empty, and a failing gate's letters follow blockingVerdicts, for every subset of the verdicts", () => {
  const cases = subsetsOf(EVERY_VERDICT).flatMap((subset) => [subset, [...subset, ...subset].reverse()]);
  expect(cases).toHaveLength(128);
  for (const verdicts of cases) {
    const blocking = blockingVerdicts(verdicts);
    const expected = blocking.length === 0 ? "gate-pass" : `gate-fail-${blocking.map((verdict) => GATE_LETTERS[verdict]).join("")}`;
    expect(gateOutputOf(verdicts), JSON.stringify(verdicts)).toBe(expected);
  }
});

test("every group of verdicts has its hint", () => {
  expect(Object.keys(GROUP_HINTS).sort()).toEqual(Object.keys(GROUP_LABELS).sort());
  expect(GROUP_HINTS).toEqual({
    STILL_VALID: "Earlier evidence or a new check proves the new rule.",
    NEEDS_ACTION: "A check failed, or the evidence must be checked again.",
    NEEDS_CONTEXT: "ContextGuard can't decide without more information.",
    EXCLUDED: "An approved scope record leaves these out.",
  });
});

test("a profile is named by PROFILE_NAMES, and any other profile by its canonical", () => {
  expect(profileName("http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest")).toBe("US Core MedicationRequest");
  expect(profileName("https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest")).toBe("the synthetic sample profile");
  expect(profileName("https://example.org/fhir/StructureDefinition/other")).toBe("https://example.org/fhir/StructureDefinition/other");
  expect(profileName("constructor")).toBe("constructor");
  expect([...PROFILE_NAMES.keys()]).toEqual(SUPPORTED_CLAIMS.map((claim) => claim.profileCanonical));
});

test("the line of a supported claim has its name, its path and its profile", () => {
  expect(SUPPORTED_CLAIMS.map((claim) => claimLine(claim))).toEqual([
    "Who requested the medication — MedicationRequest.requester, US Core MedicationRequest",
    "Dosage instructions — MedicationRequest.dosageInstruction, the synthetic sample profile",
  ]);
  expect(claimLine({ elementId: "MedicationRequest.intent", profileCanonical: "https://example.org/fhir/StructureDefinition/other" })).toBe(
    "MedicationRequest.intent — MedicationRequest.intent, https://example.org/fhir/StructureDefinition/other",
  );
});

test("the line of a supported invariant says what it requires, and when", () => {
  expect(SUPPORTED_INVARIANTS.map((invariant) => invariantLine(invariant))).toEqual([
    "us-core-21: MedicationRequest.requester is required when intent is order, original-order, reflex-order, filler-order or instance-order (exact published expression).",
  ]);
  const withValues = (values: string[]): string => invariantLine({ key: "x-1", appliesTo: "MedicationRequest.note", rule: { field: "intent", values } });
  expect(withValues(["order"])).toBe("x-1: MedicationRequest.note is required when intent is order (exact published expression).");
  expect(withValues(["order", "plan"])).toBe("x-1: MedicationRequest.note is required when intent is order or plan (exact published expression).");
});
