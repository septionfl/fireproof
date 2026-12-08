import { ForgeKvsAPIError, kvs } from "@forge/kvs";

import { KeyExistsError, type KvLike } from "./kv-types";

// @forge/kvs 2.1.4 has no error of its own for a FAIL_IF_EXISTS conflict. The KVS REST reference
// documents HTTP 409 with code KEY_CONFLICT, so either signal counts until the spike
// records what a tenant really returns.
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
