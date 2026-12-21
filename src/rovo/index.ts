import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository } from "../adapters/kvs-repo";
import { getAssessmentStatusAction, type RovoDeps, type RovoResult } from "./actions";

const deps: RovoDeps = {
  // Opening a repository writes nothing. The id of a new generation is drawn by a reset only, which
  // the action never asks for.
  repoFor: (projectId) => openKvsRepository(kvsAsKvLike, projectId, () => randomBytes(16).toString("hex")),
  // asUser: Jira answers for the person who is chatting, so the project and its permissions are
  // theirs. assumeTrustedRoute does not validate; the client checks every value that it puts into
  // a path.
  jira: createJiraClient((path, init) =>
    api.asUser().requestJira(assumeTrustedRoute(path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }),
  ),
  now: () => new Date().toISOString(),
};

// The function rovo-status of manifest.yml, behind the action of the agent. Rovo calls it with a
// payload that holds the inputs of the action and, in some places, the context of the page that
// is open. The action ends every error but the one that asks the user for access, and this function
// does nothing beside it, so nothing else is thrown to Rovo.
export function rovoGetAssessmentStatus(payload: unknown): Promise<RovoResult> {
  return getAssessmentStatusAction(deps, payload);
}
