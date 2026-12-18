import { expect, test } from "vitest";

import { LEASE_MS, SyncInProgress, withLease, type LeaseDeps } from "../../src/connector/lease";
import { leaseKeyOf } from "../helpers/connector-keys";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";

// 2026-12-18T00:00:00.000Z is the start of a window of 16 minutes: 1797552000000 = 1872450 * 960000.
const START_OF_A_WINDOW = "2026-12-18T00:00:00.000Z";
const WINDOW = 1872450;

function after(ms: number): string {
  return new Date(Date.parse(START_OF_A_WINDOW) + ms).toISOString();
}

const MINUTE = 60 * 1000;

type Leases = { deps: LeaseDeps; kv: FakePrefixKv; notReleased: unknown[]; at: (time: string) => void };

// The owners of new leases are owner-1, owner-2 and so on, in the order in which they are drawn.
function leases(kv = fakePrefixKv()): Leases {
  const notReleased: unknown[] = [];
  let drawn = 0;
  let time = START_OF_A_WINDOW;
  return {
    kv,
    notReleased,
    deps: {
      kv,
      now: () => time,
      newLeaseOwner: () => {
        drawn += 1;
        return `owner-${String(drawn)}`;
      },
      leaseNotReleased: (error) => notReleased.push(error),
    },
    at: (next) => {
      time = next;
    },
  };
}

function leaseKeysOf(kv: FakePrefixKv): string[] {
  return [...kv.entries().keys()].filter((key) => key.startsWith("v1:twg:lease:"));
}

test("the windows of the test are the ones that the lease counts", () => {
  expect(LEASE_MS).toBe(16 * MINUTE);
  expect(Math.floor(Date.parse(START_OF_A_WINDOW) / LEASE_MS)).toBe(WINDOW);
  expect(Date.parse(START_OF_A_WINDOW) % LEASE_MS).toBe(0);
});

// One key for the lease, written to be new, with its owner and its end.
// The function of the task runner has 900 seconds (manifest.yml), and a lease lasts 16 minutes.
test("work runs under a lease of the window of its time, which holds its owner and its end, and the lease is gone after it", async () => {
  const { deps, kv, notReleased, at } = leases();
  at(after(5 * MINUTE));
  const seen: unknown[] = [];

  const done = await withLease(deps, "connection-1", async () => {
    seen.push(kv.entries().get(leaseKeyOf("connection-1", WINDOW)), kv.hoursOf(leaseKeyOf("connection-1", WINDOW)));
    await Promise.resolve();
    return "done";
  });

  expect(done).toBe("done");
  expect(seen).toEqual([{ owner: "owner-1", until: Date.parse(after(21 * MINUTE)) }, 1]);
  expect(leaseKeysOf(kv)).toEqual([]);
  expect(notReleased).toEqual([]);
});

