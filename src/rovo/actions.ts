import { z } from "zod";

import { JiraError, isNeedsAuthenticationError, type JiraClient } from "../adapters/jira";
import type { AppDeps } from "../app/assessment";
import type { Repository } from "../app/repository";
import type { Assessment, SpecLabel } from "../app/types";
import { verdictGroup, type Summary, type VerdictGroup } from "../engine/group";
import { SUPPORTED_CLAIMS } from "../engine/registry-data";
import type { EvidenceOrigin, ReasonCode, Verdict } from "../engine/types";
import { COULD_NOT_COMPLETE, countedPageOf, logFailure, namedOf, type CountedPage } from "../resolvers/handlers";
import type { FindingRow } from "../resolvers/views";

// Produces. now is not in the plan: the page of an assessment needs the time to
// tell a create that is under way from one that is not, and the action is made from that page.
export type RovoDeps = { repoFor(projectId: string): Promise<Repository>; jira: JiraClient; now: () => string };

// What the agent is given holds ids, members of enums, numbers and
// identifiers of a known form, and no text that a bundle brought.
export type RovoStatus = {
  assessmentId: string;
  origin: "BUNDLED" | "CUSTOM";
  specs: { resourceType: string; label: SpecLabel; sourceVersion?: string; targetVersion?: string }[];
  summary: Summary;
  jiraDoneNotVerified: number | "UNAVAILABLE";
  findings: {
    artifact: string;
    claim: string;
    // Not in the plan (decided 14 Dec): the label of the specification that the finding belongs
    // to. Two specifications can be of one resource type, so resourceType does not tell them apart.
    specLabel?: SpecLabel;
    verdict: Verdict;
    group: VerdictGroup;
    reasonCode: ReasonCode;
    basis: EvidenceOrigin | null;
    workItemKey?: string;
    jiraStatusCategory?: "new" | "indeterminate" | "done";
    // Not in the plan: whether jiraDoneNotVerified counts the work item of this
    // finding. A work item can be Done and not be counted: one that was made for an earlier
    // revision of the artifact is not, and the number alone does not say which one it is.
    doneInJiraNotVerified: boolean;
  }[];
};

export type RovoResult = { ok: true; data: RovoStatus } | { ok: false; message: string };

// Aturan: the two texts of the plan. They hold nothing of what was asked.
const NOT_ACCESSIBLE: RovoResult = { ok: false, message: "Project not found or not accessible." };
const NO_ASSESSMENT: RovoResult = { ok: false, message: "No ContextGuard assessment in this project yet. Open ContextGuard in the project to load or import one." };
// Neither the input nor the context names a project, so the agent asks the user.
const PROJECT_NEEDED: RovoResult = { ok: false, message: "No Jira project is known for this request. Ask the user for the Jira project key." };
// The text for a failure that has none of its own, which is the one of the resolver.
// It names nothing.
const FAILED: RovoResult = { ok: false, message: COULD_NOT_COMPLETE };

const ProjectKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,9}$/);
const FieldsSchema = z.record(z.string(), z.unknown());

// Rovo puts the inputs of the action into the payload and, in some places, a context beside them.
// What else the payload holds is Rovo's and may change, so no strict schema is put on it: a field
// is read when it is there, and the one value that is used is held to its form.
function fieldOf(value: unknown, name: string): unknown {
  const fields = FieldsSchema.safeParse(value);
  return fields.success ? fields.data[name] : undefined;
}

