import { expect, test } from "vitest";

import { findingToGraphContent, type GraphDocument } from "../../src/connector/map";
import { fakeGraph } from "./fake-graph";
import { documentId, findingsForGraph } from "./graph-findings";

const [given] = findingsForGraph(1);

// A document whose sequence number is this time in milliseconds.
function documentAt(time: string, verdict: "CONFLICT" | "UNKNOWN"): GraphDocument {
  return { ...findingToGraphContent({ ...given, verdict }), updateSequenceNumber: Date.parse(time) };
}

async function heldAfter(sent: GraphDocument[]): Promise<{ title: unknown; accepted: number[]; rejected: number[] }> {
  const graph = fakeGraph();
  const answers = [];
  for (const object of sent) {
    answers.push(await graph.port.setObjects({ connectionId: "connection-1", objects: [object] }));
  }
  return {
    title: graph.documentOf("connection-1", documentId(0)),
    accepted: answers.map((answer) => answer.results?.accepted?.length ?? 0),
    rejected: answers.map((answer) => answer.results?.rejected?.length ?? 0),
  };
}

// Review of f1fc994: the fake replaced a document whatever its sequence number, so an update with
// the same number or a smaller one seemed to work. The
// fake keeps the document with the greatest number, and takes one with the same number or a
// smaller one without an error and without a change.
test("an object with a greater sequence number replaces the one that is held", async () => {
  const held = await heldAfter([documentAt("2026-12-18T00:00:00.000Z", "CONFLICT"), documentAt("2026-12-18T00:05:00.000Z", "UNKNOWN")]);

  expect(held.title).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Insufficient context" });
  expect(held).toMatchObject({ accepted: [1, 1], rejected: [0, 0] });
});

test.each([
  { name: "the same sequence number", second: "2026-12-18T00:00:00.000Z" },
  { name: "a smaller sequence number", second: "2026-12-17T23:55:00.000Z" },
])("an object with $name is accepted, and the one that is held stays", async ({ second }) => {
  const held = await heldAfter([documentAt("2026-12-18T00:00:00.000Z", "CONFLICT"), documentAt(second, "UNKNOWN")]);

  expect(held.title).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Confirmed conflict" });
  expect(held).toMatchObject({ accepted: [1, 1], rejected: [0, 0] });
});
