import { randomBytes } from "node:crypto";

import api, { assumeTrustedRoute } from "@forge/api";
import Resolver from "@forge/resolver";

import { createJiraClient } from "../adapters/jira";
import { kvsAsKvLike } from "../adapters/kv";
import { openKvsRepository } from "../adapters/kvs-repo";
import { issueFinding, type ReadDeps } from "./handlers";

const deps: ReadDeps = {
  // Opening a repository writes nothing. The id of a new generation is drawn by a reset
  // only, which this function cannot ask for.
  repoFor: (projectId) => openKvsRepository(kvsAsKvLike, projectId, () => randomBytes(16).toString("hex")),
  // asUser: Jira answers for the person who is looking at the issue, so the permissions are theirs.
  // assumeTrustedRoute does not validate; the client checks every value that it puts into a path.
  jira: createJiraClient((path, init) =>
    api.asUser().requestJira(assumeTrustedRoute(path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }),
  ),
  now: () => new Date().toISOString(),
};

// The function issue-panel of manifest.yml, behind the panel of a Jira issue. It has the one
// definition issueFinding, which reads only, and none of the project page.
const resolver = new Resolver();

resolver.define("issueFinding", (req) => issueFinding(deps, req));

export const handler = resolver.getDefinitions();
