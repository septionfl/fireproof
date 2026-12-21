import type { KvLike } from "../../src/adapters/kv-types";

import { fakeKv } from "./fake-kv";

// A store that keeps the JSON text of a value, as KVS is taken to do: what comes back is what
// JSON.parse gives for what JSON.stringify wrote. A property that is undefined is gone, -0 is 0,
// and NaN and Infinity are null. fakeKv copies with structuredClone, which keeps all of those.
export function jsonKv(): KvLike {
  const store = fakeKv();
  return {
    get: (key) => store.get(key),
    set: (key, value, opts) => store.set(key, JSON.parse(JSON.stringify(value)), opts),
    delete: (key) => store.delete(key),
  };
}
