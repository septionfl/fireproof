import { readFileSync } from "node:fs";

import { afterEach, expect, test, vi } from "vitest";

import { kvsAsKvLike } from "../../src/adapters/kv";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { hashJson } from "../../src/engine/canonical";
import { handler as projectPageHandler } from "../../src/resolvers/index";
import { handler } from "../../src/resolvers/issue-panel";
import { CASE_T } from "../../src/sample/case-t";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";
import { seqGen } from "../helpers/generation-ids";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The manifest is read as text, as tests/rovo/manifest.test.ts reads it.
const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");
const lines = manifest.split("\n");

// A native module with the title "Fireproof" and no display conditions, whose resolver and
// resource are its own. Forge needs a label beside the title (manifest reference, "Jira issue
// context"). With the title as the label too, the head of the folded panel showed the app's name
// twice, so the label is "Finding status".
test("the manifest has the panel of an issue, with a resolver and a resource of its own and no display conditions", () => {
  expect(manifest).toContain(
    [
      "  jira:issueContext:",
      "    - key: contextguard-issue-panel",
      "      resource: issue-panel-ui",
      "      resolver:",
      "        function: issue-panel",
      "      render: native",
      "      title: Fireproof",
      "      label: Finding status",
      "",
    ].join("\n"),
  );
  expect(manifest).not.toContain("displayConditions");
  expect(manifest).toContain("    - key: issue-panel\n      handler: resolvers/issue-panel.handler\n");
  expect(manifest).toContain("  - key: issue-panel-ui\n    path: src/frontend/issue-panel.tsx\n");
});

// Forge takes at most 23 characters for the key of a function (tests/rovo/manifest.test.ts). The
// app has three functions: the resolver of the project page, the action of the agent, and the
// resolver of the panel.
test("the function of the panel is the third function of the manifest, and its key has at most 23 characters", () => {
  const start = lines.indexOf("  function:");
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  const keys = lines.slice(start + 1, end).flatMap((line) => /^ {4}- key: (\S+)$/.exec(line)?.slice(1) ?? []);

  // The two functions of the connector come after it, the one of the CI gate, and the two of the
  // MCP tools.
  expect(keys).toEqual(["resolver", "rovo-status", "issue-panel", "connector-change", "connector-task", "ci-gate", "rovo-check", "rovo-gate"]);
  expect(keys.filter((key) => key.length > 23)).toEqual([]);
});

test("the module of the project page is as it was before the panel", () => {
  expect(manifest).toContain(
    [
      "  jira:projectPage:",
      "    - key: cg-app-hello-world-project-page",
      "      resource: main",
      "      resolver:",
      "        function: resolver",
      "      render: native",
      "      title: Fireproof",
      "",
    ].join("\n"),
  );
  expect(manifest).toContain("    - key: resolver\n      handler: resolvers/index.handler\n");
  expect(manifest).toContain("  - key: main\n    path: src/frontend/index.tsx\n");
});

// The panel needs no scope that the app did not have: the first four are those of the first deploy.
// The connector adds the scopes of Teamwork Graph, and no scope of the Jira REST API.
// delete:object:jira is one of them, because the platform requires the three; the connector still
// deletes no document.
test("the scopes of the manifest are the four of the first deploy and the three of Teamwork Graph", () => {
  const start = lines.indexOf("  scopes:");
  const end = lines.findIndex((line, index) => index > start && !line.startsWith("    - "));
  expect(start).toBeGreaterThan(-1);
  expect(lines.slice(start + 1, end)).toEqual([
    "    - read:jira-work",
    "    - write:jira-work",
    "    - read:jira-user",
    "    - storage:app",
    "    - read:object:jira",
    "    - write:object:jira",
    "    - delete:object:jira",
  ]);
  expect(lines.filter((line) => line === "  scopes:")).toHaveLength(1);
});

const PRINCIPAL = { principal: { accountId: "acc-1" } };
const ON_AN_ISSUE = { extension: { project: { id: "10000" }, issue: { id: "10001", key: "MHI-2" } } };

