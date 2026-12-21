import { createHash } from "node:crypto";

// Not under v1:p:, the project data's prefix, so the project read meets no key here.
const CONNECTOR = "v1:twg:";

// Connection and scan ids have no documented form, and a Forge storage key allows few characters.
// So a key holds the SHA-256 of such an id, never the id. A digest has one length, so one
// connection's prefix never begins another's.
export function digestOf(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

export function connectionKey(connectionId: string): string {
  return `${CONNECTOR}connection:${digestOf(connectionId)}`;
}

// One key per DELETED, at places 0, 1, 2 and so on. Each is written once and never deleted
// (connection.ts).
export function tombstoneKey(connectionId: string, place: number): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}:${String(place)}`;
}

// A task id is a UUID that the connector drew, so it goes into a key as it is.
export function taskKey(taskId: string): string {
  return `${CONNECTOR}task:${taskId}`;
}

// One key per time window (lease.ts). window counts the windows since 1970.
export function leaseKey(connectionId: string, window: number): string {
  return `${CONNECTOR}lease:${digestOf(connectionId)}:${String(window)}`;
}

export function runSequenceKey(connectionId: string): string {
  return `${CONNECTOR}runsequence:${digestOf(connectionId)}`;
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${CONNECTOR}scan:${digestOf(connectionId)}:${digestOf(scanId)}`;
}
