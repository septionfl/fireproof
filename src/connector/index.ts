import { randomUUID } from "node:crypto";

import api, { getAppContext, route } from "@forge/api";
import { graph } from "@forge/teamwork-graph";

import { onConnectionChange as changeOfAConnection, taskRunner as runOfTheTask, type ConnectorAnswer, type ConnectorDeps, type ConnectorLogLine } from "./handlers";
import { kvsWithPrefixQuery } from "./kvs-prefix";
import { findingsOfEveryProject } from "./read";
import { siteUrlOf, textOf } from "./site-url";

// The one place where the connector logs. A sync that sent every finding is info; a failure, a
// rejected document, or a project or finding that could not be read is an error.
function log(line: ConnectorLogLine): void {
  if ("error" in line || line.rejected > 0 || line.unreadableProjects > 0 || line.unreadableFindings > 0) {
    console.error(JSON.stringify(line));
    return;
  }
  console.info(JSON.stringify(line));
}

// asApp: no person asks for a sync. Jira's server info is requested only when the gateway gives no
// site. It reads no project data and needs no scope.
function siteUrl(): Promise<string> {
  const cloudId = getAppContext().installation?.contexts.find((context) => context.cloudId !== undefined)?.cloudId;
  return siteUrlOf(
    {
      requestGraph: (query, variables) => api.asApp().requestGraph(query, variables),
      serverInfo: () => api.asApp().requestJira(route`/rest/api/3/serverInfo`, { headers: { Accept: "application/json" } }),
      gatewayGaveNoSite: (failure) => {
        log({ handler: "siteUrl", error: "GatewayGaveNoSite", gateway: textOf(failure) });
      },
    },
    cloudId,
  );
}

function now(): string {
  return new Date().toISOString();
}

const deps: ConnectorDeps = {
  graph,
  kv: kvsWithPrefixQuery,
  findings: () => findingsOfEveryProject({ kv: kvsWithPrefixQuery, now, siteUrl }),
  now,
  newTaskId: randomUUID,
  newGeneration: randomUUID,
  newLeaseOwner: randomUUID,
  newTombstoneId: randomUUID,
  pause: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
  log,
};

// The connector-change and connector-task functions in manifest.yml. Neither throws: every error
// ends in the answer and in the log.
export function onConnectionChange(request: unknown): Promise<ConnectorAnswer> {
  return changeOfAConnection(deps, request);
}

export function taskRunner(request: unknown): Promise<ConnectorAnswer> {
  return runOfTheTask(deps, request);
}
