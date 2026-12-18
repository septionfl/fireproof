import { expect, test } from "vitest";

import { findingToGraphContent, type FindingForGraph } from "../../src/connector/map";
import type { KvLike } from "../../src/adapters/kv-types";
import { ConnectionGone } from "../../src/connector/connection";
import { EveryDocumentRejected, GraphRefused, SyncFailed, syncFindings, type SyncCounts, type SyncDeps } from "../../src/connector/sync";
import { checkRun } from "../helpers/app-records";
import { connectionKeyOf, sequenceKeyOf, tombstoneKeyOf } from "../helpers/connector-keys";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakeKv } from "../helpers/fake-kv";
import { observedKv } from "../helpers/observed-kv";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

type Site = { deps: SyncDeps; graph: FakeGraph; kv: KvLike; holds(findings: FindingForGraph[]): void; at(time: string): void };
type Unreadable = { unreadableProjects: number; unreadableFindings: number };

const MIDNIGHT = "2026-12-18T00:00:00.000Z";
const FIVE_PAST = "2026-12-18T00:05:00.000Z";

// A sync is of a connection as its run found it at its start.
const GENERATION = "00000000-0000-4000-9000-000000000001";
const CONNECTION_1 = { connectionId: "connection-1", generation: GENERATION };
const CONNECTION_10 = { connectionId: "connection-10", generation: GENERATION };

// A site whose projects hold these findings, with Teamwork Graph empty and the connections
// connection-1 and connection-10 stored, as after Connect. The clock stands at MIDNIGHT, which is
// later than every stored time of the findings, until a test sets it.
function siteWith(findings: FindingForGraph[], unreadableProjects = 0, unreadableFindings = 0): Site {
  const unreadable: Unreadable = { unreadableProjects, unreadableFindings };
  const graph = fakeGraph();
  const kv = fakeKv(new Map(["connection-1", "connection-10"].map((connectionId) => [connectionKeyOf(connectionId), { connectionId, taskId: "00000000-0000-4000-8000-000000000001", generation: GENERATION }])));
  let held = findings;
  let time = MIDNIGHT;
  return {
    graph,
    kv,
    deps: { graph: graph.port, kv, findings: () => Promise.resolve({ findings: held, ...unreadable }), now: () => time },
    holds(next) {
      held = next;
    },
    at(next) {
      time = next;
    },
  };
}

