import { readFileSync } from "node:fs";

import { expect, expectTypeOf, test, vi } from "vitest";
import { z } from "zod";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { getAssessmentView, importBundle } from "../../src/app/assessment";
import { CURRENT_VERSIONS } from "../../src/app/evaluate";
import { KEYS } from "../../src/app/repository";
import { runCheck } from "../../src/app/revalidate";
import { answerGate, type GateDeps, type GateLogLine } from "../../src/ci/gate";
import { createToken } from "../../src/ci/tokens";
import { hashJson } from "../../src/engine/canonical";
import { SYNTHETIC } from "../helpers/bundles";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { buildMaxBundle } from "../helpers/max-bundle";
import { observedKv } from "../helpers/observed-kv";

// Stage B of the CI gate: a pipeline sends one artifact of an assessment that a
// project admin imported, ContextGuard checks it on the server as "Update artifact and revalidate"
// does, and answers with the gate of the assessment after the checks.

const TOKEN = `cg1_${"P".repeat(43)}`;
const NOW = "2026-12-20T14:00:00.000Z";
const ADMIN = { accountId: "synthetic-account-1" };
const CI = "ci";
const DOSAGE = "MedicationRequest.dosageInstruction";

const DEMO: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/bundle.json", import.meta.url), "utf8"));
const FIXED: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/release-order.fixed.json", import.meta.url), "utf8"));

// The artifacts of the demo as the bundle has them.
const STABLE_ORDER = {
  resourceType: "MedicationRequest",
  id: "stable-order",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
  dosageInstruction: [{ text: "Synthetic: once daily" }],
};
const RELEASE_ORDER = {
  resourceType: "MedicationRequest",
  id: "release-order",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
};

function fixedWith(dose: string): unknown {
  return { ...RELEASE_ORDER, dosageInstruction: [{ text: `Synthetic: ${dose}` }] };
}

type Site = {
  store: Map<string, unknown>;
  kv: KvLike;
  assessmentId: string;
  logged: GateLogLine[];
  findingOf: (artifactName: string, elementId?: string) => Promise<string>;
  post: (body: string, over?: { kv?: KvLike; now?: () => string; request?: Record<string, unknown> }) => Promise<string>;
};

async function siteWith(bundle: unknown, versions = CURRENT_VERSIONS): Promise<Site> {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);
  const repo = await openKvsRepository(kv, "10000", seqGen());
  const { assessmentId } = await importBundle({ repo, now: () => NOW, versions }, bundle, ADMIN, "CUSTOM");
  await createToken(kv, "10000", TOKEN, NOW);
  const logged: GateLogLine[] = [];
  return {
    store,
    kv,
    assessmentId,
    logged,
    findingOf: async (artifactName, elementId) => {
      const assessment = await (await openKvsRepository(kv, "10000", seqGen())).getAssessment(assessmentId);
      const mapping = assessment?.mappings.find((candidate) => candidate.artifactName === artifactName && (elementId === undefined || candidate.elementId === elementId));
      if (mapping === undefined) {
        throw new Error(`no finding of ${artifactName}`);
      }
      return mapping.findingId;
    },
    post: async (body, over = {}) =>
      (
        await answerGate(
          { kv: over.kv ?? kv, now: over.now ?? (() => NOW), log: (line) => logged.push(line) },
          {
            method: "POST",
            body,
            path: "/",
            headers: { authorization: [`Bearer ${TOKEN}`], "content-type": ["application/json"] },
            queryParameters: {},
            ...over.request,
          },
        )
      ).outputKey,
  };
}

function bodyOf(assessmentId: string, name: string, resource: unknown): string {
  return JSON.stringify({ assessmentId, artifacts: [{ name, resource }] });
}

async function repoOf(site: Site) {
  return openKvsRepository(site.kv, "10000", seqGen());
}

// K7: what the pipeline records is recorded as the CI pipeline: the check runs on the
// server, so the evidence is a server check of this evaluator.
test("a changed artifact is checked on the server as the CI pipeline, and the answer is the gate after the check", async () => {
  const site = await siteWith(DEMO);
  const releaseOrder = await site.findingOf("release-order");

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED))).toBe("gate-pass");

  const repo = await repoOf(site);
  const runs = await repo.listCheckRuns(releaseOrder);
  expect(runs.map((run) => [run.actor, run.result])).toEqual([[CI, "ENTAILS"]]);
  const evidence = await repo.listEvidence(site.assessmentId, "release-order");
  expect(evidence.filter((record) => runs.some((run) => run.evidenceId === record.id)).map((record) => [record.provenance.origin, record.createdBy])).toEqual([["SERVER_CHECK", CI]]);
  expect((await repo.getFinding(releaseOrder))?.history.at(-1)).toMatchObject({ actor: CI, verdict: "VERIFIED", trigger: "CHECK" });
});

// The largest bundle with the claims on the intent first: the first claim of each artifact is one
// whose rule the engine does not evaluate, so its finding is "Insufficient context" (UNKNOWN) and
// no check resolves it.
function maxBundleWithTheIntentFirst() {
  const bundle = buildMaxBundle();
  return { ...bundle, mappings: [...bundle.mappings.filter(({ elementId }) => elementId !== DOSAGE), ...bundle.mappings.filter(({ elementId }) => elementId === DOSAGE)] };
}

