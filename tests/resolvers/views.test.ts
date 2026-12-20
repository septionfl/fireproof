import { expect, test } from "vitest";

import type { RemediationIssue } from "../../src/adapters/jira";
import type { FindingState, Remediation } from "../../src/app/types";
import { recoveryOf, toFindingRow, type JiraLookup } from "../../src/resolvers/views";
import { DOSAGE, SYNTHETIC } from "../helpers/bundles";
import { R610 } from "../helpers/sample-constraints";

const CREATED: Remediation = {
  state: "CREATED",
  correlationKey: "0123456789ab",
  issueId: "10007",
  issueKey: "MHI-7",
  createdAt: "2026-12-11T03:30:00.000Z",
  forArtifactHash: "artifact-1",
};

function stateWith(remediation: Remediation | undefined, artifactHash = "artifact-1"): FindingState {
  const recorded = {
    verdict: "CONFLICT" as const,
    reasonCode: "CURRENT_CHECK_FAILED" as const,
    basis: "SERVER_CHECK" as const,
    evidenceIds: ["e_1"],
    artifactHash,
    targetSpecHash: "spec-target",
    constraintHash: "constraint-1",
  };
  return {
    finding: {
      id: "f_1",
      assessmentId: "a_1",
      artifactName: "case-t",
      profileCanonical: SYNTHETIC,
      elementId: DOSAGE,
      recorded,
      ...(remediation === undefined ? {} : { remediation }),
      history: [],
      revision: 1,
    },
    live: {
      ...recorded,
      explanation: "A check of the current artifact revision against the target rule failed.",
      scope: "Single synthetic resource revision; selected constraint only.",
      limitations: [],
      sourceConstraint: R610,
      targetConstraint: R610,
    },
    stale: true,
  };
}

// Half an hour after the creates of this file began.
const NOW = "2026-12-11T03:30:00.000Z";

const TO_DO = { statusName: "To Do", category: "new" as const };
// What createIssue wrote into the issue property of the work item of CREATED.
const BINDING = { findingId: "f_1", correlationKey: "0123456789ab", artifactHash: "artifact-1" };
const THE_ISSUE: RemediationIssue = { id: "10007", key: "MHI-7", status: TO_DO, binding: BINDING };

const VISIBLE: JiraLookup = new Map([["cg-0123456789ab", [THE_ISSUE]]]);

// FindingRow: the verdict of the row is the one that is computed now.
test("a row has the claim, the live verdict with its explanation, and whether the stored verdict is behind", () => {
  expect(toFindingRow(stateWith(undefined), undefined, NOW, 60_000)).toEqual({
    id: "f_1",
    artifactName: "case-t",
    elementId: DOSAGE,
    verdict: "CONFLICT",
    reasonCode: "CURRENT_CHECK_FAILED",
    basis: "SERVER_CHECK",
    explanation: "A check of the current artifact revision against the target rule failed.",
    stale: true,
    workItem: "NONE",
  });
});

// Plan refinement 31: the key of a work item is given only when Jira showed the issue to this
// caller. A label can be put on any issue, so the issue is the one whose property holds the
// three values of the stored work item, and whose id is the stored one.
test.each<{ name: string; jira: JiraLookup }>([
  { name: "Jira was not asked", jira: undefined },
  { name: "Jira could not be asked", jira: "UNAVAILABLE" },
  { name: "Jira showed the caller no issue with the label", jira: new Map() },
  { name: "Jira showed the caller an issue with another label", jira: new Map([["cg-ba9876543210", [THE_ISSUE]]]) },
  { name: "the issue with the label has no property", jira: new Map([["cg-0123456789ab", [{ ...THE_ISSUE, binding: undefined }]]]) },
  { name: "the issue with the label is bound to another finding", jira: new Map([["cg-0123456789ab", [{ ...THE_ISSUE, binding: { ...BINDING, findingId: "f_2" } }]]]) },
  { name: "the issue with the label is bound to another key", jira: new Map([["cg-0123456789ab", [{ ...THE_ISSUE, binding: { ...BINDING, correlationKey: "ba9876543210" } }]]]) },
  {
    name: "the issue with the label is bound to another artifact revision",
    jira: new Map([["cg-0123456789ab", [{ ...THE_ISSUE, binding: { ...BINDING, artifactHash: "artifact-0" } }]]]),
  },
  { name: "the issue with the label and the binding is not the stored one", jira: new Map([["cg-0123456789ab", [{ ...THE_ISSUE, id: "10008", key: "MHI-8" }]]]) },
])("a created work item is UNAVAILABLE when $name", ({ jira }) => {
  const row = toFindingRow(stateWith(CREATED), jira, NOW, 60_000);
  expect(row.workItem).toBe("UNAVAILABLE");
  expect(JSON.stringify(row)).not.toContain("MHI-7");
  expect(JSON.stringify(row)).not.toContain("MHI-8");
  expect(JSON.stringify(row)).not.toContain("10007");
});

test("a created work item that Jira showed to the caller has its key, its status, and whether it is for the current revision", () => {
  expect(toFindingRow(stateWith(CREATED), VISIBLE, NOW, 60_000).workItem).toEqual({ key: "MHI-7", status: { statusName: "To Do", category: "new" }, forCurrentRevision: true });
  expect(toFindingRow(stateWith(CREATED, "artifact-2"), VISIBLE, NOW, 60_000).workItem).toEqual({
    key: "MHI-7",
    status: { statusName: "To Do", category: "new" },
    forCurrentRevision: false,
  });
});

