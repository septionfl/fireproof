import type { JiraClient, Permission } from "../adapters/jira";
import type { Actor } from "../app/assessment";
import type { RequestLike } from "./handlers";
import { fail, ok, type Result } from "./result";

export type Caller = { projectId: string; actor: Actor; permissions: Set<Permission> };

// The id goes into the key of every stored value and into the path of a Jira request.
const PROJECT_ID = /^\d+$/;

// The plan has one message for a context that cannot be used. The panel of an issue has it
// for a context that names no issue.
export const CONTEXT_CANNOT_BE_USED = "Open ContextGuard from a Jira project.";

// The project and the account come from the Forge context and never from the payload, and the
// permissions are the ones that Jira gives this user in that project.
export async function resolveCaller(jira: JiraClient, req: RequestLike): Promise<Result<Caller>> {
  const projectId = req.context.extension?.project?.id;
  const accountId = req.context.accountId;
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || typeof accountId !== "string" || accountId === "") {
    // The plan has no message of its own for a missing account.
    return fail("FORBIDDEN", CONTEXT_CANNOT_BE_USED);
  }
  return ok({ projectId, actor: { accountId }, permissions: await jira.myPermissions(projectId) });
}