async function changedMax01(site: Site): Promise<{ intent: string; dosage: string; body: string }> {
  const intent = await site.findingOf("max-01", "MedicationRequest.intent");
  const dosage = await site.findingOf("max-01", DOSAGE);
  const repo = await repoOf(site);
  const stored = await repo.getArtifact((await repo.getAssessment(site.assessmentId))?.mappings.find((mapping) => mapping.findingId === dosage)?.artifactHash ?? "");
  return { intent, dosage, body: bodyOf(site.assessmentId, "max-01", { ...(stored?.resource ?? {}), dosageInstruction: [{ text: "Synthetic: changed in CI" }] }) };
}

// Plan 5.2: a new revision goes with the first finding of the artifact. When the rule of that one
// is not evaluated, the revision still becomes the revision of the artifact (runCheck), which
// leaves the other finding to revalidate, and that finding is then checked with its own selected
// check.
test("a changed artifact whose first claim is not evaluated moves to the revision, and its finding to revalidate is then checked as the CI pipeline", async () => {
  const site = await siteWith(maxBundleWithTheIntentFirst());
  const { intent, dosage, body } = await changedMax01(site);

  expect(await site.post(body)).toBe("gate-fail-cu");

  const repo = await repoOf(site);
  expect(await repo.listCheckRuns(intent)).toEqual([]);
  expect((await repo.listCheckRuns(dosage)).map((run) => [run.actor, run.result])).toEqual([[CI, "ENTAILS"]]);
});

// Plan 5.2 point 3: only a finding that needs revalidation is checked. With the dosage claim first,
// its check is the one of the new revision, and the claim on the intent, which no check resolves,
// gets none.
test("a changed artifact whose first claim is evaluated gets that check only, as the CI pipeline", async () => {
  const site = await siteWith(buildMaxBundle());
  const { intent, dosage, body } = await changedMax01(site);

  expect(await site.post(body)).toBe("gate-fail-cu");

  const repo = await repoOf(site);
  expect((await repo.listCheckRuns(dosage)).map((run) => [run.actor, run.result])).toEqual([[CI, "ENTAILS"]]);
  expect(await repo.listCheckRuns(intent)).toEqual([]);
});

// Plan 5.2, as the README states it: a claim whose rule the engine does not evaluate gets no check.
// After a new revision it is still "Insufficient context" with its explanation, at the new
// revision, its history names the CI pipeline, and it blocks the gate as every UNKNOWN does.
test("after a new revision, a claim whose rule is not evaluated stays insufficient context at that revision and blocks the gate", async () => {
  const site = await siteWith(buildMaxBundle());
  const { intent, body } = await changedMax01(site);
  const repo = await repoOf(site);
  const hashBefore = (await repo.getAssessment(site.assessmentId))?.mappings.find((mapping) => mapping.findingId === intent)?.artifactHash;

  expect(await site.post(body)).toBe("gate-fail-cu");

  const view = await getAssessmentView({ repo, now: () => NOW }, site.assessmentId);
  const state = view?.findings.find(({ finding }) => finding.id === intent);
  const hashAfter = view?.assessment.mappings.find((mapping) => mapping.findingId === intent)?.artifactHash;
  expect(hashAfter).not.toBe(hashBefore);
  expect(state?.live).toMatchObject({
    verdict: "UNKNOWN",
    reasonCode: "UNSUPPORTED_RULE",
    explanation: "This rule is outside the semantics ContextGuard evaluates. Review it manually.",
    artifactHash: hashAfter,
  });
  expect(state?.finding.history.map(({ actor, verdict, trigger }) => [actor, verdict, trigger])).toEqual([
    [ADMIN.accountId, "UNKNOWN", "IMPORT"],
    [CI, "UNKNOWN", "CHECK"],
  ]);
  expect(await repo.listCheckRuns(intent)).toEqual([]);
});

test("an unchanged artifact runs no check when none of its findings needs revalidation, and the answer is the gate of the whole assessment", async () => {
  const site = await siteWith(DEMO);
  const repo = await repoOf(site);
  const findings = [await site.findingOf("stable-order"), await site.findingOf("release-order")];
  const observed = observedKv(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "stable-order", STABLE_ORDER), { kv: observed.kv })).toBe("gate-fail-r");

  expect(observed.sets).toEqual([]);
  for (const findingId of findings) {
    expect(await repo.listCheckRuns(findingId)).toEqual([]);
  }
});

test("an unchanged artifact whose finding needs revalidation gets that check", async () => {
  const site = await siteWith(DEMO);
  const releaseOrder = await site.findingOf("release-order");

  expect(await site.post(bodyOf(site.assessmentId, "release-order", RELEASE_ORDER))).toBe("gate-fail-c");
  expect((await (await repoOf(site)).listCheckRuns(releaseOrder)).map((run) => [run.actor, run.result])).toEqual([[CI, "DISJOINT"]]);
});

