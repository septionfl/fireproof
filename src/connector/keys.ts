import { createHash } from "node:crypto";

// What the connector stores. No key begins with v1:p:, the prefix of the data of the
// projects, so the read of the projects does not meet a key of the connector. A connection id
// holds no colon (src/connector/handlers.ts), so the prefix of one connection is not the start of
// the prefix of another.
const CONNECTOR = "v1:twg:";

// The connection: its id and the id of its root task.
export function connectionKey(connectionId: string): string {
  return `${CONNECTOR}connection:${connectionId}`;
}

// The TaskInfo of a root task, which the task runner reads.
export function taskKey(taskId: string): string {
  return `${CONNECTOR}task:${taskId}`;
}

// One key for each document that was sent to a connection (addition on concurrency): two syncs at
// the same time write and delete keys of their own, and none overwrites a list of the other.
export function sentPrefix(connectionId: string): string {
  return `${CONNECTOR}sent:${connectionId}:`;
}

export function sentKey(connectionId: string, documentId: string): string {
  return `${sentPrefix(connectionId)}${documentId}`;
}

// One key for each scan that a task runner took. Teamwork Graph documents no form of a scan id,
// and a key of Forge storage takes few characters, so the key ends in the SHA-256 of the id.
export function scanPrefix(connectionId: string): string {
  return `${CONNECTOR}scan:${connectionId}:`;
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${scanPrefix(connectionId)}${createHash("sha256").update(scanId).digest("hex")}`;
}

// The sync at Connect has the time of an ordinary function. Keys are written and deleted this many
// at a time, so that a first sync of a few hundred findings does not spend it on one write after
// another.
const KEYS_AT_A_TIME = 10;

export async function forEachKey(keys: readonly string[], act: (key: string) => Promise<void>): Promise<void> {
  for (let start = 0; start < keys.length; start += KEYS_AT_A_TIME) {
    await Promise.all(keys.slice(start, start + KEYS_AT_A_TIME).map(act));
  }
}