test("while the work of one run is under way, another run of the connection is refused and does no work", async () => {
  const { deps, kv } = leases();
  let others = 0;

  await withLease(deps, "connection-1", async () => {
    await expect(
      withLease(deps, "connection-1", () => {
        others += 1;
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(SyncInProgress);
    // The run that was refused left the lease of the one that works.
    expect(kv.entries().get(leaseKeyOf("connection-1", WINDOW))).toMatchObject({ owner: "owner-1" });
  });

  expect(others).toBe(0);
});

test("the lease of one connection does not refuse a run of another", async () => {
  const { deps } = leases();

  const done = await withLease(deps, "connection-1", () => withLease(deps, "connection-10", () => Promise.resolve("both")));

  expect(done).toBe("both");
});

test("after the work of one run, the next run of the connection in the same window works", async () => {
  const { deps } = leases();
  await withLease(deps, "connection-1", () => Promise.resolve());

  expect(await withLease(deps, "connection-1", () => Promise.resolve("again"))).toBe("again");
});

// A window is 16 minutes and the task runs every 5, so a run often starts in the window after
// the one in which the run before it took its lease.
test.each([
  ["the window before", 15 * MINUTE, 16 * MINUTE + 1],
  ["the window after", 16 * MINUTE + 1, 15 * MINUTE],
])("a run is refused while a run with a lease of %s works, and leaves no lease of its own", async (_which, heldFrom, triedAt) => {
  const { deps, kv, at } = leases();
  at(after(heldFrom));
  let others = 0;

  await withLease(deps, "connection-1", async () => {
    const leasesOfTheHolder = leaseKeysOf(kv);
    at(after(triedAt));
    await expect(
      withLease(deps, "connection-1", () => {
        others += 1;
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(SyncInProgress);
    expect(leaseKeysOf(kv)).toEqual(leasesOfTheHolder);
  });

  expect(others).toBe(0);
  expect(leaseKeysOf(kv)).toEqual([]);
});

// Two runs that start within a moment of each other, one on each side of the end of a window:
// each writes its own key first and reads the key of the other window after that, so at least
// one of them sees the other.
test("of two runs at the same time on the two sides of the end of a window, at most one works", async () => {
  const { deps, kv, at } = leases();
  let working = 0;
  let mostAtOnce = 0;
  const work = async (): Promise<void> => {
    working += 1;
    mostAtOnce = Math.max(mostAtOnce, working);
    await Promise.resolve();
    await Promise.resolve();
    working -= 1;
  };

  at(after(16 * MINUTE - 1));
  const before = withLease(deps, "connection-1", work).catch((error: unknown) => error);
  at(after(16 * MINUTE));
  const afterIt = withLease(deps, "connection-1", work).catch((error: unknown) => error);
  const outcomes = await Promise.all([before, afterIt]);

  expect(mostAtOnce).toBeLessThanOrEqual(1);
  expect(outcomes.filter((outcome) => outcome !== undefined).every((outcome) => outcome instanceof SyncInProgress)).toBe(true);
  expect(leaseKeysOf(kv)).toEqual([]);
});

// A lease that was left behind, as by a function that was stopped, ends by
// itself. Nobody takes it over, and nobody deletes it but the storage.
test("a lease that was left behind refuses a run until its end, and no run deletes it", async () => {
  const { deps, kv, at } = leases();
  const leftBehind = leaseKeyOf("connection-1", WINDOW);
  at(after(10 * MINUTE));
  await kv.setExpiring(leftBehind, { owner: "owner-of-a-stopped-run", until: Date.parse(after(26 * MINUTE)) }, { hours: 1, failIfExists: true });

  // The same window: its key is stored.
  at(after(15 * MINUTE));
  await expect(withLease(deps, "connection-1", () => Promise.resolve())).rejects.toBeInstanceOf(SyncInProgress);
  // The next window, before the end of the lease.
  at(after(26 * MINUTE - 1));
  await expect(withLease(deps, "connection-1", () => Promise.resolve())).rejects.toBeInstanceOf(SyncInProgress);
  expect(leaseKeysOf(kv)).toEqual([leftBehind]);

  // At its end the lease holds nobody back.
  at(after(26 * MINUTE));
  expect(await withLease(deps, "connection-1", () => Promise.resolve("works"))).toBe("works");
  expect(kv.entries().get(leftBehind)).toEqual({ owner: "owner-of-a-stopped-run", until: Date.parse(after(26 * MINUTE)) });
  expect(leaseKeysOf(kv)).toEqual([leftBehind]);
});

test("the lease is released when the work fails, and the error of the work is the one that is thrown", async () => {
  const { deps, kv, notReleased } = leases();
  const failure = new Error("synthetic failure of the work");

  await expect(withLease(deps, "connection-1", () => Promise.reject(failure))).rejects.toBe(failure);

  expect(leaseKeysOf(kv)).toEqual([]);
  expect(notReleased).toEqual([]);
});

// Review of e461949, Minor 1: a failed release is reported apart and takes the place of neither
// the result nor the error of the work.
test("a release that fails is reported apart, and the result of the work stays", async () => {
  const kv = fakePrefixKv();
  const outage = new Error("synthetic outage of the storage");
  const { deps, notReleased } = leases({ ...kv, delete: () => Promise.reject(outage) });

  expect(await withLease(deps, "connection-1", () => Promise.resolve("done"))).toBe("done");

  expect(notReleased).toEqual([outage]);
});

test("a release that fails after work that failed is reported apart, and the error of the work is the one that is thrown", async () => {
  const kv = fakePrefixKv();
  const outage = new Error("synthetic outage of the storage");
  const failure = new Error("synthetic failure of the work");
  const { deps, notReleased } = leases({ ...kv, delete: () => Promise.reject(outage) });

  await expect(withLease(deps, "connection-1", () => Promise.reject(failure))).rejects.toBe(failure);

  expect(notReleased).toEqual([outage]);
});

// A run deletes the key of its window only while that key still names it.
test("a run does not delete a lease that names another owner", async () => {
  const { deps, kv, notReleased } = leases();
  const ofAnother = { owner: "another-owner", until: Date.parse(after(20 * MINUTE)) };

  await withLease(deps, "connection-1", () => kv.setExpiring(leaseKeyOf("connection-1", WINDOW), ofAnother, { hours: 1 }));

  expect(kv.entries().get(leaseKeyOf("connection-1", WINDOW))).toEqual(ofAnother);
  expect(notReleased).toEqual([]);
});

test("every run draws an owner of its own", async () => {
  const { deps, kv } = leases();
  const owners: unknown[] = [];
  const noteTheOwner = (): Promise<void> => {
    owners.push(kv.entries().get(leaseKeyOf("connection-1", WINDOW)));
    return Promise.resolve();
  };

  await withLease(deps, "connection-1", noteTheOwner);
  await withLease(deps, "connection-1", noteTheOwner);

  expect(owners).toMatchObject([{ owner: "owner-1" }, { owner: "owner-2" }]);
});

test("a stored lease of the next window that is not what the connector writes fails the run with its key, and the run leaves no lease", async () => {
  const { deps, kv } = leases();
  const ofTheNextWindow = leaseKeyOf("connection-1", WINDOW + 1);
  await kv.set(ofTheNextWindow, { synthetic: "not a lease" });

  await expect(withLease(deps, "connection-1", () => Promise.resolve())).rejects.toMatchObject({ name: "ConnectorStateUnreadable", key: ofTheNextWindow });

  expect(leaseKeysOf(kv)).toEqual([ofTheNextWindow]);
});

test("a failure of the storage while the lease is written is thrown as it came", async () => {
  const kv = fakePrefixKv();
  const outage = new Error("synthetic outage of the storage");
  const { deps } = leases({ ...kv, setExpiring: () => Promise.reject(outage) });

  await expect(withLease(deps, "connection-1", () => Promise.resolve())).rejects.toBe(outage);
});
