import type { EvidenceRecord, SpecLabel } from "../app/types";
import type { Card, Change, ChangeClass, EvidenceOrigin, Verdict } from "../engine/types";
import type { AssessmentListItem, Recovery, WorkItemView } from "../resolvers/views";

// Produces: the texts and appearances below are the plan's, word for word.
// This module imports nothing but types, so that the browser bundle reaches no Node built-in
// through it.

export const VERDICT_APPEARANCE: Record<Verdict, "success" | "removed" | "moved" | "default"> = {
  RETAINED: "success",
  VERIFIED: "success",
  CONFLICT: "removed",
  REVALIDATE: "moved",
  UNKNOWN: "default",
  NOT_APPLICABLE: "default",
};

export const SPEC_LOZENGES: Record<SpecLabel, string> = {
  PUBLISHED: "Published HL7 US Core",
  SYNTHETIC: "Synthetic specification",
  CUSTOM: "Custom specification (source not verified)",
};

// A version is named with "US Core" only where the specification is the
// published one.
export function specPrefix(label: SpecLabel): "US Core" | "Specification" {
  return label === "PUBLISHED" ? "US Core" : "Specification";
}

export function specHeading(spec: { label: SpecLabel; sourceVersion: string; targetVersion: string }): string {
  return `${specPrefix(spec.label)} ${spec.sourceVersion} → ${spec.targetVersion}`;
}

export const BASIS_SHORT: Record<EvidenceOrigin, string> = {
  SERVER_CHECK: "Server check",
  ADMIN_ATTESTED: "Admin-attested",
  SIMULATED: "Simulated",
};

// The first class says that the change is supported, not that it was evaluated.
export const CHANGE_CLASS_LABELS: Record<ChangeClass, string> = {
  MAPPED_SUPPORTED: "Supported changes on mapped claims",
  MAPPED_UNRESOLVED: "On mapped claims that need context",
  SUPPORTED_UNMAPPED: "Supported, but no claim is mapped",
  NOT_EVALUATED: "Not evaluated by ContextGuard",
};

// The duplicate rule gives the text of a duplicate; the plan gives the others.
const WORK_ITEM_TEXTS: Record<Extract<WorkItemView, string>, string> = {
  NONE: "—",
  PENDING: "Creating…",
  UNCERTAIN: "Status unknown",
  UNAVAILABLE: "Unavailable",
  DUPLICATE: "Multiple work items",
};

export function workItemText(workItem: WorkItemView): string {
  return typeof workItem === "string" ? WORK_ITEM_TEXTS[workItem] : workItem.key;
}

function cardinalityText({ min, max }: Card): string {
  return `${String(min)}..${String(max)}`;
}

const INVARIANT_VERBS = { INVARIANT_ADDED: "added", INVARIANT_REMOVED: "removed", INVARIANT_CHANGED: "changed" } as const;

// Copy describeChange.
export function describeChange(change: Change): string {
  switch (change.type) {
    case "CARDINALITY_CHANGED":
      return `${change.elementId}: ${cardinalityText(change.from)} → ${cardinalityText(change.to)} (${change.direction.toLowerCase()})`;
    case "CONDITION_CHANGED":
      return `${change.elementId}: required-when rule changed`;
    case "INVARIANT_ADDED":
    case "INVARIANT_REMOVED":
    case "INVARIANT_CHANGED":
      return `Invariant ${change.key} ${INVARIANT_VERBS[change.type]} on ${change.elementId}${change.supported ? "" : " (not evaluated)"}`;
    case "ELEMENT_ADDED":
      return `${change.elementId} added`;
    case "ELEMENT_REMOVED":
      return `${change.elementId} removed`;
    case "UNSUPPORTED_FIELD_CHANGED":
      return `${change.elementId}: other definition changed (not evaluated)`;
  }
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

// The resolver measures the payload as it arrives, so the client measures the same envelope
// and not the text alone, where JSON escapes add bytes.
export function isTooLargeToImport(bundleJson: string): boolean {
  return utf8Bytes(JSON.stringify({ bundleJson })) > 400_000;
}

// The same for a revision, whose envelope has the id of the finding too.
export function isTooLargeToRevalidate(findingId: string, revisionJson: string): boolean {
  return utf8Bytes(JSON.stringify({ findingId, revisionJson })) > 110_000;
}

// An attestation that nobody approved is not called attested.
export function evidenceSourceLabel(
  evidence: EvidenceRecord,
): "Server check" | "Admin-attested external evidence" | "Unapproved external evidence" | "Simulated external evidence" {
  switch (evidence.provenance.origin) {
    case "SERVER_CHECK":
      return "Server check";
    case "ADMIN_ATTESTED":
      return evidence.provenance.approvedBy === undefined ? "Unapproved external evidence" : "Admin-attested external evidence";
    case "SIMULATED":
      return "Simulated external evidence";
  }
}

export type RecoveryAction = "CHECK_AGAIN" | "CREATE_ANYWAY";

// Until retryNotBefore a work item with an open outcome is only waited for, and from
// then on both actions are offered, for PENDING_CREATE and for UNCERTAIN. Without
// such a work item there is no recovery, and nothing to check again.
// Both times are in the canonical form, where an earlier instant is a smaller text.
export function recoveryActions(recovery: Recovery | undefined, now: string): RecoveryAction[] {
  return recovery !== undefined && now >= recovery.retryNotBefore ? ["CHECK_AGAIN", "CREATE_ANYWAY"] : [];
}

// Home opens the assessment that was created last, whatever order the list has.
// A later instant is a greater text.
export function newestFirst(assessments: readonly AssessmentListItem[]): AssessmentListItem[] {
  return [...assessments].sort((one, other) => (one.createdAt < other.createdAt ? 1 : one.createdAt > other.createdAt ? -1 : 0));
}

// What a Select reports comes from the host page over the bridge: it is no object that was given
// as an option, and its type is not checked. It counts when its value is the value of an option.
export function chosenValue<V extends string>(options: readonly { value: V }[], chosen: unknown): V | undefined {
  if (typeof chosen !== "object" || chosen === null || !("value" in chosen)) {
    return undefined;
  }
  return options.find((option) => option.value === chosen.value)?.value;
}
