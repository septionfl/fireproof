import { createHash } from "node:crypto";

import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { answerGate, gateOutputOf, type GateLogLine } from "../../src/ci/gate";
import { createToken, revokeToken } from "../../src/ci/tokens";
import type { Verdict } from "../../src/engine/types";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { observedKv } from "../helpers/observed-kv";

const TOKEN = `cg1_${"Q".repeat(43)}`;
const OTHER_TOKEN = `cg1_${"z".repeat(43)}`;
const ACTOR = { accountId: "synthetic-account-1" };
const NOW = "2026-12-20T10:00:00.000Z";
const UNKNOWN_ASSESSMENT = `a_${"0".repeat(32)}`;

type Ask = (request: unknown) => Promise<string>;
type GateSite = { store: Map<string, unknown>; kv: KvLike; logged: GateLogLine[]; ask: Ask; observedOver: (observed: KvLike) => Ask };

function gateSiteOver(kv: KvLike, store = new Map<string, unknown>()): GateSite {
  const logged: GateLogLine[] = [];
  const askOver =
    (over: KvLike): Ask =>
    async (request) =>
      (await answerGate({ kv: over, now: () => NOW, log: (line) => logged.push(line) }, request)).outputKey;
  return { store, kv, logged, ask: askOver(kv), observedOver: askOver };
}

function siteWithStore(): GateSite {
  const store = new Map<string, unknown>();
  return gateSiteOver(fakeKv(store), store);
}

async function importedSample(kv: KvLike, projectId = "10000"): Promise<string> {
  const repo = await openKvsRepository(kv, projectId, seqGen());
  return (await importBundle({ repo, now: () => NOW }, buildSampleBundle(), ACTOR, "BUNDLED")).assessmentId;
}

function gateRequest(overrides: { method?: string; headers?: Record<string, string[]>; queryParameters?: Record<string, string[]> }, assessmentId = UNKNOWN_ASSESSMENT, token = TOKEN): unknown {
  return {
    method: "GET",
    body: "",
    path: "/",
    headers: { authorization: [`Bearer ${token}`] },
    queryParameters: { assessmentId: [assessmentId] },
    ...overrides,
  };
}

// The gate passes only without a finding in NEEDS_ACTION (REVALIDATE, CONFLICT) or
// NEEDS_CONTEXT (UNKNOWN), and names those in the order CONFLICT, REVALIDATE, UNKNOWN.
test.each<{ verdicts: Verdict[]; output: string }>([
  { verdicts: [], output: "gate-pass" },
  { verdicts: ["RETAINED", "VERIFIED", "NOT_APPLICABLE"], output: "gate-pass" },
  { verdicts: ["CONFLICT"], output: "gate-fail-c" },
  { verdicts: ["RETAINED", "REVALIDATE", "REVALIDATE"], output: "gate-fail-r" },
  { verdicts: ["UNKNOWN", "VERIFIED"], output: "gate-fail-u" },
  { verdicts: ["REVALIDATE", "CONFLICT"], output: "gate-fail-cr" },
  { verdicts: ["UNKNOWN", "NOT_APPLICABLE", "CONFLICT"], output: "gate-fail-cu" },
  { verdicts: ["UNKNOWN", "REVALIDATE"], output: "gate-fail-ru" },
  { verdicts: ["UNKNOWN", "REVALIDATE", "RETAINED", "CONFLICT"], output: "gate-fail-cru" },
])("the verdicts $verdicts give $output", ({ verdicts, output }) => {
  expect(gateOutputOf(verdicts)).toBe(output);
});

test("the sample fails the gate with a confirmed conflict, a revalidation and insufficient context, and the gate writes nothing", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv);
  await createToken(site.kv, "10000", TOKEN, NOW);
  const observed = observedKv(site.kv);

  expect(await site.observedOver(observed.kv)(gateRequest({}, assessmentId))).toBe("gate-fail-cru");
  expect(observed.sets).toEqual([]);
  expect(site.logged).toEqual([]);
});

// The storage of the gate refuses every write, and a project without a generation
// key is read in the generation "initial" without one being drawn.
test("a project that holds nothing answers not-found and writes nothing", async () => {
  const site = siteWithStore();
  await createToken(site.kv, "10000", TOKEN, NOW);
  const keysBefore = [...site.store.keys()].sort();

  expect(await site.ask(gateRequest({}))).toBe("not-found");
  expect([...site.store.keys()].sort()).toEqual(keysBefore);
  expect(site.logged).toEqual([{ handler: "ciGate", output: "not-found" }]);
});

