import type { Verdict } from "./types";

// The frontend takes the groups and their labels from this module, so it imports only types.

export type VerdictGroup = "STILL_VALID" | "NEEDS_ACTION" | "NEEDS_CONTEXT" | "EXCLUDED";

// The mapping of verdicts to groups.
const GROUP_OF_VERDICT: Record<Verdict, VerdictGroup> = {
  RETAINED: "STILL_VALID",
  VERIFIED: "STILL_VALID",
  REVALIDATE: "NEEDS_ACTION",
  CONFLICT: "NEEDS_ACTION",
  UNKNOWN: "NEEDS_CONTEXT",
  NOT_APPLICABLE: "EXCLUDED",
};

export function verdictGroup(verdict: Verdict): VerdictGroup {
  return GROUP_OF_VERDICT[verdict];
}

export const GROUP_LABELS: Record<VerdictGroup, string> = {
  STILL_VALID: "Evidence still valid",
  NEEDS_ACTION: "Needs action",
  NEEDS_CONTEXT: "Needs context",
  EXCLUDED: "Excluded by approved scope",
};

// The verdicts that keep the CI gate from passing, in the order the gate names them. They are the
// verdicts of NEEDS_ACTION and NEEDS_CONTEXT, so a page that shows no such finding shows a passing
// gate.
export const BLOCKING_VERDICTS: readonly Verdict[] = ["CONFLICT", "REVALIDATE", "UNKNOWN"];

export function blockingVerdicts(verdicts: readonly Verdict[]): Verdict[] {
  return BLOCKING_VERDICTS.filter((verdict) => verdicts.includes(verdict));
}

export type Summary = Record<VerdictGroup, number>;

export function summarize(verdicts: Verdict[]): Summary {
  const summary: Summary = { STILL_VALID: 0, NEEDS_ACTION: 0, NEEDS_CONTEXT: 0, EXCLUDED: 0 };
  for (const verdict of verdicts) {
    summary[verdictGroup(verdict)] += 1;
  }
  return summary;
}
