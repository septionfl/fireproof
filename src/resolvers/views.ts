import type { IssueStatus, RemediationIssue } from "../adapters/jira";
import { instantAfter } from "../app/instant";
import { remediationLabel } from "../app/remediation-label";
import type { ArtifactRevision, AssessmentView, EvidenceRecord, FindingState, HistoryEntry, LiveVerdict, Remediation, SpecLabel } from "../app/types";
import type { EvidenceOrigin, ReasonCode, Verdict } from "../engine/types";

// Plan refinement 31: these are the only shapes that leave the server. A stored finding names its
// work item, and the caller may be someone who cannot see that issue in Jira.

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
// property says. A label has a list, so that two issues with one label are both there.
// undefined: Jira was not asked.
export type JiraLookup = Map<string, RemediationIssue[]> | "UNAVAILABLE" | undefined;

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

// What the panel of a Jira issue is given: the finding whose work item the issue is, or
// that the issue is the work item of none. The reader is on the issue, so its key is not here.
export type IssueFinding =
  | "NOT_LINKED"
  | {
      assessmentName: string;
      artifactName: string;
      elementId: string;
      verdict: Verdict;
      // The text of the next step, as the screen of the finding has it.
      nextStep: string;
      // The finding is one that the page of its assessment counts under "Done in Jira, not
      // verified". UNAVAILABLE: Jira gave no status of the work item, which that page shows as an
      // unavailable work item.
      doneInJiraNotVerified: boolean | "UNAVAILABLE";
      // The time of the last check, when a check after the work item resolved the finding.
      resolvedAt?: string;
    };

// A label can be put on any issue, so the issues of a work item are the ones whose property
// holds what its create wrote.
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
  // Two bound issues are never told apart. That holds for a work item whose outcome
  // is open too, where the next Check again would find both. The view reads only, so the stored
  // state stays as it is.
  const isDuplicated = bound !== undefined && bound.length > 1;
  switch (remediation.state) {
    case "PENDING_CREATE":
      // Until the timeout a create is taken to be under way, and is not looked for. Both
      // times are in the canonical form, where an earlier instant is a smaller text.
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
      // The key that is given is the one of the stored issue.
      const issue = bound.find((candidate) => candidate.id === remediation.issueId);
      return issue === undefined
        ? "UNAVAILABLE"
        : { key: issue.key, status: issue.status, forCurrentRevision: remediation.forArtifactHash === state.live.artifactHash };
    }
  }
}

// The caller gives the time and the timeout of a pending create, for the reason that recoveryOf
// names below.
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

// For a create that is under way, the time is startedAt + PENDING_TIMEOUT_MS. The caller
// gives that timeout: it is in src/app/remediation.ts, a module that reaches node:crypto, which
// this one must not. Both times are in the canonical form.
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

// Whether a project has a token for the CI gate. The token itself is never read back.
// INCOMPLETE is a project record without the token record that it names. Points 8
// and 9: UNREADABLE is a record of the token that this version does not write.
export type CiTokenState = { state: "NONE" } | { state: "ACTIVE"; createdAt: string } | { state: "INCOMPLETE" } | { state: "UNREADABLE" };

// The URL of the gate is for those who may manage the token.
export type CiGateView = { canManage: false; token: CiTokenState } | { canManage: true; url: string; token: CiTokenState };

// The one answer that holds the token.
export type CreatedCiToken = { token: string; createdAt: string };