test("a method other than GET or POST is refused before anything is read", async () => {
  const site = siteWithStore();
  const observed = observedKv(site.kv);

  for (const method of ["PUT", "DELETE", "PATCH", "HEAD"]) {
    expect(await site.observedOver(observed.kv)(gateRequest({ method }))).toBe("method-not-allowed");
  }
  expect(observed.gets).toEqual([]);
});

// The five cases of a token that is not accepted get one answer. A header that is
// missing or has no token of the right form is refused without a read (T1).
test("a missing, malformed, unknown, revoked or replaced token gets the same answer, and only a well-formed one is looked up", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv);
  await createToken(site.kv, "10000", OTHER_TOKEN, NOW);
  await revokeToken(site.kv, "10000");
  await createToken(site.kv, "10000", TOKEN, NOW);
  // A replaced token: its record is left, as after a revocation that stopped after its first
  // delete, and the project has a token of its own since.
  site.store.set(`v1:ci:token:${createHash("sha256").update(OTHER_TOKEN).digest("hex")}`, { projectId: "10000", createdAt: NOW });
  const observed = observedKv(site.kv);
  const ask = site.observedOver(observed.kv);

  const withoutARead = [
    await ask(gateRequest({ headers: {} }, assessmentId)),
    await ask(gateRequest({ headers: { authorization: [`Bearer ${TOKEN.slice(0, -1)}`] } }, assessmentId)),
  ];
  expect(observed.gets).toEqual([]);
  const looked = [
    await ask(gateRequest({}, assessmentId, `cg1_${"u".repeat(43)}`)),
    await ask(gateRequest({}, assessmentId, OTHER_TOKEN)),
  ];
  await revokeToken(site.kv, "10000");
  looked.push(await ask(gateRequest({}, assessmentId, TOKEN)));

  expect([...withoutARead, ...looked]).toEqual(["unauthorized", "unauthorized", "unauthorized", "unauthorized", "unauthorized"]);
  expect(site.logged.map((line) => [line.output, line.error, line.reason])).toEqual([
    ["unauthorized", "TokenNotAcceptedError", "NO_SINGLE_HEADER"],
    ["unauthorized", "TokenNotAcceptedError", "MALFORMED"],
    ["unauthorized", "TokenNotAcceptedError", "UNKNOWN"],
    ["unauthorized", "TokenNotAcceptedError", "NOT_ACTIVE"],
    ["unauthorized", "TokenNotAcceptedError", "UNKNOWN"],
  ]);
});

test.each<{ name: string; queryParameters: Record<string, string[]> }>([
  { name: "no assessment", queryParameters: {} },
  { name: "two assessments", queryParameters: { assessmentId: [UNKNOWN_ASSESSMENT, UNKNOWN_ASSESSMENT] } },
  { name: "an id of another form", queryParameters: { assessmentId: ["a_123"] } },
  { name: "a project beside the assessment", queryParameters: { assessmentId: [UNKNOWN_ASSESSMENT], projectId: ["10001"] } },
])("a query with $name fails validation", async ({ queryParameters }) => {
  const site = siteWithStore();
  await createToken(site.kv, "10000", TOKEN, NOW);

  expect(await site.ask(gateRequest({ queryParameters }))).toBe("input-invalid");
});

