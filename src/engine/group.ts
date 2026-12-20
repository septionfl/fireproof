import type { Verdict } from "./types";

// The frontend takes the groups and their labels from this module, so it imports nothing but
// types.

export type VerdictGroup = "STILL_VALID" | "NEEDS_ACTION" | "NEEDS_CONTEXT" | "EXCLUDED";

// The plan's mapping of verdicts to groups.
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

export type Summary = Record<VerdictGroup, number>;

export function summarize(verdicts: Verdict[]): Summary {
  const summary: Summary = { STILL_VALID: 0, NEEDS_ACTION: 0, NEEDS_CONTEXT: 0, EXCLUDED: 0 };
  for (const verdict of verdicts) {
    summary[verdictGroup(verdict)] += 1;
  }
  return summary;
}
