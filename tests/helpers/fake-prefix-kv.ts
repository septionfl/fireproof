import { KeyExistsError } from "../../src/adapters/kv-types";
import type { ConnectorKv } from "../../src/connector/ports";
import { fakeKv } from "./fake-kv";

export type FakePrefixKv = ConnectorKv & {
  // What is stored now, by key in key order, as a copy.
  entries(): Map<string, unknown>;
  // The hours of a key whose value was written to expire, and undefined for any other key.
  hoursOf(key: string): number | undefined;
};

// The storage of the connector. The query yields one tick like every other operation, so two
// runs at the same time interleave around it too.
//
// A value that expires stays. The reference of kvs.set gives Forge storage up to 48 hours after the
// time of a value to delete it, and until then the value is read and its key counts as stored; the
// fake is the storage that has not deleted it yet.
export function fakePrefixKv(): FakePrefixKv {
  const store = new Map<string, unknown>();
  const hours = new Map<string, number>();
  const sortedKeys = (): string[] => [...store.keys()].sort();
  const inner = fakeKv(store);
  return {
    get: (key) => inner.get(key),
    async set(key, value, opts) {
      await inner.set(key, value, opts);
      hours.delete(key);
    },
    async delete(key) {
      await inner.delete(key);
      hours.delete(key);
    },
    async setExpiring(key, value, opts) {
      await Promise.resolve();
      // No await between the check and the write, as in fakeKv: of two racing writers of a value
      // that must be new exactly one loses.
      if (opts.failIfExists && store.has(key)) {
        throw new KeyExistsError(key);
      }
      store.set(key, structuredClone(value));
      hours.set(key, opts.hours);
    },
    async keysWithPrefix(prefix) {
      await Promise.resolve();
      return sortedKeys().filter((key) => key.startsWith(prefix));
    },
    entries() {
      return new Map(sortedKeys().map((key) => [key, structuredClone(store.get(key))]));
    },
    hoursOf: (key) => hours.get(key),
  };
}
