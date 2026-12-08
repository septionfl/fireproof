import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { fail, ok, type Result } from "./result";

export type RequestLike = {
  payload: unknown;
  context: {
    accountId?: string;
    extension?: { project?: { id?: string; key?: string } };
  };
};

export async function pingHandler(
  deps: { kv: KvLike; now: () => string },
  req: RequestLike,
): Promise<Result<{ projectId: string; accountId: string; roundTrip: string }>> {
  // Only the Forge context names the project; a payload value could point at another project's keys.
  const projectId = req.context.extension?.project?.id;
  const accountId = req.context.accountId;
  if (!projectId || !accountId) {
    // The plan has one message for an unusable context and none for a
    // missing account, so both cases share it.
    return fail("FORBIDDEN", "Open ContextGuard from a Jira project.");
  }
  const key = `v1:p:${projectId}:ping`;
  await deps.kv.set(key, deps.now());
  const roundTrip = z.string().parse(await deps.kv.get(key));
  return ok({ projectId, accountId, roundTrip });
}
