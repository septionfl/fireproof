import type { PrefixKv } from "../../src/connector/ports";
import { fakeKv } from "./fake-kv";

export type FakePrefixKv = PrefixKv & {
  // What is stored now, by key in key order, as a copy.
  entries(): Map<string, unknown>;
};

// The storage with the query of the connector. The query yields one tick like every other
// operation, so two syncs at the same time interleave around it too.
export function fakePrefixKv(): FakePrefixKv {
  const store = new Map<string, unknown>();
  const sortedKeys = (): string[] => [...store.keys()].sort();
  return {
    ...fakeKv(store),
    async keysWithPrefix(prefix) {
      await Promise.resolve();
      return sortedKeys().filter((key) => key.startsWith(prefix));
    },
    entries() {
      return new Map(sortedKeys().map((key) => [key, structuredClone(store.get(key))]));
    },
  };
}
