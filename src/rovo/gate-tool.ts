import { isNeedsAuthenticationError } from "../adapters/jira";
import type { KvLike } from "../adapters/kv-types";
import { ConcurrencyError, KEYS } from "../app/repository";
import { verdictsOfEveryMapping } from "../ci/artifact";
import { viewOfOneMoment } from "../ci/gate";
import { MORE_READS_OF_A_CHANGED_ASSESSMENT } from "../ci/reads-of-one-moment";
import { VERDICT_LABELS } from "../engine/explain";
import { BLOCKING_VERDICTS, GROUP_LABELS, blockingVerdicts } from "../engine/group";
import { SUPPORTED_CLAIMS } from "../engine/registry-data";
import type { Verdict } from "../engine/types";
import { claimName, nextStepText } from "../frontend/labels";
import { countedPageFrom, namedOf, remediationIssuesOf, type CountedPage } from "../resolvers/handlers";
import { FAILED, browsableProjectOf, newestAssessmentIn, newestOf, type NewestAssessment, type RovoDeps } from "./payload";
import { logToolFailure } from "./tool-io";

// The release gate of a project's newest assessment, in words. It is the CI gate's answer: the view
// is read at one moment, as a GET of the CI gate reads it, and the gate, the summary and the
// findings that need attention all come from that one view.

// The view is read from the storage as the CI gate reads it, beside the repository that finds the
// newest assessment.
export type GateToolDeps = RovoDeps & { kv: KvLike };

export type GateToolResult =
  | {
      ok: true;
      data: {
        assessment: string;
        gate: "pass" | "blocked";
        blocking: string[];
        summary: Record<string, number>;
        needsAttention: { artifact: string; claim: string; verdict: string; reason: string; nextStep: string }[];
        scope: string;
      };
    }
  | { ok: false; message: string };

const SCOPE = "Each verdict covers one selected claim on one artifact revision. ContextGuard doesn't establish US Core or FHIR conformance.";
const MAX_NEEDS_ATTENTION = 20;
const KNOWN_CLAIMS: ReadonlySet<string> = new Set(SUPPORTED_CLAIMS.map((claim) => claim.elementId));

function gateOf({ page }: CountedPage, blocking: Verdict[]): Extract<GateToolResult, { ok: true }>["data"] {
  const { assessment } = page;
  // As in the agent's action: the server writes every BUNDLED name, and a custom bundle's names are
  // its author's, so they are replaced by a place.
  const artifactNames = [...new Set(assessment.mappings.map((mapping) => mapping.artifactName))];
  const artifactOf = (name: string): string => (assessment.origin === "BUNDLED" ? name : `artifact-${String(artifactNames.indexOf(name) + 1)}`);
  const claimOf = (elementId: string): string => claimName(elementId) ?? (KNOWN_CLAIMS.has(elementId) ? elementId : "other");
  return {
    assessment: assessment.origin === "BUNDLED" ? assessment.name : "the newest assessment",
    gate: blocking.length === 0 ? "pass" : "blocked",
    blocking: blocking.map((verdict) => VERDICT_LABELS[verdict]),
    summary: {
      [GROUP_LABELS.STILL_VALID]: page.summary.STILL_VALID,
      [GROUP_LABELS.NEEDS_ACTION]: page.summary.NEEDS_ACTION,
      [GROUP_LABELS.NEEDS_CONTEXT]: page.summary.NEEDS_CONTEXT,
      [GROUP_LABELS.EXCLUDED]: page.summary.EXCLUDED,
    },
    // In the agent's order. The tool offers no button, so the next step is the one without a create,
    // a check or a recovery.
    needsAttention: BLOCKING_VERDICTS.flatMap((verdict) => page.findings.filter((row) => row.verdict === verdict))
      .slice(0, MAX_NEEDS_ATTENTION)
      .map((row) => ({
        artifact: artifactOf(row.artifactName),
        claim: claimOf(row.elementId),
        verdict: VERDICT_LABELS[row.verdict],
        reason: row.explanation,
        nextStep: nextStepText({ verdict: row.verdict, workItem: row.workItem, hasRecovery: false, offersCreate: false, offersCheck: false }),
      })),
    scope: SCOPE,
  };
}

// Whether the assessment that was chosen is still the newest, in the generation it was chosen in.
// Within a generation assessments are only added, and a reset draws another generation, which never
// returns. So the chosen one was the newest from the choice until now, and the view that was read
// in between belongs to it.
async function isStillTheNewest({ app, assessmentId }: NewestAssessment): Promise<boolean> {
  if (newestOf(await app.repo.listAssessments())?.id !== assessmentId) {
    return false;
  }
  try {
    await app.repo.assertGenerationIsActive();
    return true;
  } catch (error: unknown) {
    // A reset: the newest assessment is chosen again in the new generation, as remediation.ts reads
    // again after a ConcurrencyError.
    if (error instanceof ConcurrencyError) {
      return false;
    }
    throw error;
  }
}

// The view and the search of work items do not depend on each other. Only the work items' status
// comes from Jira, and it decides no verdict. The tool answers for the assessment that is the newest
// when it answers: it chooses again when another became the newest while the view was read, or when
// the chosen one is not in the generation that the view was read in, as often as the CI gate reads a
// changed assessment again.
async function releaseGateFor(deps: GateToolDeps, payload: unknown): Promise<GateToolResult> {
  const project = await browsableProjectOf(deps, payload);
  if (!project.ok) {
    return project;
  }
  for (let choice = 0; ; choice += 1) {
    const newest = await newestAssessmentIn(deps, project.projectId);
    if (!newest.ok) {
      return newest;
    }
    const [view, issues] = await Promise.all([viewOfOneMoment(deps, newest.projectId, newest.assessmentId), remediationIssuesOf(deps.jira, newest.projectId)]);
    if (view !== undefined && (await isStillTheNewest(newest))) {
      // A mapping whose finding is not stored throws here, as it does for the CI gate, so the gate
      // never passes without the verdict of every claim.
      const blocking = blockingVerdicts(verdictsOfEveryMapping(view));
      return { ok: true, data: gateOf(countedPageFrom(view, issues, deps.now()), blocking) };
    }
    if (choice === MORE_READS_OF_A_CHANGED_ASSESSMENT) {
      throw new ConcurrencyError(KEYS.assessmentLog, `${KEYS.assessmentLog} named another newest assessment after each of ${String(choice + 1)} choices`);
    }
  }
}

// The tool's function. Every failure is answered with the fixed text and logged once: among them an
// assessment that changed during each read and one that names a finding which is not stored, which
// the CI gate answers with saved-at-the-same-time and stored-data-unreadable.
export async function getReleaseGateAction(deps: GateToolDeps, payload: unknown): Promise<GateToolResult> {
  try {
    return await releaseGateFor(deps, payload);
  } catch (error: unknown) {
    // The one exception, as in the agent's action (actions.ts): with this error Forge asks the user
    // to allow access, so it leaves the function as it is, unanswered and unlogged.
    if (isNeedsAuthenticationError(error)) {
      throw error;
    }
    logToolFailure("rovoGetReleaseGate", namedOf(error));
    return FAILED;
  }
}
