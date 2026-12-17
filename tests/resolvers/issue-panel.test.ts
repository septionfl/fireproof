import { readFileSync } from "node:fs";

import { afterEach, expect, test, vi } from "vitest";

import { handler as projectPageHandler } from "../../src/resolvers/index";
import { handler } from "../../src/resolvers/issue-panel";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The manifest is read as text, as tests/rovo/manifest.test.ts reads it.
const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");
const lines = manifest.split("\n");

// A native module with the title "ContextGuard" and no display conditions, whose resolver
// and resource are its own. Forge needs a label beside the title (manifest reference, "Jira issue
// context").
test("the manifest has the panel of an issue, with a resolver and a resource of its own and no display conditions", () => {
  expect(manifest).toContain(
    [
      "  jira:issueContext:",
      "    - key: contextguard-issue-panel",
      "      resource: issue-panel-ui",
      "      resolver:",
      "        function: issue-panel",
      "      render: native",
      "      title: ContextGuard",
      "      label: ContextGuard",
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

  expect(keys).toEqual(["resolver", "rovo-status", "issue-panel"]);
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
      "      title: ContextGuard",
      "",
    ].join("\n"),
  );
  expect(manifest).toContain("    - key: resolver\n      handler: resolvers/index.handler\n");
  expect(manifest).toContain("  - key: main\n    path: src/frontend/index.tsx\n");
});

// The panel needs no scope that the app did not have. These are the original four.
test("the scopes of the manifest are the four that it had before the panel", () => {
  const start = lines.indexOf("  scopes:");
  const end = lines.findIndex((line, index) => index > start && !line.startsWith("    - "));
  expect(start).toBeGreaterThan(-1);
  expect(lines.slice(start + 1, end)).toEqual(["    - read:jira-work", "    - write:jira-work", "    - read:jira-user", "    - storage:app"]);
  expect(lines.filter((line) => line === "  scopes:")).toHaveLength(1);
});

const PRINCIPAL = { principal: { accountId: "acc-1" } };
const ON_AN_ISSUE = { extension: { project: { id: "10000" }, issue: { id: "10001", key: "MHI-2" } } };

// The resolver of the panel has one function. An unknown function key is an error of
// @forge/resolver, so an answer of the handler shows that the name is defined.
test("issueFinding is a deployed function of the panel", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = await handler({ call: { functionKey: "issueFinding", payload: {} }, context: {} }, PRINCIPAL);

  expect(response).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Open ContextGuard from a Jira project." } });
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
