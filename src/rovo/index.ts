import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository } from "../adapters/kvs-repo";
import { getAssessmentStatusAction, type RovoDeps, type RovoResult } from "./actions";

const deps: RovoDeps = {
  // Opening a repository writes nothing. Only a reset draws a new generation id, and the action
  // never asks for one.
  repoFor: (projectId) => openKvsRepository(kvsAsKvLike, projectId, () => randomBytes(16).toString("hex")),
  // asUser: Jira answers for the person who is chatting, so the project and its permissions are
  // theirs. assumeTrustedRoute does not validate; the client checks every value it puts into a
  // path.
  jira: createJiraClient((path, init) =>
    api.asUser().requestJira(assumeTrustedRoute(path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }),
  ),
  now: () => new Date().toISOString(),
};

// The rovo-status function in manifest.yml, behind the agent's action. Rovo calls it with a payload
// that holds the action's inputs and, in some places, the open page's context. The action ends
// every error except the one that asks the user for access. This function does nothing beside it,
// so nothing else is thrown to Rovo.
export function rovoGetAssessmentStatus(payload: unknown): Promise<RovoResult> {
  return getAssessmentStatusAction(deps, payload);
}
