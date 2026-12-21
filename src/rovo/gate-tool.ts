import { isNeedsAuthenticationError } from "../adapters/jira";
import { VERDICT_LABELS } from "../engine/explain";
import { BLOCKING_VERDICTS, GROUP_LABELS, blockingVerdicts } from "../engine/group";
import { SUPPORTED_CLAIMS } from "../engine/registry-data";
import { claimName, nextStepText } from "../frontend/labels";
import { namedOf, type CountedPage } from "../resolvers/handlers";
import { FAILED, newestCountedPage, type RovoDeps } from "./payload";
import { logToolFailure } from "./tool-io";

// The release gate of a project's newest assessment, in words. It is the CI gate's answer, read
// from the same page that the app shows.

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

function gateOf({ page }: CountedPage): Extract<GateToolResult, { ok: true }>["data"] {
  const { assessment } = page;
  // As in the agent's action: the server writes every BUNDLED name, and a custom bundle's names are
  // its author's, so they are replaced by a place.
  const artifactNames = [...new Set(assessment.mappings.map((mapping) => mapping.artifactName))];
  const artifactOf = (name: string): string => (assessment.origin === "BUNDLED" ? name : `artifact-${String(artifactNames.indexOf(name) + 1)}`);
  const claimOf = (elementId: string): string => claimName(elementId) ?? (KNOWN_CLAIMS.has(elementId) ? elementId : "other");
  const blocking = blockingVerdicts(page.findings.map((row) => row.verdict));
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

// The tool's function. Every failure is answered, except the one with which Forge asks the user to
// allow access, which leaves as it is, as it leaves the agent's action.
export async function getReleaseGateAction(deps: RovoDeps, payload: unknown): Promise<GateToolResult> {
  try {
    const found = await newestCountedPage(deps, payload);
    return found.ok ? { ok: true, data: gateOf(found.counted) } : found;
  } catch (error: unknown) {
    if (isNeedsAuthenticationError(error)) {
      throw error;
    }
    logToolFailure("rovoGetReleaseGate", namedOf(error));
    return FAILED;
  }
}
