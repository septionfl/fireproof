import { expect, test } from "vitest";

import { findingToGraphObject, type FindingForGraph } from "../../src/connector/map";
import { GraphRefused, syncFindings, type SyncDeps } from "../../src/connector/sync";
import { checkRun } from "../helpers/app-records";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

type Site = { deps: SyncDeps; graph: FakeGraph; holds(findings: FindingForGraph[]): void };

// A site whose projects hold these findings, with Teamwork Graph empty.
function siteWith(findings: FindingForGraph[], unreadableProjects = 0): Site {
  const graph = fakeGraph();
  let held = findings;
  return {
    graph,
    deps: { graph: graph.port, findings: () => Promise.resolve({ findings: held, unreadableProjects }) },
    holds(next) {
      held = next;
    },
  };
}

test("every finding is sent as the document of the mapper", async () => {
  const findings = findingsForGraph(3);
  const { deps, graph } = siteWith(findings);

  const counts = await syncFindings(deps, "connection-1");

  expect(counts).toEqual({ accepted: 3, rejected: 0, unreadableProjects: 0 });
  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1), documentId(2)]);
  expect(graph.documentOf("connection-1", documentId(1))).toEqual(findingToGraphObject(findings[1] ?? findingsForGraph(1)[0]));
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