test("every finding is sent as the document of the mapper", async () => {
  const findings = findingsForGraph(3);
  const { deps, graph } = siteWith(findings);

  const counts = await syncFindings(deps, CONNECTION_1);

  expect(counts).toEqual({ accepted: 3, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  // 2026-12-18T00:00:00.000Z in milliseconds: the start of the sync.
  expect(graph.documentOf("connection-1", documentId(1))).toEqual({ ...findingToGraphContent(findings[1] ?? findingsForGraph(1)[0]), updateSequenceNumber: 1797552000000 });
});

// Spec, "Sinkron penuh": at most 100 objects in one call of setObjects.
test("250 findings are sent in three calls, of 100, 100 and 50", async () => {
  const { deps, graph } = siteWith(findingsForGraph(250));

  const counts = await syncFindings(deps, CONNECTION_1);

  expect(graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 100, 50]);
  expect(new Set(graph.requests.setObjects.map((request) => request.connectionId))).toEqual(new Set(["connection-1"]));
  expect(counts).toEqual({ accepted: 250, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(graph.documentIdsOf("connection-1")).toHaveLength(250);
});

// Spec, "Sinkron penuh": success and results.rejected are both checked. The fake answers with
// success for a call in which it rejected a document, as Teamwork Graph does.
test("documents that Teamwork Graph rejects are counted", async () => {
  const { deps, graph } = siteWith(findingsForGraph(120));
  graph.rejectDocuments([documentId(3), documentId(110)]);

  const counts = await syncFindings(deps, CONNECTION_1);

  expect(counts).toEqual({ accepted: 118, rejected: 2, unreadableProjects: 0, unreadableFindings: 0 });
});

// A sync that did not end has the error that ended it and
// what it had counted until then.
async function failureOf(sync: Promise<SyncCounts>): Promise<{ cause: unknown; counts: unknown }> {
  const failure: unknown = await sync.catch((error: unknown) => error);
  if (!(failure instanceof SyncFailed)) {
    throw new Error("the sync did not end with SyncFailed");
  }
  return { cause: failure.cause, counts: failure.counts };
}

test("a sync in which Teamwork Graph rejects every document fails, and has the numbers", async () => {
  const { deps, graph } = siteWith(findingsForGraph(120), 1);
  graph.rejectDocuments(Array.from({ length: 120 }, (_, index) => documentId(index)));

  const { cause, counts } = await failureOf(syncFindings(deps, CONNECTION_1));

  expect(cause).toBeInstanceOf(EveryDocumentRejected);
  expect(counts).toEqual({ accepted: 0, rejected: 120, unreadableProjects: 1, unreadableFindings: 0 });
  // Every batch is sent: the documents of a later batch may be accepted.
  expect(graph.requests.setObjects).toHaveLength(2);
});

test("a sync in which one document is accepted and every other is rejected ends, with the numbers", async () => {
  const { deps, graph } = siteWith(findingsForGraph(120));
  graph.rejectDocuments(Array.from({ length: 119 }, (_, index) => documentId(index)));

  expect(await syncFindings(deps, CONNECTION_1)).toEqual({ accepted: 1, rejected: 119, unreadableProjects: 0, unreadableFindings: 0 });
});

test("a refusal of a later batch ends the sync with what the batches before it counted", async () => {
  const { deps, graph } = siteWith(findingsForGraph(250), 2);
  graph.rejectDocuments([documentId(3)]);

  const { cause, counts } = await failureOf(
    syncFindings(
      {
        ...deps,
        graph: {
          async setObjects(request) {
            const answer = await graph.port.setObjects(request);
            graph.failEvery("setObjects");
            return answer;
          },
        },
      },
      CONNECTION_1,
    ),
  );

  expect(cause).toBeInstanceOf(GraphRefused);
  expect(counts).toEqual({ accepted: 99, rejected: 1, unreadableProjects: 2, unreadableFindings: 0 });
});

// A finding that the reader left out is a number of the
// sync too.
test("the numbers of projects and of findings that could not be read are passed on", async () => {
  const { deps } = siteWith(findingsForGraph(1), 2, 3);

  expect(await syncFindings(deps, CONNECTION_1)).toEqual({ accepted: 1, rejected: 0, unreadableProjects: 2, unreadableFindings: 3 });
});

test("a refusal of setObjects ends the sync with the name of the call and the status", async () => {
  const { deps, graph } = siteWith(findingsForGraph(150));
  graph.failEvery("setObjects");

  const { cause, counts } = await failureOf(syncFindings(deps, CONNECTION_1));

  expect(cause).toBeInstanceOf(GraphRefused);
  expect(cause).toMatchObject({ name: "GraphRefused", operation: "setObjects", status: 403 });
  expect(counts).toEqual({ accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  // The first refusal ends it: the next 50 are not tried.
  expect(graph.requests.setObjects).toHaveLength(1);
});

// A sync sends documents and deletes none, so the document of
// a finding that is gone stays until the admin disconnects.
test("the document of a finding that is gone stays in Teamwork Graph", async () => {
  const site = siteWith(findingsForGraph(3));
  await syncFindings(site.deps, CONNECTION_1);
  site.holds(findingsForGraph(2));

  const counts = await syncFindings(site.deps, CONNECTION_1);

  expect(counts).toEqual({ accepted: 2, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  expect(site.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([3, 2]);
});

// DELETED deletes the record of the connection, and a get
// of Forge storage is consistent. A sync reads the record before every batch.
test("a sync of a connection that is not stored sends nothing", async () => {
  const { deps, graph } = siteWith(findingsForGraph(3));

  const { cause } = await failureOf(syncFindings(deps, { connectionId: "connection-2", generation: GENERATION }));

  expect(cause).toBeInstanceOf(ConnectionGone);
  expect(graph.requests.setObjects).toEqual([]);
});

// A record that is stored is not enough. DELETED writes a
// tombstone first, and a CREATED after it stores the connection with another generation.
test("a sync of a connection that has a tombstone sends nothing", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(3));
  await kv.set(tombstoneKeyOf("connection-1"), true);

  const { cause } = await failureOf(syncFindings(deps, CONNECTION_1));

  expect(cause).toBeInstanceOf(ConnectionGone);
  expect(graph.requests.setObjects).toEqual([]);
});

test("a sync of a connection that is stored with another generation sends nothing", async () => {
  const { deps, graph } = siteWith(findingsForGraph(3));

  const { cause } = await failureOf(syncFindings(deps, { connectionId: "connection-1", generation: "00000000-0000-4000-9000-000000000002" }));

  expect(cause).toBeInstanceOf(ConnectionGone);
  expect(graph.requests.setObjects).toEqual([]);
});

test("a sync whose connection is deleted while it runs sends no further batch", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(250));

  const { cause, counts } = await failureOf(
    syncFindings(
      {
        ...deps,
        graph: {
          async setObjects(request) {
            const answer = await graph.port.setObjects(request);
            await kv.delete(connectionKeyOf("connection-1"));
            return answer;
          },
        },
      },
      CONNECTION_1,
    ),
  );

  expect(cause).toBeInstanceOf(ConnectionGone);
  expect(counts).toEqual({ accepted: 100, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
});

// The generation is read again with a get before every batch and before
// every write of state.
test("the tombstone and the record of the connection are read before every batch and before every write of a shard", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(250));
  const steps: string[] = [];
  const noted: SyncDeps = {
    ...deps,
    kv: {
      get(key) {
        steps.push(`get ${key}`);
        return kv.get(key);
      },
      set(key, value, opts) {
        steps.push("set");
        return kv.set(key, value, opts);
      },
    },
    graph: {
      setObjects(request) {
        steps.push("setObjects");
        return graph.port.setObjects(request);
      },
    },
  };

  await syncFindings(noted, CONNECTION_1);

  const guarded = steps.flatMap((step, index) => (step === "setObjects" || step === "set" ? [[steps[index - 2], steps[index - 1], step]] : []));
  expect(guarded.filter(([, , step]) => step === "setObjects")).toHaveLength(3);
  expect(guarded.filter(([, , step]) => step === "set").length).toBeGreaterThan(0);
  expect(new Set(guarded.map(([first, second]) => `${first}, ${second}`))).toEqual(
    new Set([`get ${tombstoneKeyOf("connection-1")}, get ${connectionKeyOf("connection-1")}`]),
  );
});

test("setObjects is not called without a finding", async () => {
  const { deps, graph } = siteWith([]);

  expect(await syncFindings(deps, CONNECTION_1)).toEqual({ accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(graph.requests.setObjects).toEqual([]);
});

// Addition on concurrency: a sync at Connect and one of the task runner can run at the same time.
test("two syncs at the same time leave the documents of one sync", async () => {
  const alone = siteWith(findingsForGraph(250));
  await syncFindings(alone.deps, CONNECTION_1);

  const together = siteWith(findingsForGraph(250));
  await Promise.all([syncFindings(together.deps, CONNECTION_1), syncFindings(together.deps, CONNECTION_1)]);

  expect(together.graph.documentIdsOf("connection-1")).toEqual(alone.graph.documentIdsOf("connection-1"));
  expect(together.graph.documentOf("connection-1", documentId(249))).toEqual(alone.graph.documentOf("connection-1", documentId(249)));
});

test("a sync of one connection leaves the documents of another", async () => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, CONNECTION_10);
  site.holds(findingsForGraph(1));

  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0)]);
  expect(site.graph.documentIdsOf("connection-10")).toEqual([documentId(0), documentId(1)]);
});

// Review of f1fc994, M1: a verdict changes without a new stored time when a check run is read
// before its evidence, or with another version of the evaluator. The fake of Teamwork Graph keeps
// the document with the greater sequence number, as Teamwork Graph is documented to.
test("a verdict that changed without a new stored time replaces the document at the next sync", async () => {
  const site = siteWith(findingsForGraph(1));
  await syncFindings(site.deps, CONNECTION_1);
  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Confirmed conflict", updateSequenceNumber: 1797552000000 });
  site.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "UNKNOWN" })));

  site.at(FIVE_PAST);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({
    displayName: "ContextGuard: Who requested the medication — Insufficient context",
    lastUpdatedAt: "2026-12-10T01:00:00.000Z",
    updateSequenceNumber: 1797552300000,
  });
});

