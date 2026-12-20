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

// Written only by development 4.0.0 to 5.2.0, and read only beside a record of those versions.
export function tombstoneKeyOfVersion4(connectionId: string): string {
  return `${CONNECTOR}tombstone:${digestOf(connectionId)}`;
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

// Development 5.0.0 kept the numbers of the documents in these 16 shards, read until a record with
// shardsChecked is stored (sequence.ts). DELETED removes them, so nothing of 5.0.0 is left.
const SHARDS_OF_VERSION_5 = Array.from({ length: 16 }, (_, index) => index.toString(16));

export function sequenceShardKeysOfVersion5(connectionId: string): string[] {
  return SHARDS_OF_VERSION_5.map((shard) => `${CONNECTOR}sequence:${digestOf(connectionId)}:${shard}`);
}

export function scanKey(connectionId: string, scanId: string): string {
  return `${CONNECTOR}scan:${digestOf(connectionId)}:${digestOf(scanId)}`;
}

// A function has limited time, so keys are read and deleted in groups of this size.
const KEYS_AT_A_TIME = 10;

// Every key of a group settles before the next group begins or a failure is thrown. A delete that
// is still under way when the function ends can go on after it (Forge Node.js runtime), after the
// lease is released, and remove what a later change stored under that key.
export async function forEachKey(keys: readonly string[], act: (key: string) => Promise<void>): Promise<void> {
  for (let start = 0; start < keys.length; start += KEYS_AT_A_TIME) {
    const outcomes = await Promise.allSettled(keys.slice(start, start + KEYS_AT_A_TIME).map(act));
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed !== undefined) {
      throw failed.reason;
    }
  }
}
