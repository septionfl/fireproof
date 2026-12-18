import { afterEach, expect, test, vi } from "vitest";

import { kvsWithPrefixQuery } from "../../src/connector/kvs-prefix";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Forge storage as @forge/kvs reaches it (tests/adapters/kv.test.ts), with the bodies of the
// queries that it was asked.
function forgeStorage(keys: readonly string[]): { queries: unknown[] } {
  const storage = fakeForgeStorage();
  keys.forEach((key) => storage.stored.set(key, true));
  const queries: unknown[] = [];
  vi.stubGlobal("__forge_fetch__", (target: unknown, path: string, init: { body: string }) => {
    if (path === "/api/v1/query") {
      queries.push(JSON.parse(init.body));
    }
    return storage.fetch(target, path, init);
  });
  return { queries };
}

function numbered(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(3, "0")}`);
}

test("the keys with a prefix are the keys that begin with it, and no other", async () => {
  forgeStorage(["v1:twg:sent:connection-1:10000-f_1", "v1:twg:sent:connection-10:10000-f_1", "v1:twg:scan:connection-1:scan-1", "v1:p:10000:generation"]);

  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:sent:connection-1:")).toEqual(["v1:twg:sent:connection-1:10000-f_1"]);
});

// The reference of the query of Forge storage: a page holds at most 100 results, and a cursor
// leads to the next one.
test("250 keys are read in pages of 100, each from the cursor of the one before", async () => {
  const keys = numbered("v1:twg:sent:connection-1:", 250);
  const { queries } = forgeStorage([...keys, "v1:p:10000:generation"]);

  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:sent:connection-1:")).toEqual(keys);

  const where = [{ property: "key", condition: "BEGINS_WITH", values: ["v1:twg:sent:connection-1:"] }];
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

  await kvsWithPrefixQuery.set("v1:twg:scan:connection-1:scan-1", true, { failIfExists: true });

  expect(await kvsWithPrefixQuery.get("v1:twg:scan:connection-1:scan-1")).toBe(true);
  await expect(kvsWithPrefixQuery.set("v1:twg:scan:connection-1:scan-1", true, { failIfExists: true })).rejects.toMatchObject({ name: "KeyExistsError" });
  await kvsWithPrefixQuery.delete("v1:twg:scan:connection-1:scan-1");
  expect(await kvsWithPrefixQuery.keysWithPrefix("v1:twg:")).toEqual([]);
});
