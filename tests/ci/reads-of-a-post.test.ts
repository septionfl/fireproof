import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { runCheck } from "../../src/app/revalidate";
import { answerGate } from "../../src/ci/gate";
import { createToken } from "../../src/ci/tokens";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { buildMaxBundle } from "../helpers/max-bundle";

// The get and set operations on app storage in one POST of the CI gate, which docs/CI_GATE.md
// states under the limits of the gate. A get is counted as tests/ci/reads-of-a-gate.test.ts counts
// it: in requests of 10 KB, the size of a get taken as the length of its key and of the JSON of
// its value. A POST can get a key more than once, so these are operations, not keys. What a POST
// gets and sets depends on what was stored before it, so each test names the state that it begins
// from. Forge counts the writes of an installation too, at most 4000 a minute (reference "KVS and
// Custom Entity Store limits").

const TOKEN = `cg1_${"W".repeat(43)}`;
const NOW = "2026-12-20T15:00:00.000Z";
const ADMIN = { accountId: "synthetic-account-1" };

const DEMO: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/bundle.json", import.meta.url), "utf8"));
const FIXED: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/release-order.fixed.json", import.meta.url), "utf8"));
const BUNDLED: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/release-order.json", import.meta.url), "utf8"));
const STORED_RELEASE_ORDER = {
  resourceType: "MedicationRequest",
  id: "release-order",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
};

type StorageOfAPost = { output: string; gets: number; requestsOf10Kb: number; sets: number };

function countedKv(inner: KvLike, sizes: number[], sets: string[]): KvLike {
  return {
    async get(key) {
      const value = await inner.get(key);
      sizes.push(value === undefined ? 0 : key.length + JSON.stringify(value).length);
      return value;
    },
    set(key, value, opts) {
      sets.push(key);
      return inner.set(key, value, opts);
    },
    delete: (key) => inner.delete(key),
  };
}

type Imported = { kv: KvLike; assessmentId: string; findingOf: (artifactName: string) => Promise<string> };

async function imported(bundle: unknown): Promise<Imported> {
  const kv = fakeKv();
  const repo = await openKvsRepository(kv, "10000", seqGen());
  const { assessmentId } = await importBundle({ repo, now: () => NOW }, bundle, ADMIN, "CUSTOM");
  await createToken(kv, "10000", TOKEN, NOW);
  return {
    kv,
    assessmentId,
    findingOf: async (artifactName) => (await repo.getAssessment(assessmentId))?.mappings.find((mapping) => mapping.artifactName === artifactName)?.findingId ?? "",
  };
}

async function storageOfAPost(site: Imported, name: string, resource: unknown): Promise<StorageOfAPost> {
  const sizes: number[] = [];
  const sets: string[] = [];
  const { outputKey } = await answerGate(
    { kv: countedKv(site.kv, sizes, sets), now: () => NOW, log: () => undefined },
    {
      method: "POST",
      body: JSON.stringify({ assessmentId: site.assessmentId, artifacts: [{ name, resource }] }),
      path: "/",
      headers: { authorization: [`Bearer ${TOKEN}`] },
      queryParameters: {},
    },
  );
  return { output: outputKey, gets: sizes.length, requestsOf10Kb: sizes.reduce((sum, size) => sum + Math.max(1, Math.ceil(size / 10_000)), 0), sets: sets.length };
}

test("right after the import of the demo, a POST of the fixed artifact of release-order makes 44 get and 10 set operations", async () => {
  expect(await storageOfAPost(await imported(DEMO), "release-order", FIXED)).toEqual({ output: "gate-pass", gets: 44, requestsOf10Kb: 44, sets: 10 });
});

// The order of builds of the demo (docs/CI_GATE.md): right after the import, the first build sends
// the artifact of release-order as the bundle has it, and the second the fixed one.
test("in the order of builds of the demo, the first build makes 49 get and 7 set operations, and the second 46 get and 10 set", async () => {
  const site = await imported(DEMO);

  expect([await storageOfAPost(site, "release-order", BUNDLED), await storageOfAPost(site, "release-order", FIXED)]).toEqual([
    { output: "gate-fail-c", gets: 49, requestsOf10Kb: 49, sets: 7 },
    { output: "gate-pass", gets: 46, requestsOf10Kb: 46, sets: 10 },
  ]);
});

test("after \"Run check\" of release-order in the demo, a POST of its stored artifact makes 29 get operations and no set", async () => {
  const site = await imported(DEMO);
  await runCheck({ repo: await openKvsRepository(site.kv, "10000", seqGen()), now: () => NOW }, await site.findingOf("release-order"), ADMIN);

  expect(await storageOfAPost(site, "release-order", STORED_RELEASE_ORDER)).toEqual({ output: "gate-fail-c", gets: 29, requestsOf10Kb: 29, sets: 0 });
});

// The largest bundle has the most records that a POST reads. An artifact of it has two findings,
// and only the one on the dosage instruction is checked: the other is on a rule that the engine
// does not evaluate.
test("right after the import of the largest bundle, a POST of a changed artifact makes 166 get and 12 set operations", async () => {
  const site = await imported(buildMaxBundle());
  const repo = await openKvsRepository(site.kv, "10000", seqGen());
  const hash = (await repo.getAssessment(site.assessmentId))?.mappings.find((mapping) => mapping.artifactName === "max-01")?.artifactHash ?? "";
  const stored = (await repo.getArtifact(hash))?.resource ?? {};

  expect(await storageOfAPost(site, "max-01", { ...stored, dosageInstruction: [{ text: "Synthetic: changed in CI" }] })).toEqual({ output: "gate-fail-cu", gets: 166, requestsOf10Kb: 166, sets: 12 });
});
