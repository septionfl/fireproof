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

// The tombstone of one DELETED, at its place among the tombstones of the
// connection. The first DELETED of a connection writes place 0.
export function tombstoneKeyOf(connectionId: string, place = 0): string {
  return `v1:twg:tombstone:${sha256(connectionId)}:${String(place)}`;
}

// What DELETED of development 4.0.0 to 5.2.0 left of a connection, true.
export function tombstoneKeyOfVersion4Of(connectionId: string): string {
  return `v1:twg:tombstone:${sha256(connectionId)}`;
}

// The record of the number of the last run of a connection.
export function runSequenceKeyOf(connectionId: string): string {
  return `v1:twg:runsequence:${sha256(connectionId)}`;
}

// Development 5.0.0 (7a9eef4) stored the numbers of the documents of a connection
// in 16 shards; the shard of a document is the first hex digit of the SHA-256 of its id.
export function shardKeysOfVersion5Of(connectionId: string): string[] {
  return Array.from({ length: 16 }, (_, index) => `v1:twg:sequence:${sha256(connectionId)}:${index.toString(16)}`);
}

export function shardKeyOfVersion5Of(connectionId: string, documentId: string): string {
  return `v1:twg:sequence:${sha256(connectionId)}:${sha256(documentId).slice(0, 1)}`;
}
