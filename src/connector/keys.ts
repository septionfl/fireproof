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

// What DELETED leaves of a connection, until a CREATED of the same id.
export function tombstoneKey(connectionId: string): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}`;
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

// One key for each scan that a task runner took.
export function scanPrefix(connectionId: string): string {
  return `${CONNECTOR}scan:${digestOf(connectionId)}:`;
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${scanPrefix(connectionId)}${digestOf(scanId)}`;
}

// A function has a limited time, so the keys of the scans of a connection are read and deleted
// this many at a time, and not one after another.
const KEYS_AT_A_TIME = 10;

export async function forEachKey(keys: readonly string[], act: (key: string) => Promise<void>): Promise<void> {
  for (let start = 0; start < keys.length; start += KEYS_AT_A_TIME) {
    await Promise.all(keys.slice(start, start + KEYS_AT_A_TIME).map(act));
  }
}