// Two issues that are bound to the work item are never told apart by the app.
test("a created work item is DUPLICATE when Jira showed two issues with its label and its binding, and no key is given", () => {
  const twice: JiraLookup = new Map([["cg-0123456789ab", [THE_ISSUE, { ...THE_ISSUE, id: "10008", key: "MHI-8" }]]]);

  const row = toFindingRow(stateWith(CREATED), twice, NOW, 60_000);

  expect(row.workItem).toBe("DUPLICATE");
  expect(JSON.stringify(row)).not.toContain("MHI-7");
  expect(JSON.stringify(row)).not.toContain("MHI-8");
});

test("an issue that has the label of a work item and not its binding makes no duplicate", () => {
  const withAnother: JiraLookup = new Map([
    ["cg-0123456789ab", [{ id: "10008", key: "MHI-8", status: TO_DO, binding: undefined }, THE_ISSUE, { ...THE_ISSUE, id: "10009", key: "MHI-9", binding: { ...BINDING, findingId: "f_2" } }]],
  ]);

  expect(toFindingRow(stateWith(CREATED), withAnother, NOW, 60_000).workItem).toEqual({ key: "MHI-7", status: TO_DO, forCurrentRevision: true });
});

test.each<{ remediation: Remediation; workItem: string }>([
  { remediation: { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-11T03:00:00.000Z", forArtifactHash: "artifact-1" }, workItem: "PENDING" },
  {
    remediation: { state: "UNCERTAIN", correlationKey: "0123456789ab", since: "2026-12-11T03:00:00.000Z", retryNotBefore: "2026-12-11T03:01:00.000Z", forArtifactHash: "artifact-1" },
    workItem: "UNCERTAIN",
  },
])("a work item in the state $remediation.state is $workItem, also when Jira shows an issue with its label", ({ remediation, workItem }) => {
  expect(toFindingRow(stateWith(remediation), VISIBLE, NOW, 60_000).workItem).toBe(workItem);
});

const PENDING_CREATE: Remediation = { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-11T03:00:00.000Z", forArtifactHash: "artifact-1" };
const UNCERTAIN: Remediation = {
  state: "UNCERTAIN",
  correlationKey: "0123456789ab",
  since: "2026-12-11T03:00:00.000Z",
  retryNotBefore: "2026-12-11T03:01:00.000Z",
  forArtifactHash: "artifact-1",
};
const TWO_BOUND: JiraLookup = new Map([["cg-0123456789ab", [THE_ISSUE, { ...THE_ISSUE, id: "10008", key: "MHI-8" }]]]);
const ONE_BOUND_AND_ONE_LABELLED: JiraLookup = new Map([["cg-0123456789ab", [THE_ISSUE, { id: "10008", key: "MHI-8", status: TO_DO, binding: undefined }]]]);

// Two issues that are bound to a work item whose outcome is open are shown as
// they are for a created one, and never with a key. A create is taken to be under way for the
// timeout after it began, and is not looked for until then.
test.each<{ name: string; remediation: Remediation; now: string; jira: JiraLookup; workItem: string }>([
  { name: "an uncertain work item with two bound issues", remediation: UNCERTAIN, now: "2026-12-11T03:00:30.000Z", jira: TWO_BOUND, workItem: "DUPLICATE" },
  { name: "an uncertain work item with one bound issue and one that has only the label", remediation: UNCERTAIN, now: NOW, jira: ONE_BOUND_AND_ONE_LABELLED, workItem: "UNCERTAIN" },
  { name: "an uncertain work item when Jira could not be asked", remediation: UNCERTAIN, now: NOW, jira: "UNAVAILABLE", workItem: "UNCERTAIN" },
  { name: "a create that began 60 seconds ago, with two bound issues", remediation: PENDING_CREATE, now: "2026-12-11T03:01:00.000Z", jira: TWO_BOUND, workItem: "DUPLICATE" },
  { name: "a create that began less than 60 seconds ago, with two bound issues", remediation: PENDING_CREATE, now: "2026-12-11T03:00:59.999Z", jira: TWO_BOUND, workItem: "PENDING" },
  { name: "a create that began 60 seconds ago when Jira was not asked", remediation: PENDING_CREATE, now: "2026-12-11T03:01:00.000Z", jira: undefined, workItem: "PENDING" },
])("$name is $workItem", ({ remediation, now, jira, workItem }) => {
  const row = toFindingRow(stateWith(remediation), jira, now, 60_000);

  expect(row.workItem).toBe(workItem);
  expect(JSON.stringify(row)).not.toContain("MHI-");
});

// For a create that is under way, the time is the timeout of a pending create after it
// began, in the canonical form. The timeout is 60 seconds (PENDING_TIMEOUT_MS).
test.each<{ name: string; remediation: Remediation | undefined; recovery: unknown }>([
  { name: "no work item", remediation: undefined, recovery: undefined },
  { name: "a created work item", remediation: CREATED, recovery: undefined },
  {
    name: "a create that began just before midnight",
    remediation: { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-31T23:59:30.500Z", forArtifactHash: "artifact-1" },
    recovery: { state: "PENDING_CREATE", label: "cg-0123456789ab", retryNotBefore: "2027-01-01T00:00:30.500Z" },
  },
  {
    name: "a create whose outcome is not known",
    remediation: { state: "UNCERTAIN", correlationKey: "0123456789ab", since: "2026-12-11T03:00:00.000Z", retryNotBefore: "2026-12-11T03:01:00.000Z", forArtifactHash: "artifact-1" },
    recovery: { state: "UNCERTAIN", label: "cg-0123456789ab", retryNotBefore: "2026-12-11T03:01:00.000Z" },
  },
])("the recovery of $name", ({ remediation, recovery }) => {
  expect(recoveryOf(remediation, 60_000)).toEqual(recovery);
});