// The start of a sync is read before the findings are, so every document of one sync has one
// number.
test("the start of the sync is taken once, before the findings are read", async () => {
  const site = siteWith(findingsForGraph(120));
  const read = site.deps.findings;

  await syncFindings(
    {
      ...site.deps,
      findings: () => {
        site.at(FIVE_PAST);
        return read();
      },
    },
    CONNECTION_1,
  );

  expect(new Set(site.graph.requests.setObjects.flatMap((request) => request.objects.map((object) => object.updateSequenceNumber)))).toEqual(new Set([1797552000000]));
});

test("a finding that changed is sent again under the same id, with its new content", async () => {
  const site = siteWith(findingsForGraph(1));
  await syncFindings(site.deps, CONNECTION_1);
  site.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "VERIFIED", checkRuns: [checkRun("2026-12-12T00:00:00.000Z")] })));

  site.at(FIVE_PAST);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({
    displayName: "ContextGuard: Who requested the medication — Selected check passed",
    lastUpdatedAt: "2026-12-12T00:00:00.000Z",
  });
});

// The number of a document is kept with the digest
// of the document, and a document is sent at every sync.
test("a document that did not change is sent again at the next sync with the number that it had", async () => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, CONNECTION_1);

  site.at(FIVE_PAST);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.requests.setObjects.map((request) => request.objects.map((object) => object.updateSequenceNumber))).toEqual([
    [1797552000000, 1797552000000],
    [1797552000000, 1797552000000],
  ]);
});

