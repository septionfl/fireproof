import { KeyExistsError, type KvLike } from "../../src/adapters/kv-types";

export function fakeKv(): KvLike {
  const store = new Map<string, unknown>();
  // Every operation yields one tick first, so concurrent callers really interleave.
  const tick = (): Promise<void> => Promise.resolve();
  return {
    async get(key) {
      await tick();
      // Remote storage never hands back the object that was stored, so neither does the fake.
      return structuredClone(store.get(key));
    },
    async set(key, value, opts) {
      await tick();
      // No await between the check and the write: of two racing failIfExists writers exactly one must lose.
      if (opts?.failIfExists && store.has(key)) {
        throw new KeyExistsError(key);
      }
      store.set(key, structuredClone(value));
    },
    async delete(key) {
      await tick();
      store.delete(key);
    },
  };
}