// An input that the model left out can arrive as nothing, as null or as an empty text.
function isNotGiven(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

// The project of the input when it is given, else the one of the Jira page that is open.
function projectKeyIn(payload: unknown): unknown {
  const ofInput = fieldOf(payload, "projectKey");
  return isNotGiven(ofInput) ? fieldOf(fieldOf(fieldOf(payload, "context"), "jira"), "projectKey") : ofInput;
}

// The newest by createdAt. Stored times are in the canonical form, where a
// later instant is a greater text. Of two with one time the first stays, as on Home.
function newestOf(assessments: Assessment[]): Assessment | undefined {
  return assessments.reduce<Assessment | undefined>((newest, candidate) => (newest === undefined || candidate.createdAt > newest.createdAt ? candidate : newest), undefined);
}

function resourceTypeOf(elementId: string): string {
  const [resourceType = ""] = elementId.split(".");
  return resourceType;
}

// A claim is named when the registry has it. The id of an element of a custom bundle is
// held to a set of characters only, which is room enough for a sentence, and so is its first
// segment, the resource type.
const KNOWN_CLAIMS: ReadonlySet<string> = new Set(SUPPORTED_CLAIMS.map((claim) => claim.elementId));
const KNOWN_RESOURCE_TYPES: ReadonlySet<string> = new Set(SUPPORTED_CLAIMS.map((claim) => resourceTypeOf(claim.elementId)));
const OTHER = "other";

const VERSION = /^\d+\.\d+\.\d+$/;

// The findings that need action or context, which are the ones of these three
// verdicts, in this order, and 20 at most.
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
    // The row names an issue when Jira showed it to this user (plan refinement 31).
    ...(typeof row.workItem === "object" ? { workItemKey: row.workItem.key, jiraStatusCategory: row.workItem.status.category } : {}),
    doneInJiraNotVerified: isCounted,
  };
}

function statusOf({ page, doneNotVerified }: CountedPage): RovoStatus {
  const { assessment } = page;
  // The name of a fixture for the bundled sample, and the place of the artifact in the
  // assessment for a custom one, whose names are its author's.
  const artifactNames = [...new Set(assessment.mappings.map((mapping) => mapping.artifactName))];
  const artifactOf = (name: string): string => (assessment.origin === "BUNDLED" ? name : `artifact-${String(artifactNames.indexOf(name) + 1)}`);
  // A finding is of one mapping, and a mapping names its profile. Should the stored mappings and
  // specifications ever disagree, the finding gets no label, and the agent then gives no version.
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
      // The server gives PUBLISHED to the bundled definitions only (AUD-12), so only their
      // versions are given, and only in the form of a version.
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

// Jira answers the question for the permissions
// with 404, or with 403, when the user may not see the project, as it answers the lookup with 404.
// The user can lose that access between the two requests. Any other failure is none of these.
async function canBrowse(jira: JiraClient, projectId: string): Promise<boolean> {
  try {
    return (await jira.myPermissions(projectId)).has("BROWSE_PROJECTS");
  } catch (error: unknown) {
    if (error instanceof JiraError && (error.status === 403 || error.status === 404)) {
      return false;
    }
    throw error;
  }
}

// The project is looked up as the user, who has to be allowed to browse it, by whichever way its
// key came; an id of a project that the payload holds is never used.
async function statusFor(deps: RovoDeps, payload: unknown): Promise<RovoResult> {
  const given = projectKeyIn(payload);
  if (isNotGiven(given)) {
    return PROJECT_NEEDED;
  }
  const projectKey = ProjectKeySchema.safeParse(given);
  if (!projectKey.success) {
    return NOT_ACCESSIBLE;
  }
  const projectId = await deps.jira.getProjectIdByKey(projectKey.data);
  if (projectId === undefined || !(await canBrowse(deps.jira, projectId))) {
    return NOT_ACCESSIBLE;
  }
  const app: AppDeps = { repo: await deps.repoFor(projectId), now: deps.now };
  const newest = newestOf(await app.repo.listAssessments());
  // The page of the app and the agent count with one function, so they cannot disagree.
  const counted = newest === undefined ? undefined : await countedPageOf(app, deps.jira, projectId, newest.id);
  return counted === undefined ? NO_ASSESSMENT : { ok: true, data: statusOf(counted) };
}

// The one action of the agent, and all that the function of the manifest does. It
// reads only.
// This is where an error ends, as the handler is for
// a resolver. An error of the repository names its key, and a key holds the name of an artifact,
// which for a custom bundle is text of its author; what the function throws may reach the
// agent. So the answer is the fixed text, and the name and the key go to the log, once.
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
