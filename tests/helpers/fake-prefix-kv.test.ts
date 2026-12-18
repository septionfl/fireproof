import { expect, test } from "vitest";

import { fakePrefixKv } from "./fake-prefix-kv";

test("a value that expires is stored, and the fake notes its hours", async () => {
  const kv = fakePrefixKv();

  await kv.setExpiring("v1:twg:scan:c1:s1", "synthetic", { hours: 24 });

  expect(await kv.get("v1:twg:scan:c1:s1")).toBe("synthetic");
  expect(kv.hoursOf("v1:twg:scan:c1:s1")).toBe(24);
});

test("of two writes of a value that must be new, the second is refused and changes nothing", async () => {
  const kv = fakePrefixKv();
  await kv.setExpiring("v1:twg:lease:c1:1", { owner: "synthetic-1" }, { hours: 1, failIfExists: true });

  await expect(kv.setExpiring("v1:twg:lease:c1:1", { owner: "synthetic-2" }, { hours: 1, failIfExists: true })).rejects.toMatchObject({ name: "KeyExistsError" });

  expect(await kv.get("v1:twg:lease:c1:1")).toEqual({ owner: "synthetic-1" });
});

// The reference of kvs.set: expired data is deleted up to 48 hours after its time, and is read
// until then. The fake is the storage that has not deleted it yet.
test("a write without a time to live has no hours, and a delete forgets them", async () => {
  const kv = fakePrefixKv();
  await kv.set("v1:twg:task:t1", true);
  await kv.setExpiring("v1:twg:scan:c1:s1", "synthetic", { hours: 24 });

  await kv.delete("v1:twg:scan:c1:s1");

  expect(kv.hoursOf("v1:twg:task:t1")).toBeUndefined();
  expect(kv.hoursOf("v1:twg:scan:c1:s1")).toBeUndefined();
});
