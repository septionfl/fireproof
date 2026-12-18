import type { graph } from "@forge/teamwork-graph";

import type { KvLike } from "../adapters/kv-types";

// The three calls of Teamwork Graph that the connector makes, with the signatures of the
// installed SDK. The compiler holds every call, and the fake of the tests, to them. None of them
// deletes a document.
export type GraphPort = Pick<typeof graph, "setObjects" | "scheduleOrUpdateTask" | "updateTaskStatus">;

// The connector has no list of the projects, so it asks the storage which keys begin with
// a prefix. The app itself never does.
export type PrefixKv = KvLike & { keysWithPrefix(prefix: string): Promise<string[]> };

// The storage of the state of the connector. A value that expires is one that
// Forge storage deletes by itself. The reference of kvs.set says when: some time after its
// hours, up to 48 hours later, and until then the value is read and its key counts as stored. So
// the hours only clear what is of no use any more, and nothing rests on the moment of the delete.
export type ConnectorKv = PrefixKv & {
  setExpiring(key: string, value: unknown, opts: { hours: number; failIfExists?: boolean }): Promise<void>;
};