// The names of the parameters are those of the request as Forge gives it. A
// record of zod leaves a key "__proto__" out, so the names are not read from one.
test.each(["__proto__", "constructor", "prototype"])("a query with a parameter named %s beside the assessment fails validation", async (name) => {
  const site = siteWithStore();
  await createToken(site.kv, "10000", TOKEN, NOW);
  const queryParameters: unknown = JSON.parse(`{"assessmentId":["${UNKNOWN_ASSESSMENT}"],"${name}":["10001"]}`);

  expect(await site.ask({ method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${TOKEN}`] }, queryParameters })).toBe("input-invalid");
});

// The project is the one of the token. An assessment of another project is answered
// as one that does not exist, also when the query names that project, and nothing of it is read.
test("an assessment of another project is not found, and no key of that project is read", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv, "10000");
  await createToken(site.kv, "10001", TOKEN, NOW);
  const observed = observedKv(site.kv);
  const ask = site.observedOver(observed.kv);

  expect(await ask(gateRequest({}, assessmentId))).toBe("not-found");
  expect(await ask(gateRequest({ queryParameters: { assessmentId: [assessmentId], projectId: ["10000"] } }, assessmentId))).toBe("input-invalid");
  expect(observed.gets.filter((key) => key.startsWith("v1:p:10000:"))).toEqual([]);
});

test("an assessment whose stored record this version does not write answers stored-data-unreadable, and the log names its key", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv);
  await createToken(site.kv, "10000", TOKEN, NOW);
  const recordKeys = [...site.store.keys()].filter((key) => key.includes(`${assessmentId}:r:`));
  expect(recordKeys.length).toBeGreaterThan(0);
  for (const key of recordKeys) {
    site.store.set(key, { synthetic: "not a record" });
  }

  expect(await site.ask(gateRequest({}, assessmentId))).toBe("stored-data-unreadable");
  expect(site.logged).toEqual([{ handler: "ciGate", output: "stored-data-unreadable", error: "StoredValueError", key: recordKeys.sort().at(-1) }]);
});

test("a failure of storage answers could-not-complete", async () => {
  const site = gateSiteOver({
    get: () => Promise.reject(new Error("synthetic outage")),
    set: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  });

  expect(await site.ask(gateRequest({}))).toBe("could-not-complete");
  expect(site.logged).toEqual([{ handler: "ciGate", output: "could-not-complete", error: "Error" }]);
});

test.each([undefined, null, "GET", { method: 7 }, { method: "GET", headers: { authorization: "Bearer x" } }])("a request that is not of the form of a web trigger request (%j) answers could-not-complete", async (request) => {
  const site = siteWithStore();

  expect(await site.ask(request)).toBe("could-not-complete");
  expect(site.logged.map((line) => line.error)).toEqual(["UnexpectedRequestError"]);
});

// An unreadable record is answered as any token that is not accepted, and its line
// names the record that an admin replaces by a revocation in Settings, without the token or its
// hash. The key of a token record holds the hash, so only the key of a project record is named.
test("an unreadable token record answers unauthorized, and its line names the record without the token or its hash", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv);
  const [tokenHash, otherHash] = [TOKEN, OTHER_TOKEN].map((token) => createHash("sha256").update(token).digest("hex"));
  site.store.set(`v1:ci:token:${tokenHash}`, { projectId: "10000", createdAt: NOW });
  site.store.set("v1:ci:project:10000", { tokenHash: "not a hash", createdAt: NOW });
  site.store.set(`v1:ci:token:${otherHash}`, { projectId: "10000", createdAt: "not a time" });

  expect(await site.ask(gateRequest({}, assessmentId, TOKEN))).toBe("unauthorized");
  expect(await site.ask(gateRequest({}, assessmentId, OTHER_TOKEN))).toBe("unauthorized");

  expect(site.logged).toEqual([
    { handler: "ciGate", output: "unauthorized", error: "TokenNotAcceptedError", reason: "UNREADABLE", record: "PROJECT", key: "v1:ci:project:10000" },
    { handler: "ciGate", output: "unauthorized", error: "TokenNotAcceptedError", reason: "UNREADABLE", record: "TOKEN" },
  ]);
  const written = JSON.stringify(site.logged);
  for (const secret of [TOKEN, OTHER_TOKEN, tokenHash, otherHash]) {
    expect(written).not.toContain(secret);
  }
});

// The token and its hash are never in the log.
test("no log line holds a token or its hash", async () => {
  const site = siteWithStore();
  const assessmentId = await importedSample(site.kv);
  await createToken(site.kv, "10000", TOKEN, NOW);
  const hashes = [TOKEN, OTHER_TOKEN].map((token) => createHash("sha256").update(token).digest("hex"));

  await site.ask(gateRequest({}, assessmentId, OTHER_TOKEN));
  await site.ask(gateRequest({ method: "POST" }, assessmentId));
  await site.ask(gateRequest({ queryParameters: {} }, assessmentId));
  await site.ask(gateRequest({}, UNKNOWN_ASSESSMENT));

  const written = JSON.stringify(site.logged);
  expect(site.logged).toHaveLength(4);
  for (const secret of [TOKEN, OTHER_TOKEN, ...hashes]) {
    expect(written).not.toContain(secret);
  }
});