// The whole request is validated before the first write. Strict schemas: a pipeline
// sends the content of an artifact and nothing that would stand for a result.
test.each<{ name: string; body: (assessmentId: string) => string; request?: Record<string, unknown>; output: string }>([
  { name: "a body that is not JSON", body: () => "{", output: "input-invalid" },
  { name: "a verdict next to the artifacts", body: (id) => JSON.stringify({ assessmentId: id, artifacts: [{ name: "release-order", resource: FIXED }], verdict: "VERIFIED" }), output: "input-invalid" },
  { name: "evidence in the artifact", body: (id) => JSON.stringify({ assessmentId: id, artifacts: [{ name: "release-order", resource: FIXED, evidence: [] }] }), output: "input-invalid" },
  { name: "a field __proto__ beside the artifacts", body: (id) => `{"assessmentId":"${id}","artifacts":[{"name":"release-order","resource":${JSON.stringify(FIXED)}}],"__proto__":{"verdict":"VERIFIED"}}`, output: "input-invalid" },
  { name: "a field __proto__ in the artifact", body: (id) => `{"assessmentId":"${id}","artifacts":[{"name":"release-order","resource":${JSON.stringify(FIXED)},"__proto__":{"evidence":[]}}]}`, output: "input-invalid" },
  { name: "two artifacts", body: (id) => JSON.stringify({ assessmentId: id, artifacts: [{ name: "release-order", resource: FIXED }, { name: "stable-order", resource: STABLE_ORDER }] }), output: "input-invalid" },
  { name: "no artifact", body: (id) => JSON.stringify({ assessmentId: id, artifacts: [] }), output: "input-invalid" },
  { name: "an artifact that the assessment does not have", body: (id) => bodyOf(id, "other-order", FIXED), output: "input-invalid" },
  { name: "a resource of another type", body: (id) => bodyOf(id, "release-order", { resourceType: "Patient", id: "synthetic-1" }), output: "input-invalid" },
  { name: "a resource that is no object", body: (id) => bodyOf(id, "release-order", [FIXED]), output: "input-invalid" },
  { name: "an assessment id in the query", body: (id) => bodyOf(id, "release-order", FIXED), request: { queryParameters: { assessmentId: ["a_00000000000000000000000000000000"] } }, output: "input-invalid" },
  { name: "an assessment that the project does not have", body: () => bodyOf(`a_${"0".repeat(32)}`, "release-order", FIXED), output: "not-found" },
  { name: "a body of more than 110 000 bytes", body: (id) => bodyOf(id, "release-order", { ...RELEASE_ORDER, note: [{ text: "x".repeat(110_000) }] }), output: "too-large" },
  { name: "a resource of more than 100 000 bytes", body: (id) => bodyOf(id, "release-order", { ...RELEASE_ORDER, note: [{ text: "x".repeat(100_000) }] }), output: "too-large" },
])("$name answers $output and writes nothing", async ({ body, request, output }) => {
  const site = await siteWith(DEMO);
  const observed = observedKv(site.kv);

  expect(await site.post(body(site.assessmentId), { kv: observed.kv, request })).toBe(output);
  expect(observed.sets).toEqual([]);
});

// A POST has no query, and the names of the query are those of the request as Forge
// gives it, before a record of zod leaves a key "__proto__" out.
test.each(["__proto__", "constructor", "prototype"])("a POST with a query parameter named %s answers input-invalid and writes nothing", async (name) => {
  const site = await siteWith(DEMO);
  const observed = observedKv(site.kv);
  const queryParameters: unknown = JSON.parse(`{"${name}":["x"]}`);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED), { kv: observed.kv, request: { queryParameters } })).toBe("input-invalid");
  expect(observed.sets).toEqual([]);
});

// A check would be recorded under rules that the assessment was not made with.
test("an assessment made under other rules answers rules-changed and writes nothing", async () => {
  const site = await siteWith(DEMO, { ...CURRENT_VERSIONS, registry: "registry-of-an-earlier-version" });
  const observed = observedKv(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED), { kv: observed.kv })).toBe("rules-changed");
  expect(observed.sets).toEqual([]);
});

test("a POST without a token of the right form is refused before a read", async () => {
  const site = await siteWith(DEMO);
  const observed = observedKv(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED), { kv: observed.kv, request: { headers: { authorization: ["Bearer not-a-token"] } } })).toBe("unauthorized");
  expect(observed.gets).toEqual([]);
});

// Passes every call on, and once, right after the first write of a key that isTrigger picks, lets
// another writer write.
function kvWithAWriteAfter(inner: KvLike, isTrigger: (key: string) => boolean, between: () => Promise<void>): KvLike {
  let done = false;
  return {
    get: (key) => inner.get(key),
    async set(key, value, opts) {
      await inner.set(key, value, opts);
      if (!done && isTrigger(key)) {
        done = true;
        await between();
      }
    },
    delete: (key) => inner.delete(key),
  };
}

// Plan 5.7: the gate only ever judges the artifact that its call sent (G3). Here a check from the
// page with another revision lands between the check of the pipeline and the reading of the gate.
test("a POST answers saved-at-the-same-time when the artifact moved to another revision during the call", async () => {
  const site = await siteWith(DEMO);
  const releaseOrder = await site.findingOf("release-order");
  const kv = kvWithAWriteAfter(
    site.kv,
    (key) => key.includes(`finding:${releaseOrder}`),
    async () => {
      await runCheck({ repo: await repoOf(site), now: () => NOW }, releaseOrder, ADMIN, fixedWith("twice daily"));
    },
  );

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED), { kv })).toBe("saved-at-the-same-time");
  expect(site.logged).toEqual([expect.objectContaining({ output: "saved-at-the-same-time", error: "ConcurrencyError" })]);
});

