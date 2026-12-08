import { ForgeKvsAPIError } from "@forge/kvs";
import { afterEach, expect, test, vi } from "vitest";

import { kvsAsKvLike } from "../../src/adapters/kv";
import { KeyExistsError } from "../../src/adapters/kv-types";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

function installFakeForgeStorage() {
  const storage = fakeForgeStorage();
  vi.stubGlobal("__forge_fetch__", storage.fetch);
  return storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("get resolves to undefined for a key that does not exist", async () => {
  installFakeForgeStorage();
  expect(await kvsAsKvLike.get("v1:p:10000:missing")).toBeUndefined();
});

test("set stores a value that get returns", async () => {
  const storage = installFakeForgeStorage();
  await kvsAsKvLike.set("v1:p:10000:ping", "2026-12-08T00:00:00.000Z");
  expect(storage.stored.get("v1:p:10000:ping")).toBe("2026-12-08T00:00:00.000Z");
  expect(await kvsAsKvLike.get("v1:p:10000:ping")).toBe("2026-12-08T00:00:00.000Z");
});

test("set overwrites an existing key by default", async () => {
  installFakeForgeStorage();
  await kvsAsKvLike.set("k", "first");
  await kvsAsKvLike.set("k", "second");
  expect(await kvsAsKvLike.get("k")).toBe("second");
});

test("set with failIfExists writes a key that does not exist", async () => {
  installFakeForgeStorage();
  await kvsAsKvLike.set("k", "first", { failIfExists: true });
  expect(await kvsAsKvLike.get("k")).toBe("first");
});

test("set with failIfExists rejects with KeyExistsError and keeps the stored value when the key exists", async () => {
  installFakeForgeStorage();
  await kvsAsKvLike.set("k", "first");
  await expect(kvsAsKvLike.set("k", "second", { failIfExists: true })).rejects.toBeInstanceOf(KeyExistsError);
  expect(await kvsAsKvLike.get("k")).toBe("first");
});

test("a 409 without the documented error code still counts as an existing key", async () => {
  const storage = installFakeForgeStorage();
  storage.respondOnceWith(new Response("", { status: 409 }));
  await expect(kvsAsKvLike.set("k", "v", { failIfExists: true })).rejects.toBeInstanceOf(KeyExistsError);
});

test("the documented error code counts as an existing key whatever the status", async () => {
  const storage = installFakeForgeStorage();
  storage.respondOnceWith(Response.json({ code: "KEY_CONFLICT", message: "fake" }, { status: 400 }));
  await expect(kvsAsKvLike.set("k", "v", { failIfExists: true })).rejects.toBeInstanceOf(KeyExistsError);
});

test("other storage failures are passed on, not reported as an existing key", async () => {
  const storage = installFakeForgeStorage();
  storage.respondOnceWith(Response.json({ code: "INTERNAL_SERVER_ERROR", message: "fake" }, { status: 500 }));
  await expect(kvsAsKvLike.set("k", "v", { failIfExists: true })).rejects.toBeInstanceOf(ForgeKvsAPIError);
});

test("delete removes a key, and deleting a missing key is not an error", async () => {
  installFakeForgeStorage();
  await kvsAsKvLike.set("k", "v");
  await kvsAsKvLike.delete("k");
  expect(await kvsAsKvLike.get("k")).toBeUndefined();
  await expect(kvsAsKvLike.delete("k")).resolves.toBeUndefined();
});
