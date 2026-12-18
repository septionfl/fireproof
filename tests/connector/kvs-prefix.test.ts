import { afterEach, expect, test, vi } from "vitest";

import { kvsWithPrefixQuery } from "../../src/connector/kvs-prefix";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Forge storage as @forge/kvs reaches it (tests/adapters/kv.test.ts), with the bodies of the
// queries and of the writes that it was asked.
function forgeStorage(keys: readonly string[]): { queries: unknown[]; sets: unknown[]; storage: ReturnType<typeof fakeForgeStorage> } {
  const storage = fakeForgeStorage();
  keys.forEach((key) => storage.stored.set(key, true));
  const queries: unknown[] = [];
  const sets: unknown[] = [];
  vi.stubGlobal("__forge_fetch__", (target: unknown, path: string, init: { body: string }) => {
    if (path === "/api/v1/query") {
      queries.push(JSON.parse(init.body));
    }
    if (path === "/api/v1/set") {
      sets.push(JSON.parse(init.body));
    }
    return storage.fetch(target, path, init);
  });
  return { queries, sets, storage };
}

function numbered(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(3, "0")}`);
}

test("the keys with a prefix are the keys that begin with it, and no other", async () => {
  forgeStorage(["v1:twg:scan:c1:s1", "v1:twg:scan:c10:s1", "v1:twg:task:t1", "v1:p:10000:generation"]);

  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:scan:c1:")).toEqual(["v1:twg:scan:c1:s1"]);
});

// The reference of the query of Forge storage: a page holds at most 100 results, and a cursor
// leads to the next one.
test("250 keys are read in pages of 100, each from the cursor of the one before", async () => {
  const keys = numbered("v1:twg:scan:c1:", 250);
  const { queries } = forgeStorage([...keys, "v1:p:10000:generation"]);

  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:scan:c1:")).toEqual(keys);

  const where = [{ property: "key", condition: "BEGINS_WITH", values: ["v1:twg:scan:c1:"] }];
  expect(queries).toEqual([
    { limit: 100, where },
    { limit: 100, after: keys[99], where },
    { limit: 100, after: keys[199], where },
  ]);
});

test("a prefix that no key has gives no key, in one query", async () => {
  const { queries } = forgeStorage(["v1:p:10000:generation"]);

  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:")).toEqual([]);
  expect(queries).toHaveLength(1);
});

test("the other operations are those of the storage of the app", async () => {
  forgeStorage([]);

  await kvsWithPrefixQuery.set("v1:twg:task:t1", true, { failIfExists: true });

  expect(await kvsWithPrefixQuery.get("v1:twg:task:t1")).toBe(true);
  await expect(kvsWithPrefixQuery.set("v1:twg:task:t1", true, { failIfExists: true })).rejects.toMatchObject({ name: "KeyExistsError" });
  await kvsWithPrefixQuery.delete("v1:twg:task:t1");
  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:")).toEqual([]);
});

// The reference of kvs.set, "Time-to-live (TTL)": a relative time, from the write.
test("a value that expires is written with its time to live in hours", async () => {
  const { sets } = forgeStorage([]);

  await kvsWithPrefixQuery.setExpiring("v1:twg:scan:c1:s1", "synthetic", { hours: 24 });

  expect(sets).toEqual([{ key: "v1:twg:scan:c1:s1", value: "synthetic", options: { ttl: { value: 24, unit: "HOURS" } } }]);
  expect(await kvsWithPrefixQuery.get("v1:twg:scan:c1:s1")).toBe("synthetic");
});

test("a value that expires and must be new is written with the key policy, and is refused when its key is stored", async () => {
  const { sets } = forgeStorage([]);

  await kvsWithPrefixQuery.setExpiring("v1:twg:lease:c1:1", { owner: "synthetic-1" }, { hours: 1, failIfExists: true });

  await expect(kvsWithPrefixQuery.setExpiring("v1:twg:lease:c1:1", { owner: "synthetic-2" }, { hours: 1, failIfExists: true })).rejects.toMatchObject({ name: "KeyExistsError" });
  expect(sets[0]).toEqual({ key: "v1:twg:lease:c1:1", value: { owner: "synthetic-1" }, options: { ttl: { value: 1, unit: "HOURS" }, keyPolicy: "FAIL_IF_EXISTS" } });
  expect(await kvsWithPrefixQuery.get("v1:twg:lease:c1:1")).toEqual({ owner: "synthetic-1" });
});

test("a failure of the storage while such a value is written is passed on, and is no conflict of keys", async () => {
  const { storage } = forgeStorage([]);
  storage.respondOnceWith(Response.json({ code: "INTERNAL_SERVER_ERROR", message: "synthetic" }, { status: 500 }));

  const failure: unknown = await kvsWithPrefixQuery.setExpiring("v1:twg:lease:c1:1", { owner: "synthetic-1" }, { hours: 1, failIfExists: true }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toMatchObject({ name: "KeyExistsError" });
});
