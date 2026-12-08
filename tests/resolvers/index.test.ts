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
