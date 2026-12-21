import { isNeedsAuthenticationError } from "../adapters/jira";
import type { SpecLabel } from "../app/types";
import { verdictGroup, type Summary, type VerdictGroup } from "../engine/group";
import { SUPPORTED_CLAIMS } from "../engine/registry-data";
import type { EvidenceOrigin, ReasonCode, Verdict } from "../engine/types";
import { logFailure, namedOf, type CountedPage } from "../resolvers/handlers";
import type { FindingRow } from "../resolvers/views";
import { FAILED, newestCountedPage, type RovoDeps } from "./payload";

export type { RovoDeps } from "./payload";

// What the agent gets holds ids, enum members, numbers and identifiers of a known form, and no text
// that a bundle brought.
export type RovoStatus = {
  assessmentId: string;
  origin: "BUNDLED" | "CUSTOM";
  specs: { resourceType: string; label: SpecLabel; sourceVersion?: string; targetVersion?: string }[];
  summary: Summary;
  jiraDoneNotVerified: number | "UNAVAILABLE";
  findings: {
    artifact: string;
    claim: string;
    // The label of the finding's specification. Two specifications can share one resource type, so
    // resourceType does not tell them apart.
    specLabel?: SpecLabel;
    verdict: Verdict;
    group: VerdictGroup;
    reasonCode: ReasonCode;
    basis: EvidenceOrigin | null;
    workItemKey?: string;
    jiraStatusCategory?: "new" | "indeterminate" | "done";
    // Whether jiraDoneNotVerified counts this finding's work item. A work item can be Done and not
    // counted: one made for an earlier artifact revision is not. The number alone does not say
    // which one it is.
    doneInJiraNotVerified: boolean;
  }[];
};

export type RovoResult = { ok: true; data: RovoStatus } | { ok: false; message: string };

function resourceTypeOf(elementId: string): string {
  const [resourceType = ""] = elementId.split(".");
  return resourceType;
}

// A claim is named when the registry has it. A custom bundle's element id is limited only to a set
// of characters, which leaves room for a sentence. So is its first segment, the resource type.
const KNOWN_CLAIMS: ReadonlySet<string> = new Set(SUPPORTED_CLAIMS.map((claim) => claim.elementId));
const KNOWN_RESOURCE_TYPES: ReadonlySet<string> = new Set(SUPPORTED_CLAIMS.map((claim) => resourceTypeOf(claim.elementId)));
const OTHER = "other";

const VERSION = /^\d+\.\d+\.\d+$/;

// The findings that need action or context, which are those of these three verdicts, in this order,
// and 20 at most.
const VERDICTS_SHOWN: readonly Verdict[] = ["CONFLICT", "REVALIDATE", "UNKNOWN"];
const MAX_FINDINGS = 20;

function findingOf(row: FindingRow, artifact: string, specLabel: SpecLabel | undefined, isCounted: boolean): RovoStatus["findings"][number] {
  return {
    artifact,
    claim: KNOWN_CLAIMS.has(row.elementId) ? row.elementId : OTHER,
    ...(specLabel === undefined ? {} : { specLabel }),
    verdict: row.verdict,
    group: verdictGroup(row.verdict),
    reasonCode: row.reasonCode,
    basis: row.basis,
    // The row names an issue when Jira showed it to this user.
    ...(typeof row.workItem === "object" ? { workItemKey: row.workItem.key, jiraStatusCategory: row.workItem.status.category } : {}),
    doneInJiraNotVerified: isCounted,
  };
}

function statusOf({ page, doneNotVerified }: CountedPage): RovoStatus {
  const { assessment } = page;
  // The server writes every BUNDLED name: a fixture of the sample, or medicationrequest-N of an
  // import of resources. A custom bundle's names are its author's, so the agent gets a position.
  const artifactNames = [...new Set(assessment.mappings.map((mapping) => mapping.artifactName))];
  const artifactOf = (name: string): string => (assessment.origin === "BUNDLED" ? name : `artifact-${String(artifactNames.indexOf(name) + 1)}`);
  // A finding belongs to one mapping, and a mapping names its profile. If the stored mappings and
  // specifications ever disagree, the finding gets no label, and the agent gives no version.
  const labelOfProfile = new Map(page.specs.map((spec) => [spec.profileCanonical, spec.label]));
  const profileOfFinding = new Map(assessment.mappings.map((mapping) => [mapping.findingId, mapping.profileCanonical]));
  const specLabelOf = (findingId: string): SpecLabel | undefined => {
    const profile = profileOfFinding.get(findingId);
    return profile === undefined ? undefined : labelOfProfile.get(profile);
  };
  return {
    assessmentId: assessment.id,
    origin: assessment.origin,
    specs: page.specs.map((spec) => {
      const mapped = assessment.mappings.find((mapping) => mapping.profileCanonical === spec.profileCanonical);
      const resourceType = mapped === undefined ? OTHER : resourceTypeOf(mapped.elementId);
      // The server gives PUBLISHED only to the bundled definitions, so only their versions are
      // given, and only in version form.
      const hasVersions = spec.label === "PUBLISHED" && VERSION.test(spec.sourceVersion) && VERSION.test(spec.targetVersion);
      return {
        resourceType: KNOWN_RESOURCE_TYPES.has(resourceType) ? resourceType : OTHER,
        label: spec.label,
        ...(hasVersions ? { sourceVersion: spec.sourceVersion, targetVersion: spec.targetVersion } : {}),
      };
    }),
    summary: page.summary,
    jiraDoneNotVerified: page.jiraDoneNotVerified,
    findings: VERDICTS_SHOWN.flatMap((verdict) => page.findings.filter((row) => row.verdict === verdict))
      .slice(0, MAX_FINDINGS)
      .map((row) => findingOf(row, artifactOf(row.artifactName), specLabelOf(row.id), doneNotVerified.has(row.id))),
  };
}

async function statusFor(deps: RovoDeps, payload: unknown): Promise<RovoResult> {
  const found = await newestCountedPage(deps, payload);
  return found.ok ? { ok: true, data: statusOf(found.counted) } : found;
}

// The agent's one action, and all that the manifest's function does. It only reads. This is where
// an error ends, as the handler is for a resolver. A repository error names its key, and a key
// holds an artifact's name, which for a custom bundle is its author's text. What the function
// throws may reach the agent. So the answer is the fixed text, and the name and the key go to the
// log, once.
export async function getAssessmentStatusAction(deps: RovoDeps, payload: unknown): Promise<RovoResult> {
  try {
    return await statusFor(deps, payload);
  } catch (error: unknown) {
    // Forge asks the user to allow access when this error leaves the function.
    if (isNeedsAuthenticationError(error)) {
      throw error;
    }
    logFailure({ handler: "rovoGetAssessmentStatus", code: "UPSTREAM", ...namedOf(error) });
    return FAILED;
  }
}