test.each([
  { clock: "did not move", at: MIDNIGHT },
  { clock: "is behind", at: "2026-12-17T23:55:00.000Z" },
])("a document that changed while the clock $clock replaces the one that Teamwork Graph holds", async ({ at }) => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, CONNECTION_1);
  site.holds(findingsForGraph(2).map((given, index) => (index === 0 ? { ...given, verdict: "UNKNOWN" } : given)));

  site.at(at);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({
    displayName: "ContextGuard: Who requested the medication — Insufficient context",
    updateSequenceNumber: 1797552000001,
  });
  expect(site.graph.documentOf("connection-1", documentId(1))).toMatchObject({ updateSequenceNumber: 1797552000000 });
});

test("a sync in which no document changed writes nothing", async () => {
  const site = siteWith(findingsForGraph(120));
  await syncFindings(site.deps, CONNECTION_1);
  const observed = observedKv(site.kv);

  site.at(FIVE_PAST);
  await syncFindings({ ...site.deps, kv: observed.kv }, CONNECTION_1);

  expect(observed.sets).toEqual([]);
});

// The record is updated for accepted documents only. The second sync runs
// with a clock that is behind, so the number of a document says whether the first was remembered.
test("the number of a rejected document is not remembered, and that of an accepted one is", async () => {
  const site = siteWith(findingsForGraph(2));
  site.graph.rejectDocuments([documentId(0)]);
  site.at(FIVE_PAST);
  await syncFindings(site.deps, CONNECTION_1);

  site.at(MIDNIGHT);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.requests.setObjects.map((request) => request.objects.map((object) => object.updateSequenceNumber))).toEqual([
    [1797552300000, 1797552300000],
    [1797552000000, 1797552300000],
  ]);
});