// The resolver of the panel has one function. An unknown function key is an error of
// @forge/resolver, so an answer of the handler shows that the name is defined.
test("issueFinding is a deployed function of the panel", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = await handler({ call: { functionKey: "issueFinding", payload: {} }, context: {} }, PRINCIPAL);

  expect(response).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Open Fireproof from a Jira project." } });
});

test.each(["loadSample", "importBundle", "listAssessments", "getAssessment", "getFinding", "runCheck", "createRemediation", "resetDemo"])(
  "%s is no function of the panel",
  async (functionKey) => {
    await expect(handler({ call: { functionKey, payload: {} }, context: ON_AN_ISSUE }, PRINCIPAL)).rejects.toThrow(`Resolver has no definition for '${functionKey}'.`);
  },
);

test("issueFinding is no function of the resolver of the project page", async () => {
  await expect(projectPageHandler({ call: { functionKey: "issueFinding", payload: {} }, context: ON_AN_ISSUE }, PRINCIPAL)).rejects.toThrow(
    "Resolver has no definition for 'issueFinding'.",
  );
});

// The wiring: Jira is asked as the user, the storage is the one that the project page wrote, and
// the function writes nothing to it.
test("the deployed issueFinding asks Jira as the user, reads the storage of the app and writes nothing", async () => {
  const storage = fakeForgeStorage();
  const jiraRequests: unknown[] = [];
  vi.stubGlobal("__forge_fetch__", (target: object, path: string, init: { body: string; method?: string }) => {
    // The KVS package and the Jira client both go through this one function of the runtime.
    if ("remote" in target && target.remote === "jira") {
      jiraRequests.push({ target, path, method: init.method });
      return Promise.resolve(Response.json({ permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: true } } }));
    }
    return storage.fetch(target, path, init);
  });
  const loaded = await projectPageHandler({ call: { functionKey: "loadSample", payload: {} }, context: { extension: { project: { id: "10000" } } } }, PRINCIPAL);
  expect(loaded).toMatchObject({ ok: true, data: { created: true } });
  const storedBefore = structuredClone([...storage.stored]);
  jiraRequests.length = 0;

  const response = await handler({ call: { functionKey: "issueFinding", payload: {} }, context: ON_AN_ISSUE }, PRINCIPAL);

  expect(response).toEqual({ ok: true, data: "NOT_LINKED" });
  expect(jiraRequests).toEqual([
    {
      target: { type: "fpp", provider: "user", remote: "jira" },
      path: "/rest/api/3/mypermissions?projectId=10000&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS,CREATE_ISSUES",
      method: "GET",
    },
  ]);
  expect(storedBefore.length).toBeGreaterThan(0);
  expect([...storage.stored]).toEqual(storedBefore);
});

const ON_THE_WORK_ITEM = { extension: { project: { id: "10000" }, issue: { id: "10007" } } };

type Runtime = {
  storage: ReturnType<typeof fakeForgeStorage>;
  // The path of every request to the storage, in call order.
  storagePaths: string[];
  // From now on Jira gives the user these permissions, in every project.
  userMay: (permissions: readonly string[]) => void;
};

// The runtime of Forge, as @forge/api and @forge/kvs reach it: one function for Jira and for the
// storage (tests/rovo/index.test.ts). The user may do everything, and the search of Jira shows no
// issue.
function forgeRuntime(): Runtime {
  const storage = fakeForgeStorage();
  const storagePaths: string[] = [];
  let granted: readonly string[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];
  vi.stubGlobal("__forge_fetch__", (target: object, path: string, init: { body: string }) => {
    if ("remote" in target && target.remote === "jira") {
      const answer = path === "/rest/api/3/search/jql" ? { issues: [] } : { permissions: Object.fromEntries(granted.map((permission) => [permission, { havePermission: true }])) };
      return Promise.resolve(Response.json(answer));
    }
    storagePaths.push(path);
    return storage.fetch(target, path, init);
  });
  return {
    storage,
    storagePaths,
    userMay: (permissions) => {
      granted = permissions;
    },
  };
}

