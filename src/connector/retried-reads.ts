import type { KvLike } from "../adapters/kv-types";

// Waits so many milliseconds (src/connector/index.ts).
export type Pause = (ms: number) => Promise<void>;

// A read of Forge storage can fail for a
// moment, with HTTP 503, or with HTTP 429 when the reads of the installation are over their limit,
// and a read soon after it can pass. A read is tried this many times.
const TRIES = 3;
const PAUSE_BETWEEN_TRIES_MS = 200;

// The reads of a storage, each tried again after a failure. The error of the last try is thrown.
export function retriedReads(kv: Pick<KvLike, "get">, pause: Pause): Pick<KvLike, "get"> {
  return {
    async get(key) {
      for (let tried = 1; ; tried += 1) {
        try {
          return await kv.get(key);
        } catch (error) {
          if (tried === TRIES) {
            throw error;
          }
          await pause(PAUSE_BETWEEN_TRIES_MS);
        }
      }
    },
  };
}
