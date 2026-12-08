import { ForgeKvsAPIError, kvs } from "@forge/kvs";

import { KeyExistsError, type KvLike } from "./kv-types";

// @forge/kvs 2.1.4 has no error of its own for a FAIL_IF_EXISTS conflict. The dev tenant answered
// every lost claim with HTTP 409 and code KEY_CONFLICT, as
// the KVS REST reference documents. The SDK types promise neither value, so either one counts.
function isKeyConflict(error: unknown): boolean {
  return (
    error instanceof ForgeKvsAPIError &&
    (error.code === "KEY_CONFLICT" || error.responseDetails.status === 409)
  );
}

export const kvsAsKvLike: KvLike = {
  get(key) {
    return kvs.get(key);
  },
  async set(key, value, opts) {
    if (!opts?.failIfExists) {
      await kvs.set(key, value);
      return;
    }
    try {
      await kvs.set(key, value, { keyPolicy: "FAIL_IF_EXISTS" });
    } catch (error) {
      if (isKeyConflict(error)) {
        throw new KeyExistsError(key);
      }
      throw error;
    }
  },
  delete(key) {
    return kvs.delete(key);
  },
};
