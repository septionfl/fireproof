import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository } from "../adapters/kvs-repo";
import { getAssessmentStatusAction, type RovoResult } from "./actions";
import { checkMedicationRequestTool, type CheckToolResult } from "./check-tool";
import { getReleaseGateAction, type GateToolDeps, type GateToolResult } from "./gate-tool";

const deps: GateToolDeps = {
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
  // The release-gate tool reads the storage as the CI gate's function does (src/ci/index.ts).
  kv: kvsAsKvLike,
};

// The rovo-status function in manifest.yml, behind the agent's action. Rovo calls it with a payload
// that holds the action's inputs and, in some places, the open page's context. The action ends
// every error except the one that asks the user for access. This function does nothing beside it,
// so nothing else is thrown to Rovo.
export function rovoGetAssessmentStatus(payload: unknown): Promise<RovoResult> {
  return getAssessmentStatusAction(deps, payload);
}

// The MCP tools' functions. Each answers every input, as the action does. The check is synchronous
// and Forge awaits a function, so it is returned as a promise.
export function rovoCheckMedicationRequest(payload: unknown): Promise<CheckToolResult> {
  return Promise.resolve(checkMedicationRequestTool(payload));
}

export function rovoGetReleaseGate(payload: unknown): Promise<GateToolResult> {
  return getReleaseGateAction(deps, payload);
}
