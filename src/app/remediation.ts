import type { AdfDoc, IssueBinding } from "../adapters/jira";
import { VERDICT_LABELS } from "../engine/explain";
import { verdictGroup } from "../engine/group";
import { InputError } from "./assessment";
import { remediationLabel } from "./remediation-label";
import type { FindingState, SpecLabel } from "./types";

type SpecContext = { label: SpecLabel; sourceVersion: string; targetVersion: string };

// Every text of a work item is the plan's.
function specTextOf(spec: SpecContext): string {
  const versions = `${spec.sourceVersion} → ${spec.targetVersion}`;
  switch (spec.label) {
    case "PUBLISHED":
      return `US Core ${versions}`;
    case "SYNTHETIC":
      return `Synthetic specification ${versions}`;
    case "CUSTOM":
      return `Custom specification ${versions} (source not verified)`;
  }
}

function paragraph(text: string): unknown {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function bulletList(items: string[]): unknown {
  return { type: "bulletList", content: items.map((item) => ({ type: "listItem", content: [paragraph(item)] })) };
}

export function buildRemediationIssue(
  state: FindingState,
  context: { spec: SpecContext },
  correlationKey: string,
): { summary: string; description: AdfDoc; labels: string[]; binding: IssueBinding } {
  const { finding, live } = state;
  // The group of the live verdict decides, as the page shows it. The recorded one may be behind.
  if (verdictGroup(live.verdict) !== "NEEDS_ACTION") {
    throw new InputError("Only findings that need action can get a work item.");
  }
  const element = finding.elementId.slice(finding.elementId.indexOf(".") + 1);
  const summary = live.verdict === "CONFLICT" ? `Resolve ${element} conflict in ${finding.artifactName}` : `Revalidate ${element} for ${finding.artifactName}`;
  const description: AdfDoc = {
    type: "doc",
    version: 1,
    content: [
      paragraph(`Created by ContextGuard from a migration assessment (${specTextOf(context.spec)}).`),
      bulletList([
        `Claim: ${finding.elementId} on artifact ${finding.artifactName}`,
        `Artifact revision: ${live.artifactHash.slice(0, 12)}`,
        `Verdict: ${VERDICT_LABELS[live.verdict]} — ${live.explanation}`,
        // The text for a finding that has no evidence.
        `Evidence: ${live.evidenceIds.length === 0 ? "none recorded" : live.evidenceIds.join(", ")}`,
      ]),
      { type: "paragraph", content: [{ type: "text", text: "Acceptance criteria", marks: [{ type: "strong" }] }] },
      bulletList([
        "Update the synthetic artifact so it satisfies the target rule.",
        "Run the selected check in ContextGuard.",
        "This finding resolves only when a passing check is recorded for the current artifact revision. Moving this work item to Done does not resolve it.",
      ]),
    ],
  };
  return {
    summary,
    description,
    labels: ["contextguard", remediationLabel(correlationKey)],
    // What the issue property says, so that a label alone binds no issue to this finding.
    binding: { findingId: finding.id, correlationKey, artifactHash: live.artifactHash },
  };
}
