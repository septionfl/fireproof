import { expect, test } from "vitest";
import { ZodError } from "zod";

import type { KvLike } from "../../src/adapters/kv-types";
import { pingHandler } from "../../src/resolvers/handlers";
import { fakeKv } from "../helpers/fake-kv";

const projectPageContext = { accountId: "acc-1", extension: { project: { id: "10000" } } };

test("ping writes and reads back a project-scoped key", async () => {
  const kv = fakeKv();
  const r = await pingHandler({ kv, now: () => "2026-12-08T00:00:00.000Z" },
    { payload: {}, context: { accountId: "acc-1", extension: { project: { id: "10000" } } } });
  expect(r).toEqual({ ok: true, data: { projectId: "10000", accountId: "acc-1", roundTrip: "2026-12-08T00:00:00.000Z" } });
  expect(await kv.get("v1:p:10000:ping")).toBe("2026-12-08T00:00:00.000Z");
});

// The plan's Step 6 asserts `message: expect.any(String)`. That matcher is typed `any`, which
// strictTypeChecked rejects, so this pins the plan's own copy for a context without a
// project instead.
test("ping without project context is forbidden", async () => {
  const r = await pingHandler({ kv: fakeKv(), now: () => "x" }, { payload: {}, context: {} });
  expect(r).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Open ContextGuard from a Jira project." } });
});

test("ping without an account id is forbidden and writes nothing", async () => {
  const kv = fakeKv();
  const r = await pingHandler({ kv, now: () => "x" },
    { payload: {}, context: { extension: { project: { id: "10000" } } } });
  expect(r).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Open ContextGuard from a Jira project." } });
  expect(await kv.get("v1:p:10000:ping")).toBeUndefined();
});

test("ping takes the project id from the Forge context, never from the payload", async () => {
  const kv = fakeKv();
  const r = await pingHandler({ kv, now: () => "t" },
    { payload: { projectId: "99999" }, context: projectPageContext });
  expect(r).toEqual({ ok: true, data: { projectId: "10000", accountId: "acc-1", roundTrip: "t" } });
  expect(await kv.get("v1:p:99999:ping")).toBeUndefined();
});

test("ping returns the value read back from storage, not the value it wrote", async () => {
  const kv: KvLike = { ...fakeKv(), get: () => Promise.resolve("read-from-storage") };
  const r = await pingHandler({ kv, now: () => "written" }, { payload: {}, context: projectPageContext });
  expect(r).toEqual({ ok: true, data: { projectId: "10000", accountId: "acc-1", roundTrip: "read-from-storage" } });
});

test("ping rejects when storage does not return the string it wrote", async () => {
  const kv: KvLike = { ...fakeKv(), get: () => Promise.resolve(undefined) };
  const ping = pingHandler({ kv, now: () => "written" }, { payload: {}, context: projectPageContext });
  await expect(ping).rejects.toBeInstanceOf(ZodError);
});
