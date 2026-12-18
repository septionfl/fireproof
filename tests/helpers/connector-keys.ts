import { createHash } from "node:crypto";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Teamwork Graph documents no form of the id of a connection or of a scan, so a
// key holds the SHA-256 of an id and never the id.
export function connectionKeyOf(connectionId: string): string {
  return `v1:twg:connection:${sha256(connectionId)}`;
}

export function scanPrefixOf(connectionId: string): string {
  return `v1:twg:scan:${sha256(connectionId)}:`;
}

export function scanKeyOf(connectionId: string, scanId: string): string {
  return `${scanPrefixOf(connectionId)}${sha256(scanId)}`;
}

// The lease of a connection in one window of 16 minutes; window is the number of
// the window since 1970.
export function leaseKeyOf(connectionId: string, window: number): string {
  return `v1:twg:lease:${sha256(connectionId)}:${String(window)}`;
}

// What DELETED leaves of a connection.
export function tombstoneKeyOf(connectionId: string): string {
  return `v1:twg:tombstone:${sha256(connectionId)}`;
}

// The shard that holds the number of a document of a connection.
export function sequenceKeyOf(connectionId: string, documentId: string): string {
  return `v1:twg:sequence:${sha256(connectionId)}:${sha256(documentId).slice(0, 1)}`;
}
