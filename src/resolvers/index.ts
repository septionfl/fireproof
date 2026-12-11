import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";
import Resolver from "@forge/resolver";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository, resetKvsRepository } from "../adapters/kvs-repo";
import { HANDLERS, pingHandler, type HandlerDeps } from "./handlers";

// The generation of a project is 32 lower-case hex digits, where the plan has 8.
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
};

const resolver = new Resolver();

// Plan refinement in "Batasan": ping stays until The final cleanup removes it before the production deploy.
resolver.define("ping", (req) => pingHandler({ kv: kvsAsKvLike, now: deps.now }, req));

for (const [name, handle] of Object.entries(HANDLERS)) {
  resolver.define(name, (req) => handle(deps, req));
}

export const handler = resolver.getDefinitions();
