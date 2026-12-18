import { kvs, WhereConditions } from "@forge/kvs";

import { kvsAsKvLike } from "../adapters/kv";
import type { PrefixKv } from "./ports";

// The query of Forge storage gives 10 results in a page unless it is asked for more, and at most
// 100 (reference of kvs.query, read 18 Dec 2026).
const PAGE = 100;

// Forge storage with the query of the connector. A page holds the values too, which the
// connector does not use; the query has no form without them.
export const kvsWithPrefixQuery: PrefixKv = {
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
};
