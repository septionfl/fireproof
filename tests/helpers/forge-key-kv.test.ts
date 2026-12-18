import { expect, test } from "vitest";

import { fakePrefixKv } from "./fake-prefix-kv";
import { KeyRefusedByForge, kvWithForgeKeyRules } from "./forge-key-kv";

test("a key of the characters that Forge storage takes is written, read and deleted", async () => {
  const inner = fakePrefixKv();
  const kv = kvWithForgeKeyRules(inner);
  const key = "v1:p:10000:finding:f_0123456789abcdef.A-Z_#1 x";

  await kv.set(key, "synthetic");
  expect(await kv.get(key)).toBe("synthetic");
  await kv.delete(key);

  expect([...inner.entries().keys()]).toEqual([]);
});

test.each([
  { what: "an @", key: "v1:p:10000:finding:f_synthetic@example.org" },
  { what: "a slash", key: "v1:p:10000/finding" },
  { what: "501 characters", key: "k".repeat(501) },
  { what: "whitespace only", key: "   " },
  { what: "no character", key: "" },
])("a key with $what is refused before the storage is asked", async ({ key }) => {
  const inner = fakePrefixKv();
  await inner.set(key, "synthetic");
  const kv = kvWithForgeKeyRules(inner);

  await expect(kv.get(key)).rejects.toBeInstanceOf(KeyRefusedByForge);
  await expect(kv.set(key, "another")).rejects.toBeInstanceOf(KeyRefusedByForge);
  await expect(kv.delete(key)).rejects.toBeInstanceOf(KeyRefusedByForge);

  expect(inner.entries().get(key)).toBe("synthetic");
});

test("a key of 500 characters is taken", async () => {
  const kv = kvWithForgeKeyRules(fakePrefixKv());

  await kv.set("k".repeat(500), "synthetic");

  expect(await kv.get("k".repeat(500))).toBe("synthetic");
});
