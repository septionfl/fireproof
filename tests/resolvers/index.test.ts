import { afterEach, expect, test, vi } from "vitest";

import { handler } from "../../src/resolvers/index";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("the deployed ping function round-trips a project-scoped key through Forge storage", async () => {
  const storage = fakeForgeStorage();
  vi.stubGlobal("__forge_fetch__", storage.fetch);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-08T00:00:00.000Z") });

  // @forge/resolver takes the account id from the runtime payload's principal, not from `context`.
  const response = await handler(
    { call: { functionKey: "ping", payload: {} }, context: { extension: { project: { id: "10000" } } } },
    { principal: { accountId: "acc-1" } },
  );

  expect(response).toEqual({
    ok: true,
    data: { projectId: "10000", accountId: "acc-1", roundTrip: "2026-12-08T00:00:00.000Z" },
  });
  expect(storage.stored.get("v1:p:10000:ping")).toBe("2026-12-08T00:00:00.000Z");
});

// Every handler is a deployed function. An unknown function key is an error
// of @forge/resolver, so an answer of the handler shows that the name is defined.
test.each(["loadSample", "importBundle", "listAssessments", "getAssessment", "getFinding", "runCheck", "createRemediation", "resetDemo"])(
  "%s is a deployed function",
  async (functionKey) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await handler({ call: { functionKey, payload: {} }, context: {} }, { principal: { accountId: "acc-1" } });
    expect(response).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Open ContextGuard from a Jira project." } });
    vi.restoreAllMocks();
  },
);

// The wiring: Jira is asked as the user, and a reset writes a generation
// of 32 hex digits, which the repository takes from the wiring.
test("a deployed handler asks Jira as the user for the permissions, and reads and resets the project in Forge storage", async () => {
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

  const context = { extension: { project: { id: "10000" } } };
  const listed = await handler({ call: { functionKey: "listAssessments", payload: {} }, context }, { principal: { accountId: "acc-1" } });
  expect(storage.stored.size).toBe(0);
  const reset = await handler({ call: { functionKey: "resetDemo", payload: {} }, context }, { principal: { accountId: "acc-1" } });

  expect(listed).toEqual({ ok: true, data: [] });
  expect(reset).toEqual({ ok: true, data: { reset: true } });
  expect(jiraRequests.slice(0, 1)).toEqual([
    {
      target: { type: "fpp", provider: "user", remote: "jira" },
      path: "/rest/api/3/mypermissions?projectId=10000&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS,CREATE_ISSUES",
      method: "GET",
    },
  ]);
  expect(storage.stored.get("v1:p:10000:generation")).toMatch(/^[0-9a-f]{32}$/);
});