// What the call read is of the generation that it began in.
test("a POST answers saved-at-the-same-time when the project was reset during the call", async () => {
  const site = await siteWith(DEMO);
  let reset = false;
  const kv: KvLike = {
    async get(key) {
      if (!reset && key.includes(":spec:")) {
        reset = true;
        await resetKvsRepository(site.kv, "10000", () => "f".repeat(32));
      }
      return site.kv.get(key);
    },
    set: (key, value, opts) => site.kv.set(key, value, opts),
    delete: (key) => site.kv.delete(key),
  };

  expect(await site.post(bodyOf(site.assessmentId, "stable-order", STABLE_ORDER), { kv })).toBe("saved-at-the-same-time");
});

// Passes every call on, and right before the nth read of a key that isKey picks, lets another
// writer write.
function kvThatWritesBeforeARead(inner: KvLike, isKey: (key: string) => boolean, nth: number, between: () => Promise<void>): KvLike {
  let reads = 0;
  return {
    async get(key) {
      if (isKey(key)) {
        reads += 1;
        if (reads === nth) {
          await between();
        }
      }
      return inner.get(key);
    },
    set: (key, value, opts) => inner.set(key, value, opts),
    delete: (key) => inner.delete(key),
  };
}

// Each check of a POST names the revision of the artifact that the call read or
// sent, and is refused, before it runs and before its first write, when another writer has
// replaced that revision. Here the page stores the fix of release-order at one of three moments.
// The free revision slot of the finding of release-order is read by each read of the finding:
// the claim of the first check of a new revision reads it first, and for an artifact that did not
// change the view reads it before the claim of the check does. The check runs of the finding are
// read by the check alone.
test.each<{ name: string; sent: unknown; key: (releaseOrder: string) => (key: string) => boolean; nth: number }>([
  {
    name: "between the first read of the assessment and the check of a new revision",
    sent: fixedWith("twice daily"),
    key: (releaseOrder) => (key) => key.endsWith(`:finding:${releaseOrder}:r:2`),
    nth: 1,
  },
  {
    name: "between the reading of the findings to check and the check of one",
    sent: RELEASE_ORDER,
    key: (releaseOrder) => (key) => key.endsWith(`:finding:${releaseOrder}:r:2`),
    nth: 2,
  },
  {
    name: "between the reads of a check and its first write",
    sent: RELEASE_ORDER,
    key: (releaseOrder) => (key) => key.includes(`:checkruns:${releaseOrder}`),
    nth: 1,
  },
])("a POST during which the page stored the fix $name answers saved-at-the-same-time, and records no check of the pipeline", async ({ sent, key, nth }) => {
  const site = await siteWith(DEMO);
  const releaseOrder = await site.findingOf("release-order");
  const kv = kvThatWritesBeforeARead(site.kv, key(releaseOrder), nth, async () => {
    await runCheck({ repo: await repoOf(site), now: () => NOW }, releaseOrder, ADMIN, FIXED);
  });

  expect(await site.post(bodyOf(site.assessmentId, "release-order", sent), { kv })).toBe("saved-at-the-same-time");
  const repo = await repoOf(site);
  expect((await repo.listCheckRuns(releaseOrder)).map((run) => [run.actor, run.result])).toEqual([[ADMIN.accountId, "ENTAILS"]]);
  expect((await repo.getAssessment(site.assessmentId))?.mappings.find((mapping) => mapping.findingId === releaseOrder)?.artifactHash).toBe(hashJson(FIXED));
});

const STABLE_ORDER_IN_CONFLICT = {
  resourceType: "MedicationRequest",
  id: "stable-order",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
};

const DemoSchema = z.looseObject({
  artifacts: z.array(z.looseObject({ name: z.string(), revisions: z.array(z.unknown()) })),
  evidence: z.array(z.looseObject({ artifactName: z.string() })),
});

// The demo with release-order at another revision, and the seeds of the named artifacts only.
function demoWith(change: { releaseOrder?: unknown; seedsOf: string[] }): unknown {
  const demo = DemoSchema.parse(DEMO);
  return {
    ...demo,
    artifacts: demo.artifacts.map((artifact) => (artifact.name === "release-order" && change.releaseOrder !== undefined ? { ...artifact, revisions: [change.releaseOrder] } : artifact)),
    evidence: demo.evidence.filter((seed) => change.seedsOf.includes(seed.artifactName)),
  };
}

