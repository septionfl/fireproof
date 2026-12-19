import { expect, test } from "vitest";

import { retriedReads } from "../../src/connector/retried-reads";

// A storage whose first reads fail, and the pauses that the reads waited.
function storageThatFails(failures: number): { kv: { get(key: string): Promise<unknown> }; reads: () => number } {
  let reads = 0;
  return {
    reads: () => reads,
    kv: {
      get(key) {
        reads += 1;
        return reads <= failures ? Promise.reject(new Error(`synthetic outage ${String(reads)}`)) : Promise.resolve(`value of ${key}`);
      },
    },
  };
}

// A read is tried at most three times,
// with a short pause between two tries.
test.each([
  { failures: 0, reads: 1, pauses: [] },
  { failures: 1, reads: 2, pauses: [200] },
  { failures: 2, reads: 3, pauses: [200, 200] },
])("a read whose first $failures tries fail gives the value of the storage after $reads reads", async ({ failures, reads, pauses }) => {
  const storage = storageThatFails(failures);
  const waited: number[] = [];

  const value = await retriedReads(storage.kv, (ms) => {
    waited.push(ms);
    return Promise.resolve();
  }).get("key-1");

  expect(value).toBe("value of key-1");
  expect(storage.reads()).toBe(reads);
  expect(waited).toEqual(pauses);
});

test("a read whose three tries fail throws the error of the third, without a pause after it", async () => {
  const storage = storageThatFails(3);
  const waited: number[] = [];

  await expect(
    retriedReads(storage.kv, (ms) => {
      waited.push(ms);
      return Promise.resolve();
    }).get("key-1"),
  ).rejects.toThrow("synthetic outage 3");

  expect(storage.reads()).toBe(3);
  expect(waited).toEqual([200, 200]);
});
