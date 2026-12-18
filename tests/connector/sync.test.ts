import { expect, test } from "vitest";

import { findingToGraphObject, type FindingForGraph } from "../../src/connector/map";
import type { KvLike } from "../../src/adapters/kv-types";
import { ConnectionGone, GraphRefused, syncFindings, type SyncDeps } from "../../src/connector/sync";
import { checkRun } from "../helpers/app-records";
import { connectionKeyOf } from "../helpers/connector-keys";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakeKv } from "../helpers/fake-kv";
import { observedKv } from "../helpers/observed-kv";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

type Site = { deps: SyncDeps; graph: FakeGraph; kv: KvLike; holds(findings: FindingForGraph[]): void; at(time: string): void };

const MIDNIGHT = "2026-12-18T00:00:00.000Z";
const FIVE_PAST = "2026-12-18T00:05:00.000Z";

// A site whose projects hold these findings, with Teamwork Graph empty and the connections
// connection-1 and connection-10 stored, as after Connect. The clock stands at MIDNIGHT, which is
// later than every stored time of the findings, until a test sets it.
function siteWith(findings: FindingForGraph[], unreadableProjects = 0): Site {
  const graph = fakeGraph();
  const kv = fakeKv(new Map(["connection-1", "connection-10"].map((connectionId) => [connectionKeyOf(connectionId), { connectionId, taskId: "00000000-0000-4000-8000-000000000001" }])));
  let held = findings;
  let time = MIDNIGHT;
  return {
    graph,
    kv,
    deps: { graph: graph.port, kv, findings: () => Promise.resolve({ findings: held, unreadableProjects }), now: () => time },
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

  const counts = await syncFindings(deps, "connection-1");

  expect(counts).toEqual({ accepted: 3, rejected: 0, unreadableProjects: 0 });
  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  expect(graph.documentOf("connection-1", documentId(1))).toEqual(findingToGraphObject(findings[1] ?? findingsForGraph(1)[0], MIDNIGHT));
});

// Spec, "Sinkron penuh": at most 100 objects in one call of setObjects.
test("250 findings are sent in three calls, of 100, 100 and 50", async () => {
  const { deps, graph } = siteWith(findingsForGraph(250));

  const counts = await syncFindings(deps, "connection-1");

  expect(graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 100, 50]);
  expect(new Set(graph.requests.setObjects.map((request) => request.connectionId))).toEqual(new Set(["connection-1"]));
  expect(counts).toEqual({ accepted: 250, rejected: 0, unreadableProjects: 0 });
  expect(graph.documentIdsOf("connection-1")).toHaveLength(250);
});

// Spec, "Sinkron penuh": success and results.rejected are both checked. The fake answers with
// success for a call in which it rejected a document, as Teamwork Graph does.
test("documents that Teamwork Graph rejects are counted", async () => {
  const { deps, graph } = siteWith(findingsForGraph(120));
  graph.rejectDocuments([documentId(3), documentId(110)]);

  const counts = await syncFindings(deps, "connection-1");

  expect(counts).toEqual({ accepted: 118, rejected: 2, unreadableProjects: 0 });
});

test("the number of projects that could not be read is passed on", async () => {
  const { deps } = siteWith(findingsForGraph(1), 2);

  expect(await syncFindings(deps, "connection-1")).toEqual({ accepted: 1, rejected: 0, unreadableProjects: 2 });
});

test("a refusal of setObjects ends the sync with the name of the call and the status", async () => {
  const { deps, graph } = siteWith(findingsForGraph(150));
  graph.failEvery("setObjects");

  const refusal: unknown = await syncFindings(deps, "connection-1").catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(GraphRefused);
  expect(refusal).toMatchObject({ name: "GraphRefused", operation: "setObjects", status: 403 });
  // The first refusal ends it: the next 50 are not tried.
  expect(graph.requests.setObjects).toHaveLength(1);
});

