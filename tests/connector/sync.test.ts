import { expect, test } from "vitest";

import { findingToGraphObject, type FindingForGraph } from "../../src/connector/map";
import type { PrefixKv } from "../../src/connector/ports";
import { GraphRefused, syncFindings, type SyncDeps } from "../../src/connector/sync";
import { checkRun } from "../helpers/app-records";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

type Site = { deps: SyncDeps; graph: FakeGraph; kv: FakePrefixKv; holds(findings: FindingForGraph[]): void };

// A site whose projects hold these findings, with Teamwork Graph and the storage empty.
function siteWith(findings: FindingForGraph[], unreadableProjects = 0): Site {
  const graph = fakeGraph();
  const kv = fakePrefixKv();
  let held = findings;
  return {
    graph,
    kv,
    deps: { graph: graph.port, kv, findings: () => Promise.resolve({ findings: held, unreadableProjects }) },
    holds(next) {
      held = next;
    },
  };
}

function sentKeys(kv: FakePrefixKv): string[] {
  return [...kv.entries().keys()];
}

function sentKeyOf(index: number, connectionId = "connection-1"): string {
  return `v1:twg:sent:${connectionId}:${documentId(index)}`;
}

test("every finding is sent as the document of the mapper, and has one key of its own", async () => {
  const findings = findingsForGraph(3);
  const { deps, graph, kv } = siteWith(findings);

  const counts = await syncFindings(deps, "connection-1");

  expect(counts).toEqual({ accepted: 3, rejected: 0, deleted: 0, unreadableProjects: 0 });
  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  expect(graph.documentOf("connection-1", documentId(1))).toEqual(findingToGraphObject(findings[1] ?? findingsForGraph(1)[0]));
  expect(sentKeys(kv)).toEqual([sentKeyOf(0), sentKeyOf(1), sentKeyOf(2)]);
});

// Spec, "Sinkron penuh": at most 100 objects in one call of setObjects.
test("250 findings are sent in three calls, of 100, 100 and 50", async () => {
  const { deps, graph } = siteWith(findingsForGraph(250));

  const counts = await syncFindings(deps, "connection-1");

  expect(graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 100, 50]);
  expect(new Set(graph.requests.setObjects.map((request) => request.connectionId))).toEqual(new Set(["connection-1"]));
  expect(counts).toEqual({ accepted: 250, rejected: 0, deleted: 0, unreadableProjects: 0 });
  expect(graph.documentIdsOf("connection-1")).toHaveLength(250);
});

// Spec, "Sinkron penuh": success and results.rejected are both checked. The fake answers with
// success for a call in which it rejected a document, as Teamwork Graph does.
test("documents that Teamwork Graph rejects are counted, and keep their key", async () => {
  const { deps, graph, kv } = siteWith(findingsForGraph(120));
  graph.rejectDocuments([documentId(3), documentId(110)]);

  const counts = await syncFindings(deps, "connection-1");

  expect(counts).toEqual({ accepted: 118, rejected: 2, deleted: 0, unreadableProjects: 0 });
  // An update that is rejected leaves the earlier document in Teamwork Graph, so the key stays.
  expect(sentKeys(kv)).toContain(sentKeyOf(3));
});

test("the number of projects that could not be read is passed on", async () => {
  const { deps } = siteWith(findingsForGraph(1), 2);

  expect(await syncFindings(deps, "connection-1")).toEqual({ accepted: 1, rejected: 0, deleted: 0, unreadableProjects: 2 });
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

// Spec, "Mirror": the document of a finding that is no longer there is deleted.
test("a finding that is gone is deleted from Teamwork Graph, and then its key", async () => {
  const site = siteWith(findingsForGraph(3));
  await syncFindings(site.deps, "connection-1");
  site.holds(findingsForGraph(2));

  const counts = await syncFindings(site.deps, "connection-1");

  expect(counts).toEqual({ accepted: 2, rejected: 0, deleted: 1, unreadableProjects: 0 });
  expect(site.graph.requests.deleteObjectsByExternalId).toEqual([{ objectType: "atlassian:document", externalIds: [documentId(2)], connectionId: "connection-1" }]);
  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1)]);
  expect(sentKeys(site.kv)).toEqual([sentKeyOf(0), sentKeyOf(1)]);
});

