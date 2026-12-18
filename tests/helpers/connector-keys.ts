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