// A sync sends documents and deletes none, so the document of
// a finding that is gone stays until the admin disconnects.
test("the document of a finding that is gone stays in Teamwork Graph", async () => {
  const site = siteWith(findingsForGraph(3));
  await syncFindings(site.deps, "connection-1");
  site.holds(findingsForGraph(2));

  const counts = await syncFindings(site.deps, "connection-1");

  expect(counts).toEqual({ accepted: 2, rejected: 0, unreadableProjects: 0 });
  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  expect(site.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([3, 2]);
});

// DELETED deletes the record of the connection, and a get
// of Forge storage is consistent. A sync reads the record before every batch.
test("a sync of a connection that is not stored sends nothing", async () => {
  const { deps, graph } = siteWith(findingsForGraph(3));

  const gone: unknown = await syncFindings(deps, "connection-2").catch((error: unknown) => error);

  expect(gone).toBeInstanceOf(ConnectionGone);
  expect(graph.requests.setObjects).toEqual([]);
});

test("a sync whose connection is deleted while it runs sends no further batch", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(250));

  const gone: unknown = await syncFindings(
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
    "connection-1",
  ).catch((error: unknown) => error);

  expect(gone).toBeInstanceOf(ConnectionGone);
  expect(graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
});

test("the record of the connection is read with a get before every batch", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(250));
  const observed = observedKv(kv);

  await syncFindings({ ...deps, kv: observed.kv }, "connection-1");

  expect(graph.requests.setObjects).toHaveLength(3);
  expect(observed.gets).toEqual([connectionKeyOf("connection-1"), connectionKeyOf("connection-1"), connectionKeyOf("connection-1")]);
});

test("setObjects is not called without a finding", async () => {
  const { deps, graph } = siteWith([]);

  expect(await syncFindings(deps, "connection-1")).toEqual({ accepted: 0, rejected: 0, unreadableProjects: 0 });
  expect(graph.requests.setObjects).toEqual([]);
});

// Addition on concurrency: a sync at Connect and one of the task runner can run at the same time.
test("two syncs at the same time leave the documents of one sync", async () => {
  const alone = siteWith(findingsForGraph(250));
  await syncFindings(alone.deps, "connection-1");

  const together = siteWith(findingsForGraph(250));
  await Promise.all([syncFindings(together.deps, "connection-1"), syncFindings(together.deps, "connection-1")]);

  expect(together.graph.documentIdsOf("connection-1")).toEqual(alone.graph.documentIdsOf("connection-1"));
  expect(together.graph.documentOf("connection-1", documentId(249))).toEqual(alone.graph.documentOf("connection-1", documentId(249)));
});

test("a sync of one connection leaves the documents of another", async () => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, "connection-10");
  site.holds(findingsForGraph(1));

  await syncFindings(site.deps, "connection-1");

  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0)]);
  expect(site.graph.documentIdsOf("connection-10")).toEqual([documentId(0), documentId(1)]);
});

// Review of f1fc994, M1: a verdict changes without a new stored time when a check run is read
// before its evidence, or with another version of the evaluator. The fake of Teamwork Graph keeps
// the document with the greater sequence number, as Teamwork Graph is documented to.
test("a verdict that changed without a new stored time replaces the document at the next sync", async () => {
  const site = siteWith(findingsForGraph(1));
  await syncFindings(site.deps, "connection-1");
  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Confirmed conflict", updateSequenceNumber: 1797552000000 });
  site.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "UNKNOWN" })));

  site.at(FIVE_PAST);
  await syncFindings(site.deps, "connection-1");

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
    "connection-1",
  );

  expect(new Set(site.graph.requests.setObjects.flatMap((request) => request.objects.map((object) => object.updateSequenceNumber)))).toEqual(new Set([1797552000000]));
});

test("a finding that changed is sent again under the same id, with its new content", async () => {
  const site = siteWith(findingsForGraph(1));
  await syncFindings(site.deps, "connection-1");
  site.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "VERIFIED", checkRuns: [checkRun("2026-12-12T00:00:00.000Z")] })));

  site.at(FIVE_PAST);
  await syncFindings(site.deps, "connection-1");

  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({
    displayName: "ContextGuard: Who requested the medication — Selected check passed",
    lastUpdatedAt: "2026-12-12T00:00:00.000Z",
  });
});
