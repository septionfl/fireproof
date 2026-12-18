import type { CheckRun, Finding, Remediation } from "../app/types";
import { VERDICT_LABELS } from "../engine/explain";
import { GROUP_LABELS, verdictGroup } from "../engine/group";
import type { Verdict } from "../engine/types";
import { claimName } from "../frontend/labels";

// What the mapper is given of one finding. The content of an artifact is not among it, and
// of the verdict that is computed now (plan refinement 28) only the verdict itself is.
export type FindingForGraph = {
  projectId: string;
  siteUrl: string;
  assessmentCreatedAt: string;
  finding: Finding;
  verdict: Verdict;
  checkRuns: readonly CheckRun[];
};

// The allowlist, as a type. A document of Teamwork Graph can hold more (who created it, its
// owners, a description), and a field that is not named here cannot be sent.
export type GraphDocument = {
  schemaVersion: "1.0";
  id: string;
  updateSequenceNumber: number;
  displayName: string;
  url: string;
  createdAt: string;
  lastUpdatedAt: string;
  permissions: { accessControls: { principals: { type: "EVERYONE" }[] }[] }[];
  "atlassian:document": {
    type: { category: "DOCUMENT"; mimeType: "text/plain" };
    content: { mimeType: "text/plain"; text: string };
  };
};

// Word for word.
const RESOLVED_ONLY_BY_A_CHECK = "Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira.";

// The path of a claim is sent when the claim has a name, which the
// two claims of the registry have. Any other path is text of the author of a custom bundle.
const CUSTOM_CLAIM = "Custom claim";

// The form of a Jira issue key, with the project key as src/rovo/actions.ts holds it. The stored
// key becomes part of a link, so one of another form is left out.
const WORK_ITEM_KEY = /^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]*$/;

// A finding id is the hash of what the finding is about (V12-07), so the same bundle in two
// projects has the same ids. A connection covers every project of a site.
export function graphObjectId(projectId: string, findingId: string): string {
  return `${projectId}-${findingId}`;
}

function claimOf(elementId: string): { title: string; line: string } {
  const name = claimName(elementId);
  return name === undefined ? { title: CUSTOM_CLAIM, line: `Claim: ${CUSTOM_CLAIM}` } : { title: name, line: `Claim: ${name} (${elementId})` };
}

// retryNotBefore of an open outcome is a time to come, and no fact of the finding.
function timeOf(remediation: Remediation): string {
  switch (remediation.state) {
    case "PENDING_CREATE":
      return remediation.startedAt;
    case "UNCERTAIN":
      return remediation.since;
    case "CREATED":
      return remediation.createdAt;
  }
}

// Stored times are in the canonical form, where a later instant is a greater text.
function latestOf(times: readonly string[]): string | undefined {
  return times.reduce<string | undefined>((latest, time) => (latest === undefined || time > latest ? time : latest), undefined);
}

function earliestOf(first: string, others: readonly string[]): string {
  return others.reduce((earliest, time) => (time < earliest ? time : earliest), first);
}

// One finding as one document of Teamwork Graph, as the sync that began at syncStartedAt
// sends it. The result depends on what is given and on nothing else, so two syncs of the same
// data send documents that differ in their sequence number only.
export function findingToGraphObject({ projectId, siteUrl, assessmentCreatedAt, finding, verdict, checkRuns }: FindingForGraph, syncStartedAt: string): GraphDocument {
  const { remediation } = finding;
  const workItemKey = remediation?.state === "CREATED" && WORK_ITEM_KEY.test(remediation.issueKey) ? remediation.issueKey : undefined;
  const lastCheck = latestOf(checkRuns.map((run) => run.at));
  // A recorded verdict, a check and a step of a work item each have a stored time, and
  // the latest of them is the time of the last change.
  const facts = [
    ...finding.history.map((entry) => entry.at),
    ...checkRuns.map((run) => run.at),
    ...(remediation === undefined ? [] : [timeOf(remediation)]),
  ];
  const lastUpdatedAt = latestOf([assessmentCreatedAt, ...facts]) ?? assessmentCreatedAt;
  const claim = claimOf(finding.elementId);
  return {
    schemaVersion: "1.0",
    id: graphObjectId(projectId, finding.id),
    // What the document shows also changes without a new
    // stored time: a check run that is read before its evidence, another version of the
    // evaluator, the host of the site, a try of a work item that is deleted. Teamwork Graph
    // takes the greater number for the newer document, so the number is the start of the sync in
    // milliseconds. A stored time that is ahead of that clock is the number, so that a document
    // never has a number below its own last change.
    updateSequenceNumber: Math.max(Date.parse(syncStartedAt), Date.parse(lastUpdatedAt)),
    // The name of an artifact is not sent, so the key of the work item, which the
    // text has too, tells apart the findings of one claim with one verdict.
    displayName: `ContextGuard: ${claim.title} — ${VERDICT_LABELS[verdict]}${workItemKey === undefined ? "" : ` (${workItemKey})`}`,
    url: workItemKey === undefined ? siteUrl : `${siteUrl}/browse/${workItemKey}`,
    createdAt: earliestOf(assessmentCreatedAt, facts),
    lastUpdatedAt,
    permissions: [{ accessControls: [{ principals: [{ type: "EVERYONE" }] }] }],
    "atlassian:document": {
      type: { category: "DOCUMENT", mimeType: "text/plain" },
      content: {
        mimeType: "text/plain",
        text: [
          `Status: ${GROUP_LABELS[verdictGroup(verdict)]}`,
          `Verdict: ${VERDICT_LABELS[verdict]}`,
          claim.line,
          ...(workItemKey === undefined ? [] : [`Work item: ${workItemKey}`]),
          ...(lastCheck === undefined ? [] : [`Last check: ${lastCheck}`]),
          RESOLVED_ONLY_BY_A_CHECK,
        ].join("\n"),
      },
    },
  };
}
