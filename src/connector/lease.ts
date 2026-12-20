import { z } from "zod";

import { KeyExistsError } from "../adapters/kv-types";
import { leaseKey } from "./keys";
import type { ConnectorKv } from "./ports";
import { storedAs } from "./stored";

// One writer for each connection. A run of the task works only while it holds the
// lease of its connection, so no two runs read the findings and send them at the same time.
// So does every change of the connection (src/connector/handlers.ts); the function of
// a change has 25 seconds, less than a lease lasts. A change or a run that finds
// the lease held tries again until a time after its start, 12 seconds for a change and a minute
// for a run.
//
// Forge storage has no write that depends on the value that is stored, only one that fails when
// the key is stored, and it deletes a value that expires up to 48 hours after its time (reference
// of kvs.set). So a lease that a stopped function left behind can be neither taken over safely
// nor waited out by its time to live. The lease has a key for each window of 16 minutes instead:
//
// - A run writes the key of the window of its own time, as a key that must be new, and deletes
//   that key when its work is done. It writes and deletes no other key of a lease, so no run can
//   delete the lease of another.
// - A lease lasts 16 minutes from its write, which is more than the 900 seconds that the function
//   of the task runner has (manifest.yml). A lease whose end has passed has no run behind it.
// - A lease of one window can reach into the next, so a run also reads the keys of the windows
//   before and after its own, after it wrote its key, and gives way when one of them has not
//   ended. Of two runs in two windows each writes before it reads, so at least one of them sees
//   the other. A run of two windows later meets no lease that has not ended.
// - A lease that was left behind ends by itself, at most 16 minutes after its write. Its key is
//   never written again, because the number of a window does not come back, and the storage
//   deletes it later.
//
// This rests on the clocks of two runs at the same time being less than 30 seconds apart.
export const LEASE_MS = 16 * 60 * 1000;

// More than the two windows in which a run reads the key.
const LEASE_KEPT_HOURS = 1;

const LeaseSchema = z.strictObject({ owner: z.string(), until: z.number().int() });

type Lease = { key: string; owner: string };

export type LeaseDeps = {
  kv: ConnectorKv;
  // The time of now in the canonical form, as the app has it.
  now: () => string;
  // The owner of a lease is a UUID of one invocation.
  newLeaseOwner: () => string;
  // Review of e461949, Minor 1: the key of a lease could not be deleted. The lease then ends by
  // itself; what the work gave or threw stays as it is.
  leaseNotReleased: (error: unknown) => void;
};

// Another run of the connection holds the lease.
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

// The key is deleted only while it names this run: a key that the storage deleted after its time
// and that another run wrote again would be the lease of that run.
async function release(kv: ConnectorKv, { key, owner }: Lease): Promise<void> {
  const stored = await kv.get(key);
  if (stored !== undefined && storedAs(LeaseSchema, key, stored).owner === owner) {
    await kv.delete(key);
  }
}

// Does the work as the one writer of the connection, and throws SyncInProgress when another run
// holds the lease.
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
