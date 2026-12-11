import { expect, test } from "vitest";

import { InputError, getAssessmentView, importBundle, type AppDeps } from "../../src/app/assessment";
import { MemoryRepository } from "../../src/app/memory-repo";
import { buildRemediationIssue } from "../../src/app/remediation";
import { remediationLabel } from "../../src/app/remediation-label";
import { runCheck } from "../../src/app/revalidate";
import type { FindingState, SpecLabel } from "../../src/app/types";
import { buildSampleBundle } from "../../src/sample/sample-bundle";

const ACTOR = { accountId: "synthetic-account-1" };
const KEY = "0123456789ab";
const US_CORE = { spec: { label: "PUBLISHED" as const, sourceVersion: "3.1.1", targetVersion: "6.1.0" } };

type Sample = { deps: AppDeps; stateOf: (artifactName: string) => FindingState };

// The bundled sample as it is after its import: case-t needs a check (REVALIDATE), order-b is
// RETAINED, plan-c VERIFIED and integration-f UNKNOWN (the table of the sample).
async function importedSample(): Promise<Sample> {
  const deps = { repo: new MemoryRepository(), now: () => "2026-12-11T03:00:00.000Z" };
  const { assessmentId } = await importBundle(deps, buildSampleBundle(), ACTOR, "BUNDLED");
  const view = await getAssessmentView(deps, assessmentId);
  const stateOf = (artifactName: string): FindingState => {
    const state = view?.findings.find((candidate) => candidate.finding.artifactName === artifactName);
    if (state === undefined) {
      throw new Error(`the sample has no finding for ${artifactName}`);
    }
    return state;
  };
  return { deps, stateOf };
}

// case-t after a check of its current revision, which lacks the element of Case T: CONFLICT.
async function caseTInConflict(): Promise<FindingState> {
  const { deps, stateOf } = await importedSample();
  const state = await runCheck(deps, stateOf("case-t").finding.id, ACTOR);
  expect(state.live.verdict).toBe("CONFLICT");
  return state;
}

// The same state with the three values that the texts quote set to known ones.
function withKnownValues(state: FindingState): FindingState {
  return { ...state, live: { ...state.live, artifactHash: `0123456789abcdef${"0".repeat(48)}`, explanation: "Synthetic explanation.", evidenceIds: ["e_1", "e_2"] } };
}

function paragraph(text: string, marks?: unknown[]): unknown {
  return { type: "paragraph", content: [marks === undefined ? { type: "text", text } : { type: "text", text, marks }] };
}

function bulletList(...items: string[]): unknown {
  return { type: "bulletList", content: items.map((item) => ({ type: "listItem", content: [paragraph(item)] })) };
}

const ACCEPTANCE_CRITERIA = [
  paragraph("Acceptance criteria", [{ type: "strong" }]),
  bulletList(
    "Update the synthetic artifact so it satisfies the target rule.",
    "Run the selected check in ContextGuard.",
    "This finding resolves only when a passing check is recorded for the current artifact revision. Moving this work item to Done does not resolve it.",
  ),
];

// Copy work item.
test("the work item of case-t in CONFLICT has the summary, the two labels and the binding of its finding", async () => {
  const state = await caseTInConflict();

  const issue = buildRemediationIssue(state, US_CORE, KEY);

  expect(issue.summary).toBe("Resolve dosageInstruction conflict in case-t");
  expect(issue.labels).toEqual(["contextguard", "cg-0123456789ab"]);
  // The three values that the issue property carries.
  expect(issue.binding).toEqual({ findingId: state.finding.id, correlationKey: KEY, artifactHash: state.live.artifactHash });
  expect(JSON.stringify(issue.description)).toContain("Moving this work item to Done does not resolve it.");
});

