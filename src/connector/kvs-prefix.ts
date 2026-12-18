import { ForgeKvsAPIError, kvs, WhereConditions } from "@forge/kvs";

import { kvsAsKvLike } from "../adapters/kv";
import { KeyExistsError } from "../adapters/kv-types";
import type { ConnectorKv } from "./ports";

// The query of Forge storage gives 10 results in a page unless it is asked for more, and at most
// 100 (reference of kvs.query, read 18 Dec 2026).
const PAGE = 100;

// As src/adapters/kv.ts has it: @forge/kvs 2.1.4 has no error of its own for a FAIL_IF_EXISTS
// conflict, and the tenant answered one with HTTP 409 and the code KEY_CONFLICT.
function isKeyConflict(error: unknown): boolean {
  return error instanceof ForgeKvsAPIError && (error.code === "KEY_CONFLICT" || error.responseDetails.status === 409);
}

// Forge storage with what the connector asks of it beside the storage of the app: the
// query by prefix, and a write with a time to live. A page of the query holds
// the values too, which the connector does not use; the query has no form without them.
export const kvsWithPrefixQuery: ConnectorKv = {
  ...kvsAsKvLike,
  async keysWithPrefix(prefix) {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const firstPage = kvs.query().where("key", WhereConditions.beginsWith(prefix)).limit(PAGE);
      const { results, nextCursor } = await (cursor === undefined ? firstPage : firstPage.cursor(cursor)).getMany();
      keys.push(...results.map((result) => result.key));
      cursor = nextCursor;
    } while (cursor !== undefined);
    return keys;
  },
  async setExpiring(key, value, { hours, failIfExists }) {
    const ttl = { value: hours, unit: "HOURS" } as const;
    if (!failIfExists) {
      await kvs.set(key, value, { ttl });
      return;
    }
    try {
      await kvs.set(key, value, { ttl, keyPolicy: "FAIL_IF_EXISTS" });
    } catch (error) {
      if (isKeyConflict(error)) {
        throw new KeyExistsError(key);
      }
      throw error;
    }
  },
};
