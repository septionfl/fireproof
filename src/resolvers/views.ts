import type { IssueStatus, RemediationIssue } from "../adapters/jira";
import { instantAfter } from "../app/instant";
import { remediationLabel } from "../app/remediation-label";
import type { ArtifactRevision, AssessmentView, EvidenceRecord, FindingState, HistoryEntry, LiveVerdict, Remediation, SpecLabel } from "../app/types";
import type { EvidenceOrigin, ReasonCode, Verdict } from "../engine/types";

// These are the only shapes that leave the server. A stored finding names its work item, and the
// caller may be someone who cannot see that issue in Jira.

export type WorkItemView = "NONE" | "PENDING" | "UNCERTAIN" | "UNAVAILABLE" | "DUPLICATE" | { key: string; status: IssueStatus; forCurrentRevision: boolean };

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

// The issues that Jira showed to this caller, by their label cg-<key>, each with what its issue
// property says. A label maps to a list, so two issues with one label both appear. undefined: Jira
// was not asked.
export type JiraLookup = Map<string, RemediationIssue[]> | "UNAVAILABLE" | undefined;

export type AssessmentPage = Pick<AssessmentView, "assessment" | "summary" | "specs" | "changeGroups"> & {
  findings: FindingRow[];
  jiraDoneNotVerified: number | "UNAVAILABLE";
};

// The page of the Assessments screen. gateConsistent is false when the reads of the assessment
// never held at one moment, as the CI gate reads it: the screen shows the last read, without a gate.
export type AssessmentScreenPage = AssessmentPage & { gateConsistent: boolean };

// No summary: the assessment page has it.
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

// What a Jira issue's panel gets: the finding whose work item the issue is, or the fact that it is
// no finding's work item. The reader is on the issue, so its key is not here.
export type IssueFinding =
  | "NOT_LINKED"
  | {
      assessmentName: string;
      artifactName: string;
      elementId: string;
      verdict: Verdict;
      // The next step's text, as the finding screen has it.
      nextStep: string;
      // Its assessment page counts the finding under "Done in Jira, not verified". UNAVAILABLE:
      // Jira gave no status for the work item, which that page shows as an unavailable work item.
      doneInJiraNotVerified: boolean | "UNAVAILABLE";
      // The time of the last check, when a check after the work item resolved the finding.
      resolvedAt?: string;
    };

// A label can be put on any issue, so a work item's issues are those whose property holds what its
// create wrote.
function issuesBoundTo(findingId: string, remediation: Remediation, issues: Map<string, RemediationIssue[]>): RemediationIssue[] {
  return (issues.get(remediationLabel(remediation.correlationKey)) ?? []).filter(
    ({ binding }) => binding?.findingId === findingId && binding.correlationKey === remediation.correlationKey && binding.artifactHash === remediation.forArtifactHash,
  );
}

function workItemOf(state: FindingState, jira: JiraLookup, now: string, pendingTimeoutMs: number): WorkItemView {
  const { remediation } = state.finding;
  if (remediation === undefined) {
    return "NONE";
  }
  const bound = jira === undefined || jira === "UNAVAILABLE" ? undefined : issuesBoundTo(state.finding.id, remediation, jira);
  // Two bound issues are never told apart. That also holds for a work item with an open outcome,
  // where the next Check again would find both. The view only reads, so the stored state stays as
  // it is.
  const isDuplicated = bound !== undefined && bound.length > 1;
  switch (remediation.state) {
    case "PENDING_CREATE":
      // Until the timeout a create counts as under way, and is not searched for. Both times are in
      // canonical form, where an earlier instant is a smaller text.
      return isDuplicated && now >= instantAfter(remediation.startedAt, pendingTimeoutMs) ? "DUPLICATE" : "PENDING";
    case "UNCERTAIN":
      return isDuplicated ? "DUPLICATE" : "UNCERTAIN";
    case "CREATED": {
      if (bound === undefined) {
        return "UNAVAILABLE";
      }
      if (isDuplicated) {
        return "DUPLICATE";
      }
      // The returned key is the stored issue's key.
      const issue = bound.find((candidate) => candidate.id === remediation.issueId);
      return issue === undefined
        ? "UNAVAILABLE"
        : { key: issue.key, status: issue.status, forCurrentRevision: remediation.forArtifactHash === state.live.artifactHash };
    }
  }
}

// The caller passes a pending create's time and timeout, for the reason that recoveryOf gives
// below.
export function toFindingRow(state: FindingState, jira: JiraLookup, now: string, pendingTimeoutMs: number): FindingRow {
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
    workItem: workItemOf(state, jira, now, pendingTimeoutMs),
  };
}

// For a create under way, the time is startedAt + PENDING_TIMEOUT_MS. The caller passes that
// timeout, because it lives in src/app/remediation.ts. That module reaches node:crypto, which this
// one must not. Both times are in canonical form.
export function recoveryOf(remediation: Remediation | undefined, pendingTimeoutMs: number): Recovery | undefined {
  switch (remediation?.state) {
    case "PENDING_CREATE":
      return {
        state: "PENDING_CREATE",
        label: remediationLabel(remediation.correlationKey),
        retryNotBefore: instantAfter(remediation.startedAt, pendingTimeoutMs),
      };
    case "UNCERTAIN":
      return { state: "UNCERTAIN", label: remediationLabel(remediation.correlationKey), retryNotBefore: remediation.retryNotBefore };
    case "CREATED":
    case undefined:
      return undefined;
  }
}

// Whether a project has a CI gate token. The token itself is never read back. INCOMPLETE is a
// project record without the token record that it names. UNREADABLE is a token record that this
// version does not write.
export type CiTokenState = { state: "NONE" } | { state: "ACTIVE"; createdAt: string } | { state: "INCOMPLETE" } | { state: "UNREADABLE" };

// The gate's URL is for those who may manage the token.
export type CiGateView = { canManage: false; token: CiTokenState } | { canManage: true; url: string; token: CiTokenState };

// The one answer that holds the token.
export type CreatedCiToken = { token: string; createdAt: string };
