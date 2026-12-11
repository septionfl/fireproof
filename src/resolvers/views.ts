import type { IssueRef, IssueStatus } from "../adapters/jira";
import { remediationLabel } from "../app/remediation-label";
import type { ArtifactRevision, AssessmentView, EvidenceRecord, FindingState, HistoryEntry, LiveVerdict, Remediation, SpecLabel } from "../app/types";
import type { EvidenceOrigin, ReasonCode, Verdict } from "../engine/types";

// Plan refinement 31: these are the only shapes that leave the server. A stored finding names its
// work item, and the caller may be someone who cannot see that issue in Jira.

export type WorkItemView = "NONE" | "PENDING" | "UNCERTAIN" | "UNAVAILABLE" | { key: string; status: IssueStatus; forCurrentRevision: boolean };

export type FindingRow = {
  id: string;
  artifactName: string;
  elementId: string;
  verdict: Verdict;
  reasonCode: ReasonCode;
  basis: EvidenceOrigin | null;
  explanation: string;
  stale: boolean;
  workItem: WorkItemView;
};

// The issues that Jira showed to this caller, by their label cg-<key>. undefined: Jira was not
// asked.
export type JiraLookup = Map<string, IssueRef & { status: IssueStatus }> | "UNAVAILABLE" | undefined;

export type AssessmentPage = Pick<AssessmentView, "assessment" | "summary" | "specs" | "changeGroups"> & {
  findings: FindingRow[];
  jiraDoneNotVerified: number | "UNAVAILABLE";
};

// No summary, where the plan has one. The page of an assessment has it.
export type AssessmentListItem = {
  id: string;
  name: string;
  origin: "BUNDLED" | "CUSTOM";
  createdAt: string;
  specs: AssessmentView["specs"];
};

// Both states of a work item whose outcome is open.
export type Recovery = { state: "PENDING_CREATE" | "UNCERTAIN"; label: string; retryNotBefore: string };

export type FindingView = {
  row: FindingRow;
  live: LiveVerdict;
  // The last 20 entries, newest first.
  history: HistoryEntry[];
  evidence: EvidenceRecord[];
  artifact: ArtifactRevision;
  spec: { label: SpecLabel; sourceVersion: string; targetVersion: string; targetHash: string };
  canEdit: boolean;
  canCreateWorkItem: boolean;
  recovery?: Recovery;

  lastCheck?: { at: string; actor: string };
  closedByCheckAfterWorkItem?: boolean;
};

// A create that began this long ago is no longer taken to be under way.
const PENDING_TIMEOUT_MS = 60_000;

function workItemOf(state: FindingState, jira: JiraLookup): WorkItemView {
  const { remediation } = state.finding;
  if (remediation === undefined) {
    return "NONE";
  }
  switch (remediation.state) {
    case "PENDING_CREATE":
      return "PENDING";
    case "UNCERTAIN":
      return "UNCERTAIN";
    case "CREATED": {
      const issue = jira === undefined || jira === "UNAVAILABLE" ? undefined : jira.get(remediationLabel(remediation.correlationKey));
      return issue === undefined
        ? "UNAVAILABLE"
        : { key: issue.key, status: issue.status, forCurrentRevision: remediation.forArtifactHash === state.live.artifactHash };
    }
  }
}

export function toFindingRow(state: FindingState, jira: JiraLookup): FindingRow {
  const { finding, live } = state;
  return {
    id: finding.id,
    artifactName: finding.artifactName,
    elementId: finding.elementId,
    verdict: live.verdict,
    reasonCode: live.reasonCode,
    basis: live.basis,
    explanation: live.explanation,
    stale: state.stale,
    workItem: workItemOf(state, jira),
  };
}

// For a create that is under way, the time is startedAt + PENDING_TIMEOUT_MS.
// startedAt is stored in the canonical form, and toISOString writes that form.
export function recoveryOf(remediation: Remediation | undefined): Recovery | undefined {
  switch (remediation?.state) {
    case "PENDING_CREATE":
      return {
        state: "PENDING_CREATE",
        label: remediationLabel(remediation.correlationKey),
        retryNotBefore: new Date(Date.parse(remediation.startedAt) + PENDING_TIMEOUT_MS).toISOString(),
      };
    case "UNCERTAIN":
      return { state: "UNCERTAIN", label: remediationLabel(remediation.correlationKey), retryNotBefore: remediation.retryNotBefore };
    case "CREATED":
    case undefined:
      return undefined;
  }
}
