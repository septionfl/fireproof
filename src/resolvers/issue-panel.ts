import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";
import Resolver from "@forge/resolver";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository } from "../adapters/kvs-repo";
import { issueFinding, type ReadDeps } from "./handlers";

const deps: ReadDeps = {
  // Opening a repository writes nothing. Only a reset draws a new generation id, and this function
  // cannot ask for one.
  repoFor: (projectId) => openKvsRepository(kvsAsKvLike, projectId, () => randomBytes(16).toString("hex")),
  // asUser: Jira answers for the person looking at the issue, so the permissions are theirs.
  // assumeTrustedRoute does not validate; the client checks every value it puts into a path.
  jira: createJiraClient((path, init) =>
    api.asUser().requestJira(assumeTrustedRoute(path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }),
  ),
  now: () => new Date().toISOString(),
};

// The issue-panel function in manifest.yml, behind a Jira issue's panel. Its one definition is
// issueFinding, which only reads, and it has none of the project page's definitions.
const resolver = new Resolver();

resolver.define("issueFinding", (req) => issueFinding(deps, req));

export const handler = resolver.getDefinitions();