test("the description of a work item is the plan's document, with the claim, the revision, the verdict and the evidence of the finding", async () => {
  const state = withKnownValues(await caseTInConflict());

  expect(buildRemediationIssue(state, US_CORE, KEY).description).toEqual({
    type: "doc",
    version: 1,
    content: [
      paragraph("Created by ContextGuard from a migration assessment (US Core 3.1.1 → 6.1.0)."),
      bulletList(
        "Claim: MedicationRequest.dosageInstruction on artifact case-t",
        "Artifact revision: 0123456789ab",
        "Verdict: Confirmed conflict — Synthetic explanation.",
        "Evidence: e_1, e_2",
      ),
      ...ACCEPTANCE_CRITERIA,
    ],
  });
});

test("the work item of a finding that needs a check again says so in its summary and its verdict", async () => {
  const state = withKnownValues((await importedSample()).stateOf("case-t"));
  expect(state.live.verdict).toBe("REVALIDATE");

  const issue = buildRemediationIssue(state, US_CORE, KEY);

  expect(issue.summary).toBe("Revalidate dosageInstruction for case-t");
  expect(issue.description.content.at(1)).toEqual(
    bulletList(
      "Claim: MedicationRequest.dosageInstruction on artifact case-t",
      "Artifact revision: 0123456789ab",
      "Verdict: Revalidation required — Synthetic explanation.",
      "Evidence: e_1, e_2",
    ),
  );
});

// A finding that needs action may have no evidence at all.
test("the description of a finding without evidence says that none is recorded", async () => {
  const state = withKnownValues((await importedSample()).stateOf("case-t"));
  const withoutEvidence = { ...state, live: { ...state.live, evidenceIds: [] } };

  expect(buildRemediationIssue(withoutEvidence, US_CORE, KEY).description.content.at(1)).toEqual(
    bulletList(
      "Claim: MedicationRequest.dosageInstruction on artifact case-t",
      "Artifact revision: 0123456789ab",
      "Verdict: Revalidation required — Synthetic explanation.",
      "Evidence: none recorded",
    ),
  );
});

// The element of the summary is the element id after its first point, however many points follow.
test("the summary names the element by its id after the first point", async () => {
  const state = await caseTInConflict();
  const nested = { ...state, finding: { ...state.finding, elementId: "MedicationRequest.dispenseRequest.quantity" } };
  expect(buildRemediationIssue(nested, US_CORE, KEY).summary).toBe("Resolve dispenseRequest.quantity conflict in case-t");
});

test.each<{ label: SpecLabel; text: string }>([
  { label: "PUBLISHED", text: "Created by ContextGuard from a migration assessment (US Core 3.1.1 → 6.1.0)." },
  { label: "SYNTHETIC", text: "Created by ContextGuard from a migration assessment (Synthetic specification 3.1.1 → 6.1.0)." },
  { label: "CUSTOM", text: "Created by ContextGuard from a migration assessment (Custom specification 3.1.1 → 6.1.0 (source not verified))." },
])("the description names a $label specification as the plan has it", async ({ label, text }) => {
  const state = await caseTInConflict();
  const issue = buildRemediationIssue(state, { spec: { label, sourceVersion: "3.1.1", targetVersion: "6.1.0" } }, KEY);
  expect(issue.description.content.at(0)).toEqual(paragraph(text));
});

test.each(["order-b", "plan-c", "integration-f"])("%s does not need action, so it gets no work item", async (artifactName) => {
  const state = (await importedSample()).stateOf(artifactName);
  const attempt = (): unknown => buildRemediationIssue(state, US_CORE, KEY);
  expect(attempt).toThrow(InputError);
  expect(attempt).toThrow("Only findings that need action can get a work item.");
});

// The group is the one of the live verdict. What the history recorded last may be
// behind it.
test("a finding that is recorded as a conflict and is retained now gets no work item", async () => {
  const { stateOf } = await importedSample();
  const conflict = await caseTInConflict();
  const retainedNow = { ...conflict, live: { ...stateOf("order-b").live }, stale: true };
  expect(retainedNow.finding.recorded.verdict).toBe("CONFLICT");
  expect(() => buildRemediationIssue(retainedNow, US_CORE, KEY)).toThrow("Only findings that need action can get a work item.");
});

test("the label of a work item is cg- and its correlation key", () => {
  expect(remediationLabel("0123456789ab")).toBe("cg-0123456789ab");
});
