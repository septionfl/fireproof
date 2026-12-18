import type { graph } from "@forge/teamwork-graph";

import type { KvLike } from "../adapters/kv-types";

// The four calls of Teamwork Graph that the connector makes, with the signatures of the
// installed SDK. The compiler holds every call, and the fake of the tests, to them.
export type GraphPort = Pick<typeof graph, "setObjects" | "deleteObjectsByExternalId" | "scheduleOrUpdateTask" | "updateTaskStatus">;

// The connector has no list of the projects and none of what it has sent, so it asks the
// storage which keys begin with a prefix. The app itself never does.
export type PrefixKv = KvLike & { keysWithPrefix(prefix: string): Promise<string[]> };
