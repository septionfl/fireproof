import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute, webTrigger } from "@forge/api";
import Resolver from "@forge/resolver";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository, resetKvsRepository } from "../adapters/kvs-repo";
import { newCiToken } from "../ci/tokens";
import { HANDLERS, type HandlerDeps } from "./handlers";

// The generation of a project is 128 random bits, as 32 lower-case hex digits.
function newGeneration(): string {
  return randomBytes(16).toString("hex");
}

const deps: HandlerDeps = {
  repoFor: (projectId) => openKvsRepository(kvsAsKvLike, projectId, newGeneration),
  resetProject: (projectId) => resetKvsRepository(kvsAsKvLike, projectId, newGeneration),
  // asUser: Jira answers for the person who is looking at the page, so the permissions are theirs.
  // assumeTrustedRoute does not validate; the client checks every value that it puts into a path.
  jira: createJiraClient((path, init) =>
    api.asUser().requestJira(assumeTrustedRoute(path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }),
  ),
  now: () => new Date().toISOString(),
  newKey: () => randomBytes(6).toString("hex"),
  // The key of the web trigger in manifest.yml. Its URL is the same for every project.
  ci: { kv: kvsAsKvLike, gateUrl: () => webTrigger.getUrl("contextguard-ci-gate"), newToken: newCiToken },
};

const resolver = new Resolver();

for (const [name, handle] of Object.entries(HANDLERS)) {
  resolver.define(name, (req) => handle(deps, req));
}

export const handler = resolver.getDefinitions();
