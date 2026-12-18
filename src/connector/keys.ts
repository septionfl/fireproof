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

// One key for each scan that a task runner took. Teamwork Graph documents no form of a scan id,
// and a key of Forge storage takes few characters, so the key ends in the SHA-256 of the id.
export function scanPrefix(connectionId: string): string {
  return `${CONNECTOR}scan:${connectionId}:`;
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${scanPrefix(connectionId)}${createHash("sha256").update(scanId).digest("hex")}`;
}

// A function has a limited time, so the keys of the scans of a connection are read and deleted
// this many at a time, and not one after another.
const KEYS_AT_A_TIME = 10;

export async function forEachKey(keys: readonly string[], act: (key: string) => Promise<void>): Promise<void> {
  for (let start = 0; start < keys.length; start += KEYS_AT_A_TIME) {
    await Promise.all(keys.slice(start, start + KEYS_AT_A_TIME).map(act));
  }
}
