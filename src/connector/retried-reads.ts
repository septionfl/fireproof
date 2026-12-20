import { KeyExistsError, type KvLike } from "../adapters/kv-types";

// Waits so many milliseconds (src/connector/index.ts).
export type Pause = (ms: number) => Promise<void>;

// A read of Forge storage can fail for a
// moment, with HTTP 503, or with HTTP 429 when the reads of the installation are over their limit,
// and a read soon after it can pass. A read is tried this many times.
// So is the write of a tombstone.
const TRIES = 3;
const PAUSE_BETWEEN_TRIES_MS = 200;

// Tries once, and again after a pause when the try fails, TRIES times in all. The error of the
// last try is thrown. A key that must be new and is stored is an answer of the storage, not a
// failure of it, and is thrown at once.
async function triedAgainAfterAFailure(pause: Pause, tryOnce: () => Promise<unknown>): Promise<unknown> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await tryOnce();
    } catch (error) {
      if (error instanceof KeyExistsError || tried === TRIES) {
        throw error;
      }
      await pause(PAUSE_BETWEEN_TRIES_MS);
    }
  }
}

// The reads of a storage, each tried again after a failure.
export function retriedReads(kv: Pick<KvLike, "get">, pause: Pause): Pick<KvLike, "get"> {
  return {
    get: (key) => triedAgainAfterAFailure(pause, () => kv.get(key)),
  };
}

// The writes of a storage, each tried again after a failure.
// A write whose key must be new, that was stored though its answer failed, is
// refused at its next try.
export function retriedWrites(kv: Pick<KvLike, "set">, pause: Pause): Pick<KvLike, "set"> {
  return {
    async set(key, value, opts) {
      await triedAgainAfterAFailure(pause, () => kv.set(key, value, opts));
    },
  };
}