test("more than 100 documents are deleted in more than one call", async () => {
  const site = siteWith(findingsForGraph(130));
  await syncFindings(site.deps, "connection-1");
  site.holds([]);

  const counts = await syncFindings(site.deps, "connection-1");

  expect(counts).toEqual({ accepted: 0, rejected: 0, deleted: 130, unreadableProjects: 0 });
  expect(site.graph.requests.deleteObjectsByExternalId.map((request) => request.externalIds.length)).toEqual([100, 30]);
  expect(site.graph.documentIdsOf("connection-1")).toEqual([]);
  expect(sentKeys(site.kv)).toEqual([]);
});

// Addition on concurrency: the key goes only after the document is deleted from Teamwork Graph.
test("a delete that Teamwork Graph refuses leaves the key, and the next sync deletes again", async () => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, "connection-1");
  site.holds(findingsForGraph(1));
  site.graph.failEvery("deleteObjectsByExternalId");

  const refusal: unknown = await syncFindings(site.deps, "connection-1").catch((error: unknown) => error);

  expect(refusal).toMatchObject({ name: "GraphRefused", operation: "deleteObjectsByExternalId", status: 403 });
  expect(sentKeys(site.kv)).toEqual([sentKeyOf(0), sentKeyOf(1)]);

  site.graph.succeedAgain("deleteObjectsByExternalId");
  expect(await syncFindings(site.deps, "connection-1")).toMatchObject({ deleted: 1 });
  expect(site.graph.documentIdsOf("connection-1")).toEqual([documentId(0)]);
  expect(sentKeys(site.kv)).toEqual([sentKeyOf(0)]);
});

test("setObjects is not called without a finding, and nothing is deleted when nothing was sent", async () => {
  const { deps, graph, kv } = siteWith([]);

  expect(await syncFindings(deps, "connection-1")).toEqual({ accepted: 0, rejected: 0, deleted: 0, unreadableProjects: 0 });
  expect(graph.requests.setObjects).toEqual([]);
  expect(graph.requests.deleteObjectsByExternalId).toEqual([]);
  expect(sentKeys(kv)).toEqual([]);
});

// Addition on concurrency: a sync at Connect and one of the task runner can run at the same time.
test("two syncs at the same time leave the documents and the keys of one sync", async () => {
  const alone = siteWith(findingsForGraph(3));
  await syncFindings(alone.deps, "connection-1");
  alone.holds([...findingsForGraph(250).slice(1)]);
  await syncFindings(alone.deps, "connection-1");

  const together = siteWith(findingsForGraph(3));
  await syncFindings(together.deps, "connection-1");
  together.holds([...findingsForGraph(250).slice(1)]);
  await Promise.all([syncFindings(together.deps, "connection-1"), syncFindings(together.deps, "connection-1")]);

  expect(together.graph.documentIdsOf("connection-1")).toEqual(alone.graph.documentIdsOf("connection-1"));
  expect(together.graph.documentIdsOf("connection-1")).toHaveLength(249);
  expect(together.kv.entries()).toEqual(alone.kv.entries());
});

test("a sync of one connection leaves the documents and the keys of another", async () => {
  const site = siteWith(findingsForGraph(2));
  await syncFindings(site.deps, "connection-1");
  await syncFindings(site.deps, "connection-10");
  site.holds([]);

  await syncFindings(site.deps, "connection-1");

  expect(site.graph.documentIdsOf("connection-1")).toEqual([]);
  expect(site.graph.documentIdsOf("connection-10")).toEqual([documentId(0), documentId(1)]);
  expect(sentKeys(site.kv)).toEqual([sentKeyOf(0, "connection-10"), sentKeyOf(1, "connection-10")]);
});

// The task runs every 5 minutes, so a sync of data that did not change must not write.
test("a second sync of the same findings writes no key", async () => {
  const site = siteWith(findingsForGraph(3));
  await syncFindings(site.deps, "connection-1");
  const written: string[] = [];
  const counting: PrefixKv = {
    ...site.kv,
    async set(key, value, opts) {
      written.push(key);
      await site.kv.set(key, value, opts);
    },
  };

  await syncFindings({ ...site.deps, kv: counting }, "connection-1");

  expect(written).toEqual([]);
});

test("a finding that changed is sent again under the same id, with its new content", async () => {
  const site = siteWith(findingsForGraph(1));
  await syncFindings(site.deps, "connection-1");
  site.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "VERIFIED", checkRuns: [checkRun("2026-12-12T00:00:00.000Z")] })));

  await syncFindings(site.deps, "connection-1");

  expect(site.graph.documentOf("connection-1", documentId(0))).toMatchObject({
    displayName: "ContextGuard: Who requested the medication — Selected check passed",
    lastUpdatedAt: "2026-12-12T00:00:00.000Z",
  });
});