async function askTheGate(site: Site, kv: KvLike): Promise<string> {
  return (
    await answerGate(
      { kv, now: () => NOW, log: (line) => site.logged.push(line) },
      { method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${TOKEN}`] }, queryParameters: { assessmentId: [site.assessmentId] } },
    )
  ).outputKey;
}

// A view reads the evidence logs of its artifacts at the same time. This holds the first read of
// the log of release-order until the log of stable-order has been read, and runs the writes of
// another request then: the view reads stable-order before them and release-order after them.
function kvThatWritesBetweenTheEvidenceReads(inner: KvLike, assessmentId: string, meanwhile: () => Promise<void>): KvLike {
  let stableOrderRead: () => void = () => undefined;
  const stableOrderWasRead = new Promise<void>((resolve) => {
    stableOrderRead = resolve;
  });
  let held = false;
  return {
    async get(key) {
      if (!held && key.endsWith(`:log:evidence:${assessmentId}:release-order:head`)) {
        held = true;
        await stableOrderWasRead;
        await meanwhile();
      }
      const value = await inner.get(key);
      if (key.includes(`:log:evidence:${assessmentId}:stable-order:`) && !key.endsWith(":head")) {
        stableOrderRead();
      }
      return value;
    },
    set: (key, value, opts) => inner.set(key, value, opts),
    delete: (key) => inner.delete(key),
  };
}

// G3 and plan 5.7: the verdicts of an answer hold at one moment. In this order, stable-order has
// evidence that it is retained, and release-order the fixed artifact without evidence. The call
// reads the assessment; another writer replaces stable-order with an artifact in conflict and a
// check of release-order passes; the call then reads the evidence of release-order. The
// assessment never passed: it went from fail-r to fail-cr to fail-c.
async function siteWhereTwoWritesComeBetweenTheReads(): Promise<{ site: Site; kv: KvLike }> {
  const site = await siteWith(demoWith({ releaseOrder: FIXED, seedsOf: ["stable-order"] }));
  const stableOrder = await site.findingOf("stable-order");
  const releaseOrder = await site.findingOf("release-order");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
  const kv = kvThatWritesBetweenTheEvidenceReads(site.kv, site.assessmentId, async () => {
    const app = { repo: await repoOf(site), now: () => NOW };
    await runCheck(app, stableOrder, ADMIN, STABLE_ORDER_IN_CONFLICT);
    await runCheck(app, releaseOrder, ADMIN);
  });
  return { site, kv };
}

test("a GET during whose reads stable-order was replaced and release-order passed its check answers for the assessment after both", async () => {
  const { site, kv } = await siteWhereTwoWritesComeBetweenTheReads();

  expect(await askTheGate(site, kv)).toBe("gate-fail-c");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-c");
});

test("a POST of an unchanged artifact during whose reads stable-order was replaced and release-order passed its check answers saved-at-the-same-time", async () => {
  const { site, kv } = await siteWhereTwoWritesComeBetweenTheReads();

  expect(await site.post(bodyOf(site.assessmentId, "stable-order", STABLE_ORDER), { kv })).toBe("saved-at-the-same-time");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-c");
});

// A check without a new revision does not move the assessment, but it adds evidence. Here both
// findings are to revalidate: a check of stable-order passes, then a check of release-order
// confirms its conflict. The assessment went from fail-r to fail-r to fail-c, and never was fail-cr,
// which is what stable-order before its check and release-order after its check would give.
test("a GET during whose reads stable-order and then release-order were checked without a new revision answers for the assessment after both", async () => {
  const site = await siteWith(demoWith({ seedsOf: ["release-order"] }));
  const stableOrder = await site.findingOf("stable-order");
  const releaseOrder = await site.findingOf("release-order");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
  const kv = kvThatWritesBetweenTheEvidenceReads(site.kv, site.assessmentId, async () => {
    const app = { repo: await repoOf(site), now: () => NOW };
    await runCheck(app, stableOrder, ADMIN);
    await runCheck(app, releaseOrder, ADMIN);
  });

  expect(await askTheGate(site, kv)).toBe("gate-fail-c");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-c");
});

// A GET reads the assessment again twice at most, then answers as a POST does. The assessment moves
// at each read of the free slot after the one seed of release-order: a key that is missing is read
// in each of the three reads, which the repository does not take from what it has seen, and again
// when the gate looks whether it is still missing.
test("a GET whose assessment moves during each of three reads answers saved-at-the-same-time, and its line names the assessment", async () => {
  const site = await siteWith(DEMO);
  const stableOrder = await site.findingOf("stable-order");
  let moves = 0;
  const kv: KvLike = {
    async get(key) {
      if (key.endsWith(`:log:evidence:${site.assessmentId}:release-order:2`)) {
        moves += 1;
        await runCheck({ repo: await repoOf(site), now: () => NOW }, stableOrder, ADMIN, { ...STABLE_ORDER, dosageInstruction: [{ text: `Synthetic: dose ${String(moves)}` }] });
      }
      return site.kv.get(key);
    },
    set: (key, value, opts) => site.kv.set(key, value, opts),
    delete: (key) => site.kv.delete(key),
  };

  expect(await askTheGate(site, kv)).toBe("saved-at-the-same-time");
  expect(moves).toBe(6);
  expect(site.logged).toEqual([{ handler: "ciGate", output: "saved-at-the-same-time", error: "ConcurrencyError", key: `assessment:${site.assessmentId}` }]);
});

// putEvidence lists the id of a record in the log of its artifact first, and writes the record
// after it. This holds every write of a record of evidence until release, so that a read in between
// finds the id listed and its record missing.
const RECORD_OF_EVIDENCE = /:evidence:e_[^:]+$/;

function kvThatHoldsTheRecordsOfEvidence(inner: KvLike): { kv: KvLike; held: () => number; release: () => void } {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  return {
    kv: {
      get: (key) => inner.get(key),
      async set(key, value, opts) {
        if (RECORD_OF_EVIDENCE.test(key)) {
          held += 1;
          await released;
        }
        return inner.set(key, value, opts);
      },
      delete: (key) => inner.delete(key),
    },
    held: () => held,
    release: () => {
      release();
    },
  };
}

// A check of stable-order and then one of release-order are each held after the id of their
// evidence is listed and before its record is written. The call reads the log of stable-order and
// finds the record of its check missing; both checks then end, and the call reads the log of
// release-order after them.
async function kvWhereTwoChecksEndAfterAMissingRecord(site: Site): Promise<KvLike> {
  const checks = kvThatHoldsTheRecordsOfEvidence(site.kv);
  const checked: Promise<unknown>[] = [];
  for (const artifactName of ["stable-order", "release-order"]) {
    const findingId = await site.findingOf(artifactName);
    checked.push(runCheck({ repo: await openKvsRepository(checks.kv, "10000", seqGen()), now: () => NOW }, findingId, ADMIN));
    await vi.waitFor(() => {
      expect(checks.held()).toBe(checked.length);
    });
  }
  let recordWasMissing: () => void = () => undefined;
  const aRecordWasMissing = new Promise<void>((resolve) => {
    recordWasMissing = resolve;
  });
  let held = false;
  return {
    async get(key) {
      if (!held && key.endsWith(`:log:evidence:${site.assessmentId}:release-order:head`)) {
        held = true;
        await aRecordWasMissing;
        checks.release();
        await Promise.all(checked);
      }
      const value = await site.kv.get(key);
      if (value === undefined && RECORD_OF_EVIDENCE.test(key)) {
        recordWasMissing();
      }
      return value;
    },
    set: (key, value, opts) => site.kv.set(key, value, opts),
    delete: (key) => site.kv.delete(key),
  };
}

const SourceSpecSchema = z.looseObject({ structureDefinition: z.looseObject({ snapshot: z.looseObject({ element: z.array(z.looseObject({ id: z.string() })) }) }) });
const SpecPairsSchema = z.looseObject({ specPairs: z.array(z.looseObject({ source: SourceSpecSchema })) });

// The source of the demo asks here for at least one dosage instruction, as the target does. An
// evaluator outside ContextGuard attests, with an admin's approval, that stable-order passes it, so
// stable-order is retained; its artifact has no dosage instruction, so a check on the server
// contradicts the attestation, and stable-order has insufficient context. release-order has the fix
// and no evidence. The assessment goes from fail-r to fail-ru to fail-u.
function demoWithAnAttestationThatACheckContradicts(): unknown {
  const demo = DemoSchema.parse(DEMO);
  const { specPairs } = SpecPairsSchema.parse(DEMO);
  return {
    ...demo,
    specPairs: specPairs.map((pair) => {
      const { structureDefinition } = pair.source;
      const element = structureDefinition.snapshot.element.map((candidate) => (candidate.id === DOSAGE ? { ...candidate, min: 1 } : candidate));
      return { ...pair, source: { ...pair.source, structureDefinition: { ...structureDefinition, snapshot: { ...structureDefinition.snapshot, element } } } };
    }),
    artifacts: demo.artifacts.map((artifact) => ({ ...artifact, revisions: [artifact.name === "stable-order" ? STABLE_ORDER_IN_CONFLICT : FIXED] })),
    evidence: [
      {
        kind: "IMPORT",
        artifactName: "stable-order",
        revision: 0,
        profileCanonical: SYNTHETIC,
        elementId: DOSAGE,
        result: "PASS",
        evaluator: { name: "synthetic-harness", version: "1.0" },
        executionRef: "synthetic:run-1",
        executedAt: NOW,
        approved: true,
      },
    ],
  };
}

// G3 and plan 5.7: a record that its log lists but that is not written yet is a key that another
// writer can still add, as a slot of a log is. Without it, stable-order is read before its check and
// release-order after its check: a pass, or fail-cr, that the assessment never had.
const TWO_CHECKS_HELD = [
  { name: "an approved attestation that the check of stable-order contradicts", bundle: demoWithAnAttestationThatACheckContradicts, sent: FIXED, after: "gate-fail-u" },
  { name: "two findings to revalidate", bundle: () => demoWith({ seedsOf: ["release-order"] }), sent: RELEASE_ORDER, after: "gate-fail-c" },
];

test.each(TWO_CHECKS_HELD)("a GET during whose reads a record of evidence was listed and not yet written answers for the assessment after the checks, with $name", async ({ bundle, after }) => {
  const site = await siteWith(bundle());
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
  const kv = await kvWhereTwoChecksEndAfterAMissingRecord(site);

  expect(await askTheGate(site, kv)).toBe(after);
  expect(await askTheGate(site, site.kv)).toBe(after);
});

// The POST sends the artifact of the second check as it is stored. Its finding is no longer to
// revalidate when the call reads it, so the call runs no check of its own.
test.each(TWO_CHECKS_HELD)("a POST of release-order during whose reads a record of evidence was listed and not yet written answers saved-at-the-same-time, with $name", async ({ bundle, sent, after }) => {
  const site = await siteWith(bundle());
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
  const kv = await kvWhereTwoChecksEndAfterAMissingRecord(site);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", sent), { kv })).toBe("saved-at-the-same-time");
  expect(await askTheGate(site, site.kv)).toBe(after);
});

// A POST of the fix is held right before it writes the artifact. During a GET, at the
// read that the hold picks, the project is reset and the POST goes on: it writes its revision into
// the generation that the reset dropped, and answers saved-at-the-same-time.
async function aGetDuringWhichAResetDropsAPost(site: Site, hold: { isKey: (key: string) => boolean; afterTheRead: boolean }): Promise<{ kv: KvLike; postAnswer: Promise<string> }> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let postIsHeld: () => void = () => undefined;
  const postHeld = new Promise<void>((resolve) => {
    postIsHeld = resolve;
  });
  const postAnswer = site.post(bodyOf(site.assessmentId, "release-order", FIXED), {
    kv: {
      get: (key) => site.kv.get(key),
      async set(key, value, opts) {
        if (key.includes(":artifact:")) {
          postIsHeld();
          await released;
        }
        return site.kv.set(key, value, opts);
      },
      delete: (key) => site.kv.delete(key),
    },
  });
  await postHeld;
  let held = false;
  const resetWhileThePostWaits = async (): Promise<void> => {
    held = true;
    await resetKvsRepository(site.kv, "10000", () => "f".repeat(32));
    release();
    await postAnswer;
  };
  return {
    postAnswer,
    kv: {
      async get(key) {
        const isTheHold = !held && hold.isKey(key);
        if (isTheHold && !hold.afterTheRead) {
          await resetWhileThePostWaits();
        }
        const value = await site.kv.get(key);
        if (isTheHold && hold.afterTheRead) {
          await resetWhileThePostWaits();
        }
        return value;
      },
      set: (key, value, opts) => site.kv.set(key, value, opts),
      delete: (key) => site.kv.delete(key),
    },
  };
}

// A GET answers only for the generation that is active when it has read. The revision
// that the POST wrote is in no generation that a project ever had active, so the GET that read it
// answers saved-at-the-same-time, and a GET after it finds no assessment.
test.each<{ name: string; isKey: (assessmentId: string) => (key: string) => boolean; afterTheRead: boolean }>([
  { name: "after it read the generation", isKey: () => (key) => key === "v1:p:10000:generation", afterTheRead: true },
  { name: "before it read the assessment", isKey: (assessmentId) => (key) => key.includes(`:assessment:${assessmentId}:`), afterTheRead: false },
  { name: "while it read a spec", isKey: () => (key) => key.includes(":spec:"), afterTheRead: false },
])("a GET that a reset meets $name answers saved-at-the-same-time, and not for a revision of the generation that the reset dropped", async ({ isKey, afterTheRead }) => {
  const site = await siteWith(DEMO);
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
  const { kv, postAnswer } = await aGetDuringWhichAResetDropsAPost(site, { isKey: isKey(site.assessmentId), afterTheRead });

  expect(await askTheGate(site, kv)).toBe("saved-at-the-same-time");
  expect(await postAnswer).toBe("saved-at-the-same-time");
  expect(await askTheGate(site, site.kv)).toBe("not-found");
});

// An import writes the findings before the assessment, so no write of the app leaves a mapping
// without its finding; this takes the finding of release-order out of the store.
async function siteWithoutTheFindingOfReleaseOrder(): Promise<Site> {
  const site = await siteWith(DEMO);
  const findingId = await site.findingOf("release-order");
  const keys = [...site.store.keys()].filter((key) => key.includes(`:${KEYS.finding(findingId)}:`));
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    site.store.delete(key);
  }
  return site;
}

// An assessment that names a finding which is not stored is not judged without it.
// Without the finding of release-order, which is to revalidate, only stable-order would be judged,
// and the gate would pass. A new import of the same bundle writes the finding again.
test("a GET of an assessment that names a finding which is not stored answers stored-data-unreadable, and a new import of the bundle gives it back", async () => {
  const site = await siteWithoutTheFindingOfReleaseOrder();

  expect(await askTheGate(site, site.kv)).toBe("stored-data-unreadable");
  expect(site.logged).toEqual([{ handler: "ciGate", output: "stored-data-unreadable", error: "FindingNotStoredError" }]);

  const repo = await repoOf(site);
  await importBundle({ repo, now: () => NOW }, DEMO, ADMIN, "CUSTOM");
  expect(await askTheGate(site, site.kv)).toBe("gate-fail-r");
});

test("a POST of release-order as it is stored, whose finding is not stored, answers stored-data-unreadable", async () => {
  const site = await siteWithoutTheFindingOfReleaseOrder();

  expect(await site.post(bodyOf(site.assessmentId, "release-order", RELEASE_ORDER))).toBe("stored-data-unreadable");
});

// Passes every call on, and counts the writes.
function kvThatCountsWrites(inner: KvLike): { kv: KvLike; writes: () => number } {
  let writes = 0;
  return {
    kv: {
      get: (key) => inner.get(key),
      set(key, value, opts) {
        writes += 1;
        return inner.set(key, value, opts);
      },
      delete(key) {
        writes += 1;
        return inner.delete(key);
      },
    },
    writes: () => writes,
  };
}

// A new revision is checked with the first finding of its artifact before the gate
// reads the assessment as a whole. When the assessment names that finding and it is not stored,
// the answer is the one of the gate for a mapping without its finding, and nothing is written.
test("a POST of a new revision of release-order, whose finding is not stored, answers stored-data-unreadable and writes nothing", async () => {
  const site = await siteWithoutTheFindingOfReleaseOrder();
  const counted = kvThatCountsWrites(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED), { kv: counted.kv })).toBe("stored-data-unreadable");
  expect(counted.writes()).toBe(0);
  expect(site.logged).toEqual([{ handler: "ciGate", output: "stored-data-unreadable", error: "FindingNotStoredError" }]);
});

// The example workflow sends a file that holds one JSON value, and null is one; the gate refuses it
// as a resource before anything is written.
test("a POST whose resource is null answers input-invalid and writes nothing", async () => {
  const site = await siteWith(DEMO);
  const counted = kvThatCountsWrites(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", null), { kv: counted.kv })).toBe("input-invalid");
  expect(counted.writes()).toBe(0);
});

// Any other record that a check needs and that is not stored stays not-found.
test("a POST of a new revision of release-order, whose specification is not stored, answers not-found", async () => {
  const site = await siteWith(DEMO);
  const keys = [...site.store.keys()].filter((key) => key.includes(":spec:"));
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    site.store.delete(key);
  }

  expect(await site.post(bodyOf(site.assessmentId, "release-order", FIXED))).toBe("not-found");
  expect(site.logged).toEqual([{ handler: "ciGate", output: "not-found", error: "NotFoundError" }]);
});

// gateOutputOf: an assessment without a blocking verdict passes, also one without mappings.
test("a GET of a stored assessment without mappings answers gate-pass", async () => {
  const site = await siteWith(DEMO);
  const repo = await repoOf(site);
  const assessment = await repo.getAssessment(site.assessmentId);
  if (assessment === undefined) {
    throw new Error("the demo is not stored");
  }
  await repo.putAssessment({ ...assessment, mappings: [], revision: assessment.revision + 1 }, assessment.revision);

  expect(await askTheGate(site, site.kv)).toBe("gate-pass");
});

// K8: after 40 seconds from the start of the handler no new check starts, the answer is
// could-not-complete, and what finished stays stored. The clock moves when the first step of the
// call, the new revision with the claim on the intent, has moved the assessment.
test.each<{ after: number; output: string; runsOfTheDosage: number }>([
  { after: 39_999, output: "gate-fail-cu", runsOfTheDosage: 1 },
  { after: 40_000, output: "could-not-complete", runsOfTheDosage: 0 },
])("a check that would start $after ms after the start answers $output", async ({ after, output, runsOfTheDosage }) => {
  const site = await siteWith(maxBundleWithTheIntentFirst());
  const { dosage, body } = await changedMax01(site);
  const repo = await repoOf(site);
  const revisionBefore = (await repo.getAssessment(site.assessmentId))?.revision ?? 0;
  let at = Date.parse(NOW);
  const kv = kvWithAWriteAfter(
    site.kv,
    (key) => key.includes(`assessment:${site.assessmentId}`),
    () => {
      at += after;
      return Promise.resolve();
    },
  );

  expect(await site.post(body, { kv, now: () => new Date(at).toISOString() })).toBe(output);
  expect((await repo.getAssessment(site.assessmentId))?.revision).toBe(revisionBefore + 1);
  expect(await repo.listCheckRuns(dosage)).toHaveLength(runsOfTheDosage);
});

// An artifact keeps 10 evidence records, its seeds and the results of its checks together.
// release-order has one seed, and each new revision adds the result of one check.
test("the tenth new revision of release-order answers limit-reached and writes nothing", async () => {
  const site = await siteWith(DEMO);
  for (let revision = 1; revision <= 9; revision += 1) {
    expect(await site.post(bodyOf(site.assessmentId, "release-order", fixedWith(`dose ${String(revision)}`)))).toBe("gate-pass");
  }
  const observed = observedKv(site.kv);

  expect(await site.post(bodyOf(site.assessmentId, "release-order", fixedWith("dose 10")), { kv: observed.kv })).toBe("limit-reached");
  expect(observed.sets).toEqual([]);
});

// A failure is logged in one line, with its output, the name of its error and a key,
// and nothing of what was sent. The artifact holds a text that would show if any of it were logged.
const MARKER = "synthetic-marker-of-the-artifact";

test.each<{ name: string; resource: unknown; extra?: Record<string, unknown>; failsTheWrites?: boolean; output: string }>([
  { name: "a field beside the artifacts", resource: fixedWith(MARKER), extra: { note: MARKER }, output: "input-invalid" },
  { name: "a resource of more than 100 000 bytes", resource: { ...RELEASE_ORDER, note: [{ text: MARKER.repeat(4_000) }] }, output: "too-large" },
  { name: "a failure of storage", resource: fixedWith(MARKER), failsTheWrites: true, output: "could-not-complete" },
])("no log line of $name holds anything of the artifact", async ({ resource, extra, failsTheWrites, output }) => {
  const site = await siteWith(DEMO);
  const kv: KvLike = failsTheWrites === true ? { get: (key) => site.kv.get(key), set: () => Promise.reject(new Error(MARKER)), delete: (key) => site.kv.delete(key) } : site.kv;
  const body = JSON.stringify({ assessmentId: site.assessmentId, artifacts: [{ name: "release-order", resource }], ...extra });

  expect(await site.post(body, { kv })).toBe(output);
  expect(site.logged).toHaveLength(1);
  expect(JSON.stringify(site.logged)).not.toContain(MARKER);
});

// Plan 5.5: the web trigger is given storage, a clock and the log, and no port of Jira, so no call
// of Jira compiles.
test("the gate is given no port of Jira", () => {
  expectTypeOf<GateDeps>().toEqualTypeOf<{ kv: KvLike; now: () => string; log: (line: GateLogLine) => void }>();
});