// @forge/teamwork-graph 5.5.0 types the id of a rejected object as a record of texts, and
// Teamwork Graph documents no key of it. A rejection that names no document of its batch does
// not say which document was accepted.
test("nothing of a batch is remembered when a rejection names none of its documents", async () => {
  const site = siteWith(findingsForGraph(2));
  const rejectingWithoutAName: SyncDeps = {
    ...site.deps,
    graph: {
      async setObjects(request) {
        await site.graph.port.setObjects(request);
        return { success: true, results: { rejected: [{ key: { entityType: "atlassian:document", entityId: { synthetic: "no id of the batch" } }, errors: [{ key: "url", message: "synthetic rejection" }] }] } };
      },
    },
  };
  site.at(FIVE_PAST);
  expect(await syncFindings(rejectingWithoutAName, CONNECTION_1)).toMatchObject({ accepted: 1, rejected: 1 });

  site.at(MIDNIGHT);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.requests.setObjects.at(-1)?.objects.map((object) => object.updateSequenceNumber)).toEqual([1797552000000, 1797552000000]);
});

test("a rejection is found by any key of its id", async () => {
  const site = siteWith(findingsForGraph(2));
  const rejectingByAnotherKey: SyncDeps = {
    ...site.deps,
    graph: {
      async setObjects(request) {
        await site.graph.port.setObjects(request);
        return { success: true, results: { rejected: [{ key: { entityType: "atlassian:document", entityId: { externalId: documentId(0) } }, errors: [{ key: "url", message: "synthetic rejection" }] }] } };
      },
    },
  };
  site.at(FIVE_PAST);
  await syncFindings(rejectingByAnotherKey, CONNECTION_1);

  site.at(MIDNIGHT);
  await syncFindings(site.deps, CONNECTION_1);

  expect(site.graph.requests.setObjects.at(-1)?.objects.map((object) => object.updateSequenceNumber)).toEqual([1797552000000, 1797552300000]);
});

// The numbers are stored after every batch, so a sync that a later batch ends has remembered what
// the batches before it sent.
test("a sync that a later batch ends has remembered the documents of the batches before it", async () => {
  const site = siteWith(findingsForGraph(150));
  site.at(FIVE_PAST);
  await failureOf(
    syncFindings(
      {
        ...site.deps,
        graph: {
          async setObjects(request) {
            const answer = await site.graph.port.setObjects(request);
            site.graph.failEvery("setObjects", 429);
            return answer;
          },
        },
      },
      CONNECTION_1,
    ),
  );
  site.graph.succeedAgain("setObjects");

  site.at(MIDNIGHT);
  await syncFindings(site.deps, CONNECTION_1);

  const numbers = site.graph.requests.setObjects.slice(-2).map((request) => [...new Set(request.objects.map((object) => object.updateSequenceNumber))]);
  expect(numbers).toEqual([[1797552300000], [1797552000000]]);
});

// No state is written for a connection that is gone.
test("a sync whose connection is deleted while a batch is sent writes no number", async () => {
  const site = siteWith(findingsForGraph(250));

  const { cause, counts } = await failureOf(
    syncFindings(
      {
        ...site.deps,
        graph: {
          async setObjects(request) {
            const answer = await site.graph.port.setObjects(request);
            await site.kv.set(tombstoneKeyOf("connection-1"), true);
            return answer;
          },
        },
      },
      CONNECTION_1,
    ),
  );

  expect(cause).toBeInstanceOf(ConnectionGone);
  expect(counts).toEqual({ accepted: 100, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
  expect(await site.kv.get(sequenceKeyOf("connection-1", documentId(0)))).toBeUndefined();
});
