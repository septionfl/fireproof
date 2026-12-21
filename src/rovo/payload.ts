import { z } from "zod";

import { JiraError, type JiraClient } from "../adapters/jira";
import type { AppDeps } from "../app/assessment";
import type { Repository } from "../app/repository";
import type { Assessment } from "../app/types";
import { COULD_NOT_COMPLETE, countedPageOf, type CountedPage } from "../resolvers/handlers";
import { fieldOf, isNotGiven } from "./tool-io";

export { fieldOf, isNotGiven } from "./tool-io";

// What the action and the tool of an assessment share: how a project is found for the person who
// asks, and the texts of the answers that refuse. Reading the payload is in tool-io.ts, which the
// tool that checks resources uses too.

// now: an assessment page needs the time to tell a create under way from one that is not, and the
// action is built from that page.
export type RovoDeps = { repoFor(projectId: string): Promise<Repository>; jira: JiraClient; now: () => string };

export type Refusal = { ok: false; message: string };

// Fixed texts. They hold nothing of what was asked.
export const NOT_ACCESSIBLE: Refusal = { ok: false, message: "Project not found or not accessible." };
export const NO_ASSESSMENT: Refusal = { ok: false, message: "No ContextGuard assessment in this project yet. Open ContextGuard in the project to load or import one." };
// Neither the input nor the context names a project, so the agent asks the user.
export const PROJECT_NEEDED: Refusal = { ok: false, message: "No Jira project is known for this request. Ask the user for the Jira project key." };
// The text for a failure without its own text, the same as the resolver's. It names nothing.
export const FAILED: Refusal = { ok: false, message: COULD_NOT_COMPLETE };

export const ProjectKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,9}$/);
// The input's project when it is given, otherwise the open Jira page's project.
export function projectKeyIn(payload: unknown): unknown {
  const ofInput = fieldOf(payload, "projectKey");
  return isNotGiven(ofInput) ? fieldOf(fieldOf(fieldOf(payload, "context"), "jira"), "projectKey") : ofInput;
}

// The newest by createdAt. Stored times are in canonical form, where a later instant is a greater
// text. If two share one time, the first stays, as on Home.
export function newestOf(assessments: Assessment[]): Assessment | undefined {
  return assessments.reduce<Assessment | undefined>((newest, candidate) => (newest === undefined || candidate.createdAt > newest.createdAt ? candidate : newest), undefined);
}

// When the user may not see the project, Jira answers the permissions question with 404 or 403, as
// it answers the lookup with 404. The user can lose that access between the two requests. Any other
// failure is none of these.
export async function canBrowse(jira: JiraClient, projectId: string): Promise<boolean> {
  try {
    return (await jira.myPermissions(projectId)).has("BROWSE_PROJECTS");
  } catch (error: unknown) {
    if (error instanceof JiraError && (error.status === 403 || error.status === 404)) {
      return false;
    }
    throw error;
  }
}

export type NewestAssessment = { ok: true; app: AppDeps; projectId: string; assessmentId: string };

// The project is looked up as the user, who must be allowed to browse it, however its key arrived.
// A project id in the payload is never used.
export async function browsableProjectOf(deps: RovoDeps, payload: unknown): Promise<{ ok: true; projectId: string } | Refusal> {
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
  return { ok: true, projectId };
}

// Only for a project that browsableProjectOf gave: its repository is opened only after Jira has
// said that the user may browse the project.
export async function newestAssessmentIn(deps: RovoDeps, projectId: string): Promise<NewestAssessment | Refusal> {
  const app: AppDeps = { repo: await deps.repoFor(projectId), now: deps.now };
  const newest = newestOf(await app.repo.listAssessments());
  return newest === undefined ? NO_ASSESSMENT : { ok: true, app, projectId, assessmentId: newest.id };
}

export async function newestAssessmentOf(deps: RovoDeps, payload: unknown): Promise<NewestAssessment | Refusal> {
  const project = await browsableProjectOf(deps, payload);
  return project.ok ? newestAssessmentIn(deps, project.projectId) : project;
}

// The app page, the agent and the tools count with one function, so they cannot disagree.
export async function newestCountedPage(deps: RovoDeps, payload: unknown): Promise<{ ok: true; counted: CountedPage } | Refusal> {
  const newest = await newestAssessmentOf(deps, payload);
  if (!newest.ok) {
    return newest;
  }
  const counted = await countedPageOf(newest.app, deps.jira, newest.projectId, newest.assessmentId);
  return counted === undefined ? NO_ASSESSMENT : { ok: true, counted };
}