// The sample is loaded into project 10000 through the resolver of the project page, and its
// finding of case-t is given the work item 10007, as tests/resolvers/handlers.test.ts gives it.
async function caseTHasTheWorkItem(): Promise<void> {
  const loaded = await projectPageHandler({ call: { functionKey: "loadSample", payload: {} }, context: { extension: { project: { id: "10000" } } } }, PRINCIPAL);
  expect(loaded).toMatchObject({ ok: true, data: { created: true } });
  const repo = await openKvsRepository(kvsAsKvLike, "10000", seqGen());
  const findingId = (await repo.listAssessments()).at(0)?.mappings.find((candidate) => candidate.artifactName === "case-t")?.findingId;
  const stored = findingId === undefined ? undefined : await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error("the sample has no finding of case-t");
  }
  await repo.putFinding(
    {
      ...stored,
      remediation: { state: "CREATED", correlationKey: "0123456789ab", issueId: "10007", issueKey: "MHI-7", createdAt: "2026-12-11T03:30:00.000Z", forArtifactHash: hashJson(CASE_T.artifactMissing) },
    },
    stored.revision,
  );
}

// Version 2.0.2 of @forge/resolver gives a function the empty object for a payload that is falsy
// (out/index.js: "payload || {}"), as it does for the eight functions of the project page. The
// three tests below hold that behaviour of the SDK as it is now; it is no rule of the app. A
// payload that the SDK made empty names nothing, so the project, the issue and the permissions are
// still the ones of the context.
const FALSY_PAYLOADS = [false, 0, null, ""];

test.each(FALSY_PAYLOADS)("the deployed issueFinding answers the payload %j as it answers the empty object, and writes nothing", async (payload) => {
  const runtime = forgeRuntime();
  await caseTHasTheWorkItem();
  const storedBefore = structuredClone([...runtime.storage.stored]);

  const answer = await handler({ call: { functionKey: "issueFinding", payload }, context: ON_THE_WORK_ITEM }, PRINCIPAL);

  expect(answer).toMatchObject({ ok: true, data: { assessmentName: "Meridian sample migration", artifactName: "case-t", elementId: "MedicationRequest.dosageInstruction" } });
  expect(answer).toEqual(await handler({ call: { functionKey: "issueFinding", payload: {} }, context: ON_THE_WORK_ITEM }, PRINCIPAL));
  expect([...runtime.storage.stored]).toEqual(storedBefore);
});

test.each(FALSY_PAYLOADS)("the deployed issueFinding refuses the payload %j of a user without BROWSE_PROJECTS, before the storage is read", async (payload) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const runtime = forgeRuntime();
  await caseTHasTheWorkItem();
  runtime.userMay([]);
  const requestsBefore = runtime.storagePaths.length;

  const answer = await handler({ call: { functionKey: "issueFinding", payload }, context: ON_THE_WORK_ITEM }, PRINCIPAL);

  expect(answer).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "You need the BROWSE_PROJECTS permission in this project." } });
  expect(requestsBefore).toBeGreaterThan(0);
  expect(runtime.storagePaths.slice(requestsBefore)).toEqual([]);
});

test.each(FALSY_PAYLOADS)("the deployed issueFinding looks for the issue in the project of the context only, with the payload %j", async (payload) => {
  const runtime = forgeRuntime();
  await caseTHasTheWorkItem();
  const storedBefore = structuredClone([...runtime.storage.stored]);

  const answer = await handler({ call: { functionKey: "issueFinding", payload }, context: { extension: { project: { id: "20000" }, issue: { id: "10007" } } } }, PRINCIPAL);

  expect(answer).toEqual({ ok: true, data: "NOT_LINKED" });
  expect([...runtime.storage.stored]).toEqual(storedBefore);
});
