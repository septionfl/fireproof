import type { JiraClient, Permission } from "../adapters/jira";
import type { Actor } from "../app/assessment";
import { CI_ACTOR_ID } from "../app/ci-actor";
import type { RequestLike } from "./handlers";
import { fail, ok, type Result } from "./result";

export type Caller = { projectId: string; actor: Actor; permissions: Set<Permission> };

// The id goes into every stored value's key and into a Jira request's path.
const PROJECT_ID = /^\d+$/;

// One message stands for every unusable context. An issue's panel uses it for a context that names
// no issue.
export const CONTEXT_CANNOT_BE_USED = "Open ContextGuard from a Jira project.";

// The project and the account come from the Forge context, never from the payload. The permissions
// are the ones Jira gives this user in that project. The history and the check runs identify the CI
// pipeline by its actor. So no user acts with that account id, and nothing a user writes is shown
// as the pipeline.
export async function resolveCaller(jira: JiraClient, req: RequestLike): Promise<Result<Caller>> {
  const projectId = req.context.extension?.project?.id;
  const accountId = req.context.accountId;
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || typeof accountId !== "string" || accountId === "" || accountId === CI_ACTOR_ID) {
    // A missing account, and one that is not a user's, have no message of their own.
    return fail("FORBIDDEN", CONTEXT_CANNOT_BE_USED);
  }
  return ok({ projectId, actor: { accountId }, permissions: await jira.myPermissions(projectId) });
}
