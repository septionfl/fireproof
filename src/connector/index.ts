import { randomUUID } from "node:crypto";

import api, { getAppContext } from "@forge/api";
import { graph } from "@forge/teamwork-graph";

import { onConnectionChange as changeOfAConnection, taskRunner as runOfTheTask, type ConnectorAnswer, type ConnectorDeps, type ConnectorLogLine } from "./handlers";
import { kvsWithPrefixQuery } from "./kvs-prefix";
import { findingsOfEveryProject } from "./read";
import { siteUrlOf } from "./site-url";

// The one place of the connector that writes to the log. A sync that sent every finding is
// information; a failure, a rejected document and a project that could not be read are errors.
function log(line: ConnectorLogLine): void {
  if ("error" in line || line.rejected > 0 || line.unreadableProjects > 0) {
    console.error(JSON.stringify(line));
    return;
  }
  console.info(JSON.stringify(line));
}

// The site of the installation: the first context that has a cloud id. asApp: no person asks for
// a sync.
function siteUrl(): Promise<string> {
  const cloudId = getAppContext().installation?.contexts.find((context) => context.cloudId !== undefined)?.cloudId;
  return siteUrlOf((query, variables) => api.asApp().requestGraph(query, variables), cloudId);
}

const deps: ConnectorDeps = {
  graph,
  kv: kvsWithPrefixQuery,
  findings: () => findingsOfEveryProject({ kv: kvsWithPrefixQuery, now: () => new Date().toISOString(), siteUrl }),
  // The id of a root task is a UUID v4.
  newTaskId: randomUUID,
  log,
};

// The functions connector-change and connector-task of manifest.yml. Forge gives the request as
// the first argument. Neither throws: every error ends in the
// answer and in the log.
export function onConnectionChange(request: unknown): Promise<ConnectorAnswer> {
  return changeOfAConnection(deps, request);
}

export function taskRunner(request: unknown): Promise<ConnectorAnswer> {
  return runOfTheTask(deps, request);
}
