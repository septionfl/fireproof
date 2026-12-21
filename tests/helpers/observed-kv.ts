import type { KvLike } from "../../src/adapters/kv-types";

export type ObservedKv = {
  kv: KvLike;
  // The key of every call, in call order.
  gets: string[];
  sets: string[];
  // The largest number of watched reads that were under way at the same time.
  mostWatchedGetsAtOnce: () => number;
};

// Passes every call on and notes it. The repository limits how many reads of log slots run at once,
// so the reads of the keys that isWatched picks are counted while they are under way.
export function observedKv(inner: KvLike, isWatched: (key: string) => boolean = () => false): ObservedKv {
  const gets: string[] = [];
  const sets: string[] = [];
  let underWay = 0;
  let mostAtOnce = 0;
  return {
    gets,
    sets,
    mostWatchedGetsAtOnce: () => mostAtOnce,
    kv: {
      async get(key) {
        gets.push(key);
        if (!isWatched(key)) {
          return inner.get(key);
        }
        underWay += 1;
        mostAtOnce = Math.max(mostAtOnce, underWay);
        try {
          return await inner.get(key);
        } finally {
          underWay -= 1;
        }
      },
      set(key, value, opts) {
        sets.push(key);
        return inner.set(key, value, opts);
      },
      delete(key) {
        return inner.delete(key);
      },
    },
  };
}

// A read of a key that isFaulty picks gets what answer gives in the place of the stored value: a
// rejection, as when KVS fails, or a value that the app never wrote. Every other call is passed on.
export function kvWithGetFault(inner: KvLike, isFaulty: (key: string) => boolean, answer: () => Promise<unknown>): KvLike {
  return {
    get(key) {
      return isFaulty(key) ? answer() : inner.get(key);
    },
    set(key, value, opts) {
      return inner.set(key, value, opts);
    },
    delete(key) {
      return inner.delete(key);
    },
  };
}

// Runs beforeSet ahead of every write. The hook stands for what another request, or a crash, does
// between two steps of the repository: it can write to the same store first, or throw.
export function kvWithSetHook(inner: KvLike, beforeSet: (key: string) => Promise<void>): KvLike {
  return {
    get(key) {
      return inner.get(key);
    },
    async set(key, value, opts) {
      await beforeSet(key);
      await inner.set(key, value, opts);
    },
    delete(key) {
      return inner.delete(key);
    },
  };
}
