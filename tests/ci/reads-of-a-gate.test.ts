import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle, type AppDeps } from "../../src/app/assessment";
import { runCheck } from "../../src/app/revalidate";
import { answerGate } from "../../src/ci/gate";
import { createToken } from "../../src/ci/tokens";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { buildMaxBundle } from "../helpers/max-bundle";

// The reads of app storage in one call of the CI gate, which the README states under the limits of
// the gate. Forge counts the reads of an installation in requests of 10 KB, at most 4000 a minute,
// shared with the screens and the connector, and rounds the size of a request up to the next
// 10 KB (reference "KVS and Custom Entity Store limits", read 20 Dec 2026). The size of a read is
// taken as the length of the JSON of its key and value, as tests/connector/reads-of-a-sync.test.ts
// takes it; what Forge counts as the size of an answer is not shown. A key without a value is a
// read too, and so is the second read of each key that was missing, which shows that what was read
// held at one moment.

const TOKEN = `cg1_${"R".repeat(43)}`;
const NOW = "2026-12-20T13:00:00.000Z";
const ACTOR = { accountId: "synthetic-account-1" };

type ReadsOfACall = { output: string; gets: number; requestsOf10Kb: number; requestsOf10KiB: number };

function requestsOf(sizes: number[], unit: number): number {
  return sizes.reduce((sum, size) => sum + Math.max(1, Math.ceil(size / unit)), 0);
}

function sizedKv(inner: KvLike, sizes: number[]): KvLike {
  return {
    async get(key) {
      const value = await inner.get(key);
      sizes.push(value === undefined ? 0 : key.length + JSON.stringify(value).length);
      return value;
    },
    set: (key, value, opts) => inner.set(key, value, opts),
    delete: (key) => inner.delete(key),
  };
}

// What is done in the project between the import and the call of the gate.
type After = (deps: AppDeps, assessmentId: string) => Promise<unknown>;

async function readsOfAGateOn(bundle: unknown, origin: "BUNDLED" | "CUSTOM", after: After = () => Promise.resolve()): Promise<ReadsOfACall> {
  const kv = fakeKv();
  const repo = await openKvsRepository(kv, "10000", seqGen());
  const { assessmentId } = await importBundle({ repo, now: () => NOW }, bundle, ACTOR, origin);
  await after({ repo, now: () => NOW }, assessmentId);
  await createToken(kv, "10000", TOKEN, NOW);
  const sizes: number[] = [];
  const { outputKey } = await answerGate(
    { kv: sizedKv(kv, sizes), now: () => NOW, log: () => undefined },
    { method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${TOKEN}`] }, queryParameters: { assessmentId: [assessmentId] } },
  );
  return { output: outputKey, gets: sizes.length, requestsOf10Kb: requestsOf(sizes, 10_000), requestsOf10KiB: requestsOf(sizes, 10_240) };
}

test("a call of the gate for the sample makes 69 get operations, in 73 requests of 10 KB", async () => {
  expect(await readsOfAGateOn(buildSampleBundle(), "BUNDLED")).toEqual({ output: "gate-fail-cru", gets: 69, requestsOf10Kb: 73, requestsOf10KiB: 73 });
});

const DEMO: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/bundle.json", import.meta.url), "utf8"));
const FIXED: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/release-order.fixed.json", import.meta.url), "utf8"));

test("a call of the gate for the demo bundle makes 25 get operations, in 25 requests of 10 KB", async () => {
  expect(await readsOfAGateOn(DEMO, "CUSTOM")).toEqual({ output: "gate-fail-r", gets: 25, requestsOf10Kb: 25, requestsOf10KiB: 25 });
});

// The numbers above are of an assessment that was just imported. A check stores records that the
// gate reads, so they grow after a check or a revalidation, as the README states.
async function checksReleaseOrder(deps: AppDeps, assessmentId: string, revision?: unknown): Promise<void> {
  const assessment = await deps.repo.getAssessment(assessmentId);
  const mapping = assessment?.mappings.find((candidate) => candidate.artifactName === "release-order");
  if (mapping === undefined) {
    throw new Error("the demo has no finding of release-order");
  }
  await runCheck(deps, mapping.findingId, ACTOR, revision);
}

test.each<{ name: string; after: After; output: string }>([
  { name: "the fix of release-order", after: (deps, assessmentId) => checksReleaseOrder(deps, assessmentId, FIXED), output: "gate-pass" },
  { name: "Run check of release-order", after: (deps, assessmentId) => checksReleaseOrder(deps, assessmentId), output: "gate-fail-c" },
])("a call of the gate for the demo after $name reads 27 keys, in 27 requests of 10 KB", async ({ after, output }) => {
  expect(await readsOfAGateOn(DEMO, "CUSTOM", after)).toEqual({ output, gets: 27, requestsOf10Kb: 27, requestsOf10KiB: 27 });
});

// The largest bundle that an import takes, 8 artifacts, 16 mappings and 32 seeds.
test("a call of the gate for the largest bundle makes 145 get operations, in 145 requests of 10 KB", async () => {
  expect(await readsOfAGateOn(buildMaxBundle(), "CUSTOM")).toEqual({ output: "gate-fail-cu", gets: 145, requestsOf10Kb: 145, requestsOf10KiB: 145 });
});

// T1: a header without a token of the right form is refused before a read, and a token of the
// right form that is not known costs one read.
test("a call without a well-formed token reads nothing, and one with an unknown token reads one key", async () => {
  const kv = fakeKv();
  const sizes: number[] = [];
  const ask = async (authorization: string): Promise<string> =>
    (
      await answerGate(
        { kv: sizedKv(kv, sizes), now: () => NOW, log: () => undefined },
        { method: "GET", body: "", path: "/", headers: { authorization: [authorization] }, queryParameters: { assessmentId: [`a_${"0".repeat(32)}`] } },
      )
    ).outputKey;

  expect(await ask("Bearer not-a-token")).toBe("unauthorized");
  expect(sizes).toHaveLength(0);
  expect(await ask(`Bearer ${TOKEN}`)).toBe("unauthorized");
  expect(sizes).toHaveLength(1);
});
