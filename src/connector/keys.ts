import { createHash } from "node:crypto";

// What the connector stores. No key begins with v1:p:, the prefix of the data of the
// projects, so the read of the projects does not meet a key of the connector.
const CONNECTOR = "v1:twg:";

// Teamwork Graph documents no form of the id of a connection or of a scan, and a
// key of Forge storage takes few characters. So a key holds the SHA-256 of such an id and never
// the id. A digest has one length, so the prefix of one connection is not the start of the prefix
// of another.
export function digestOf(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

// The connection: its id as it came, the id of its root task and its generation.
export function connectionKey(connectionId: string): string {
  return `${CONNECTOR}connection:${digestOf(connectionId)}`;
}

// What DELETED of development 4.0.0 to 5.2.0 left of a connection, true.
// No version writes it any more, and it is read only beside a record of those versions.
export function tombstoneKeyOfVersion4(connectionId: string): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}`;
}

// The tombstone of one DELETED, at its place among the tombstones of the connection:
// 0, 1, 2 and so on. Each is written as a key that must be new, and is never written again or
// deleted (src/connector/connection.ts).
export function tombstoneKey(connectionId: string, place: number): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}:${String(place)}`;
}

// The TaskInfo of a root task, which the task runner reads. A task id is a UUID
// (src/connector/handlers.ts).
export function taskKey(taskId: string): string {
  return `${CONNECTOR}task:${taskId}`;
}

// The lease of a connection, one key for each window of time
// (src/connector/lease.ts). window is the number of the window since 1970.
export function leaseKey(connectionId: string, window: number): string {
  return `${CONNECTOR}lease:${digestOf(connectionId)}:${String(window)}`;
}

// The number of the last run of a connection (src/connector/sequence.ts).
export function runSequenceKey(connectionId: string): string {
  return `${CONNECTOR}runsequence:${digestOf(connectionId)}`;
}

// Development 5.0.0 (7a9eef4) stored the numbers of the documents of a connection
// in these 16 shards, and was deployed. Runs read them until one stores a record
// of its number with the mark that it read them (src/connector/sequence.ts). DELETED deletes them,
// so that a disconnect leaves nothing of that version on a site that ran it.
const SHARDS_OF_VERSION_5 = Array.from({ length: 16 }, (_, index) => index.toString(16));

export function sequenceShardKeysOfVersion5(connectionId: string): string[] {
  return SHARDS_OF_VERSION_5.map((shard) => `${CONNECTOR}sequence:${digestOf(connectionId)}:${shard}`);
}

// The marker of a scan that is done (src/connector/handlers.ts).
export function scanKey(connectionId: string, scanId: string): string {
  return `${CONNECTOR}scan:${digestOf(connectionId)}:${digestOf(scanId)}`;
}

// A function has a limited time, so the keys of a connection are read and deleted this many at a
// time, and not one after another.
const KEYS_AT_A_TIME = 10;

// Every key of a group is done, or
// has failed, before the next group begins and before a failure is thrown. A delete that is still
// under way when its function ends can go on after it (Forge, Node.js runtime), after the lease is
// given back, and delete what a later change stored under that key.
export async function forEachKey(keys: readonly string[], act: (key: string) => Promise<void>): Promise<void> {
  for (let start = 0; start < keys.length; start += KEYS_AT_A_TIME) {
    const outcomes = await Promise.allSettled(keys.slice(start, start + KEYS_AT_A_TIME).map(act));
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed !== undefined) {
      throw failed.reason;
    }
  }
}
