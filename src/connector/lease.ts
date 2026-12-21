import { z } from "zod";

import { KeyExistsError } from "../adapters/kv-types";
import { leaseKey } from "./keys";
import type { ConnectorKv } from "./ports";
import { storedAs } from "./stored";

// One writer for each connection: a run works only while it holds the lease, and every change of
// the connection takes it too. The function of a change has 25 seconds and that of a run 900
// (manifest.yml), both less than a lease lasts.
//
// Forge storage has no write that depends on the stored value, only one that fails when the key
// exists, and it deletes an expired value up to 48 hours late (kvs.set reference). So a lease that
// a stopped function left can neither be taken over safely nor waited out by its time to live.
// Instead there is one key for each window of 16 minutes:
// - A run writes the key of its own window as a new key, and deletes only that key, so it never
//   deletes the lease of another run.
// - A lease lasts 16 minutes from its write, longer than any function runs, so a lease that has
//   ended has no run behind it.
// - A lease can reach into the next window, so after its write a run also reads the windows
//   before and after its own, and gives way to a lease that has not ended. Both runs write before
//   they read, so at least one of them sees the other.
// - The number of a window never comes back, so a lease left behind is never written again.
// This rests on two functions that run at the same time having clocks less than 30 seconds apart.
export const LEASE_MS = 16 * 60 * 1000;

// Longer than the two windows in which a run reads the key.
const LEASE_KEPT_HOURS = 1;

const LeaseSchema = z.strictObject({ owner: z.string(), until: z.number().int() });

type Lease = { key: string; owner: string };

export type LeaseDeps = {
  kv: ConnectorKv;
  // Now, in the canonical form of a stored time.
  now: () => string;
  // A UUID for each invocation.
  newLeaseOwner: () => string;
  // The key could not be deleted. The lease ends by itself; the result of the work stands.
  leaseNotReleased: (error: unknown) => void;
};

export class SyncInProgress extends Error {
  constructor() {
    super("another run of the connection holds its lease");
    this.name = "SyncInProgress";
  }
}

async function isHeld(kv: ConnectorKv, key: string, at: number): Promise<boolean> {
  const stored = await kv.get(key);
  return stored !== undefined && storedAs(LeaseSchema, key, stored).until > at;
}

// Deleted only while the key names this run: a key that storage deleted after its time and that
// another run wrote again is the lease of that run.
async function release(kv: ConnectorKv, { key, owner }: Lease): Promise<void> {
  const stored = await kv.get(key);
  if (stored !== undefined && storedAs(LeaseSchema, key, stored).owner === owner) {
    await kv.delete(key);
  }
}

// Throws SyncInProgress when another run holds the lease.
export async function withLease<Done>({ kv, now, newLeaseOwner, leaseNotReleased }: LeaseDeps, connectionId: string, work: () => Promise<Done>): Promise<Done> {
  const at = Date.parse(now());
  const window = Math.floor(at / LEASE_MS);
  const lease = { key: leaseKey(connectionId, window), owner: newLeaseOwner() };
  try {
    await kv.setExpiring(lease.key, { owner: lease.owner, until: at + LEASE_MS }, { hours: LEASE_KEPT_HOURS, failIfExists: true });
  } catch (error) {
    if (!(error instanceof KeyExistsError)) {
      throw error;
    }
    throw new SyncInProgress();
  }
  try {
    for (const neighbour of [window - 1, window + 1]) {
      if (await isHeld(kv, leaseKey(connectionId, neighbour), at)) {
        throw new SyncInProgress();
      }
    }
    return await work();
  } finally {
    try {
      await release(kv, lease);
    } catch (error) {
      leaseNotReleased(error);
    }
  }
}
