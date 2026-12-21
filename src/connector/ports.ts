import type { graph } from "@forge/teamwork-graph";

import type { KvLike } from "../adapters/kv-types";

// The three Teamwork Graph calls that the connector makes, typed by the installed SDK, so the calls
// and the test fake must match it. None of them deletes a document.
export type GraphPort = Pick<typeof graph, "setObjects" | "scheduleOrUpdateTask" | "updateTaskStatus">;

// No project list exists, so the connector asks for keys by prefix. The app never does.
export type PrefixKv = KvLike & { keysWithPrefix(prefix: string): Promise<string[]> };

// Forge storage deletes an expiring value some time after it expires, up to 48 hours later, and
// reads it until then (kvs.set reference). So expiry only clears what is no longer useful, and
// nothing depends on when it happens.
export type ConnectorKv = PrefixKv & {
  setExpiring(key: string, value: unknown, opts: { hours: number; failIfExists?: boolean }): Promise<void>;
};
