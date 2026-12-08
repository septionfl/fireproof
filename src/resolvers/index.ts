import Resolver from "@forge/resolver";

import { kvsAsKvLike } from "../adapters/kv";
import { pingHandler } from "./handlers";

const resolver = new Resolver();

resolver.define("ping", (req) =>
  pingHandler({ kv: kvsAsKvLike, now: () => new Date().toISOString() }, req),
);

export const handler = resolver.getDefinitions();
