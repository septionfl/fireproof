import type { JiraClient, Permission } from "../adapters/jira";
import type { Actor } from "../app/assessment";
import { CI_ACTOR_ID } from "../app/ci-actor";
import type { RequestLike } from "./handlers";
import { fail, ok, type Result } from "./result";

export type Caller = { projectId: string; actor: Actor; permissions: Set<Permission> };

// The id goes into the key of every stored value and into the path of a Jira request.
const PROJECT_ID = /^\d+$/;

// The plan has one message for a context that cannot be used. The panel of an issue has it
// for a context that names no issue.
export const CONTEXT_CANNOT_BE_USED = "Open ContextGuard from a Jira project.";

// The project and the account come from the Forge context and never from the payload, and the
// permissions are the ones that Jira gives this user in that project. The history
// and the check runs tell the CI pipeline by its actor (K7), so no user acts with that account id,
// and what a user writes is never shown as the pipeline.
export async function resolveCaller(jira: JiraClient, req: RequestLike): Promise<Result<Caller>> {
  const projectId = req.context.extension?.project?.id;
  const accountId = req.context.accountId;
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || typeof accountId !== "string" || accountId === "" || accountId === CI_ACTOR_ID) {
    // The plan has no message of its own for a missing account, nor for one that is not of a user.
    return fail("FORBIDDEN", CONTEXT_CANNOT_BE_USED);
  }
  return ok({ projectId, actor: { accountId }, permissions: await jira.myPermissions(projectId) });
}
