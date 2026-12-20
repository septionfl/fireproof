import { createHash } from "node:crypto";

// Not under v1:p:, the prefix of the project data, so the read of the projects meets no key here.
const CONNECTOR = "v1:twg:";

// Connection and scan ids have no documented form, and a Forge storage key allows few characters,
// so a key holds the SHA-256 of such an id, never the id. A digest has one length, so the prefix of
// one connection is never the start of the prefix of another.
export function digestOf(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

export function connectionKey(connectionId: string): string {
  return `${CONNECTOR}connection:${digestOf(connectionId)}`;
}

// One key for each DELETED, at places 0, 1, 2 and so on. Each is written once and never deleted
// (connection.ts).
export function tombstoneKey(connectionId: string, place: number): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}:${String(place)}`;
}

// A task id is a UUID that the connector drew, so it goes into a key as it is.
export function taskKey(taskId: string): string {
  return `${CONNECTOR}task:${taskId}`;
}

// One key for each window of time (lease.ts). window counts the windows since 1970.
export function leaseKey(connectionId: string, window: number): string {
  return `${CONNECTOR}lease:${digestOf(connectionId)}:${String(window)}`;
}

export function runSequenceKey(connectionId: string): string {
  return `${CONNECTOR}runsequence:${digestOf(connectionId)}`;
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${CONNECTOR}scan:${digestOf(connectionId)}:${digestOf(scanId)}`;
}
