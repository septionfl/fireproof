import { expect, test } from "vitest";

import { KeyExistsError } from "../../src/adapters/kv-types";
import { fakeKv } from "./fake-kv";

test("get resolves to undefined for a key that was never written", async () => {
  expect(await fakeKv().get("missing")).toBeUndefined();
});

test("delete removes a key, and deleting a missing key is not an error", async () => {
  const kv = fakeKv();
  await kv.set("k", "v");
  await kv.delete("k");
  expect(await kv.get("k")).toBeUndefined();
  await expect(kv.delete("k")).resolves.toBeUndefined();
});

test("values are copied on write: changing the original afterwards does not change storage", async () => {
  const kv = fakeKv();
  const original = { tags: ["a"] };
  await kv.set("k", original);
  original.tags.push("b");
  expect(await kv.get("k")).toEqual({ tags: ["a"] });
});

test("values are copied on read: changing a result does not change storage", async () => {
  const kv = fakeKv();
  await kv.set("k", ["a"]);
  const firstRead = await kv.get("k");
  if (!Array.isArray(firstRead)) {
    throw new TypeError("expected the stored array to be returned");
  }
  firstRead.push("b");
  expect(await kv.get("k")).toEqual(["a"]);
});

test("set overwrites an existing key by default", async () => {
  const kv = fakeKv();
  await kv.set("k", "first");
  await kv.set("k", "second");
  expect(await kv.get("k")).toBe("second");
});

test("failIfExists writes a new key, but rejects with KeyExistsError and keeps the old value when the key exists", async () => {
  const kv = fakeKv();
  await kv.set("k", "first", { failIfExists: true });
  await expect(kv.set("k", "second", { failIfExists: true })).rejects.toBeInstanceOf(KeyExistsError);
  expect(await kv.get("k")).toBe("first");
});

test("when two failIfExists writes race for the same key, exactly one wins", async () => {
  const kv = fakeKv();
  const outcomes = await Promise.allSettled([
    kv.set("k", "a", { failIfExists: true }),
    kv.set("k", "b", { failIfExists: true }),
  ]);
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
  const loser = outcomes.find((outcome) => outcome.status === "rejected");
  expect(loser?.reason).toBeInstanceOf(KeyExistsError);
});

test("operations interleave: an unprotected read-modify-write loses an update", async () => {
  const kv = fakeKv();
  await kv.set("counter", 0);
  const increment = async (): Promise<void> => {
    const current = await kv.get("counter");
    await kv.set("counter", (typeof current === "number" ? current : 0) + 1);
  };
  await Promise.all([increment(), increment()]);
  expect(await kv.get("counter")).toBe(1);
});
