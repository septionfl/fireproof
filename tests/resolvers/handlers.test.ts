import { NeedsAuthenticationError } from "@forge/api";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";

import type { JiraClient, Permission, RequestJira } from "../../src/adapters/jira";
import { JiraError, createJiraClient } from "../../src/adapters/jira";
import type { KvLike } from "../../src/adapters/kv-types";
import { StoredValueError, openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { CI_ACTOR_ID } from "../../src/app/ci-actor";
import { ConcurrencyError, ImmutableRecordError, UnstorableValueError, type Repository } from "../../src/app/repository";
import type { Remediation } from "../../src/app/types";
import { hashJson } from "../../src/engine/canonical";
import { HANDLERS, issueFinding, type HandlerDeps, type HandlerName, type RequestLike } from "../../src/resolvers/handlers";
import type { Result } from "../../src/resolvers/result";
import { CASE_T } from "../../src/sample/case-t";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import { ciDeps } from "../helpers/ci-deps";
import { DOSAGE, SYNTHETIC, checkSeed, mapping, medicationRequest, syntheticPair } from "../helpers/bundles";
import { fakeJira, type FakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook, observedKv } from "../helpers/observed-kv";

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];
const BROWSE_ONLY: Permission[] = ["BROWSE_PROJECTS"];
const NOT_AN_ADMIN: Permission[] = ["BROWSE_PROJECTS", "CREATE_ISSUES"];

const SAMPLE_SUMMARY = { STILL_VALID: 3, NEEDS_ACTION: 3, NEEDS_CONTEXT: 1, EXCLUDED: 0 };

// The texts that a user can be shown. Error mapping.
const NO_PROJECT = "Open ContextGuard from a Jira project.";
const TOO_LARGE_TO_IMPORT = "Too large to import. The limit is 400 KB.";
const TOO_LARGE_TO_CHECK = "Too large. The limit is 100 KB.";
const SAVED_AT_THE_SAME_TIME = "Another change was saved at the same time. Refresh and try again.";
const RECORD_DOES_NOT_MATCH = "A saved record does not match what was expected. Refresh and try again.";
const STORED_DATA_UNREADABLE = "Stored data could not be read. A project admin can reset the demo data in Settings.";
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";
// A zod message and the message of JSON.parse can quote the input (AUD-15).
const INPUT_FAILED = "The input failed validation.";
const NOT_FOUND = "This item could not be found.";
// The artifact of case-t as the sample stores it.
const STORED_CASE_T = hashJson(CASE_T.artifactMissing);

// One Jira site in a test: one KVS for all its projects, and a clock that the test can move.
type Site = { kv: KvLike; setNow: (now: string) => void; as: (permissions: Permission[], jira?: JiraClient) => HandlerDeps };

function site(): Site {
  const kv = fakeKv();
  const newGeneration = seqGen();
  let now = "2026-12-11T03:00:00.000Z";
  return {
    kv,
    setNow: (next) => {
      now = next;
    },
    as: (permissions, jira = fakeJira({ permissions }).client) => ({
      repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
      resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
      jira,
      now: () => now,
      newKey: () => "000000000000",
      ci: ciDeps(kv),
    }),
  };
}

function request(payload: unknown, projectId = "10000", accountId = "synthetic-account-1"): RequestLike {
  return { payload, context: { accountId, extension: { project: { id: projectId } } } };
}

function failure(code: string, message: string): Result<never> {
  return { ok: false, error: { code, message } } as Result<never>;
}

function repoOf(kv: KvLike, projectId = "10000"): Promise<Repository> {
  return openKvsRepository(kv, projectId, seqGen());
}

type Sample = { assessmentId: string; findingOf: (artifactName: string) => string };

async function loadedSample(at: Site): Promise<Sample> {
  expect(await HANDLERS.loadSample(at.as(ADMIN), request({}))).toMatchObject({ ok: true, data: { created: true } });
  const assessment = (await (await repoOf(at.kv)).listAssessments()).at(0);
  if (assessment === undefined) {
    throw new Error("the sample was not stored");
  }
  const findingOf = (artifactName: string): string => {
    const found = assessment.mappings.find((candidate) => candidate.artifactName === artifactName);
    if (found === undefined) {
      throw new Error(`there is no mapping for ${artifactName}`);
    }
    return found.findingId;
  };
  return { assessmentId: assessment.id, findingOf };
}

let logged: unknown[][] = [];

beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    logged.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// SEC01: a project reads its own data only, also when the caller may browse both projects.
test("finding from another project is not found", async () => {
  const at = site();
  const { assessmentId, findingOf } = await loadedSample(at);

  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t") }, "20000"))).toEqual(failure("NOT_FOUND", NOT_FOUND));
  expect(await HANDLERS.getAssessment(at.as(BROWSE_ONLY), request({ assessmentId }, "20000"))).toEqual(failure("NOT_FOUND", NOT_FOUND));
  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}, "20000"))).toEqual({ ok: true, data: [] });
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t") }))).toMatchObject({ ok: true });
});

// SEC03: what a client sends cannot say that evidence is trusted.
test("payload cannot carry trust", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const withTrust = { ...structuredClone(buildSampleBundle()), evidence: [{ ...checkSeed("plan-a", "SOURCE", SYNTHETIC, DOSAGE), trusted: true }] };

  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId: findingOf("case-t"), trusted: true }))).toEqual(failure("INPUT_INVALID", INPUT_FAILED));
  expect(await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: JSON.stringify(withTrust) }))).toEqual(
    failure("INPUT_INVALID", "The bundle is not valid at evidence.0."),
  );
  expect(await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: JSON.stringify(buildSampleBundle()), origin: "BUNDLED" }))).toEqual(
    failure("INPUT_INVALID", INPUT_FAILED),
  );
});

function nestedArray(levels: number): unknown {
  let value: unknown = 0;
  for (let level = 0; level < levels; level += 1) {
    value = [value];
  }
  return value;
}

// SEC04, with the guard for the number that JSON.parse reads as Infinity.
test.each([
  { name: "text that is no JSON", bundleJson: "{", message: INPUT_FAILED },
  { name: "400,001 characters", bundleJson: "x".repeat(400_001), message: TOO_LARGE_TO_IMPORT },
  // 300,000 bytes: within the size limit, and no bundle.
  { name: "a JSON text of 150,000 two-byte characters", bundleJson: JSON.stringify("é".repeat(150_000)), message: "The bundle is not valid." },
  {
    name: "an array that is nested 30 levels deep",
    bundleJson: JSON.stringify(nestedArray(30)),
    message: "The JSON is nested too deeply or has too many values (limit: 25 levels, 50,000 values).",
  },
  {
    name: "a StructureDefinition without a snapshot",
    bundleJson: JSON.stringify({
      name: "Synthetic without a snapshot",
      specPairs: [{ ...syntheticPair(), target: { structureDefinition: { ...syntheticV2, snapshot: undefined }, sourceUrl: "synthetic" } }],
      artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order" })] }],
      evidence: [],
      mappings: [mapping("x", SYNTHETIC, DOSAGE)],
    }),
    message: "StructureDefinition has no snapshot. Generate a snapshot (for example with SUSHI or the IG Publisher) before importing.",
  },
  {
    name: "a number that is too large to be one",
    bundleJson: '{"name":"Synthetic","specPairs":[],"artifacts":[{"name":"x","revisions":[{"resourceType":"MedicationRequest","doseQuantity":1e999}]}],"evidence":[],"mappings":[]}',
    message: "A number in the JSON is too large or not finite.",
  },
])("oversized or malformed bundle is rejected: $name", async ({ bundleJson, message }) => {
  const at = site();
  expect(await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson }))).toEqual(failure("INPUT_INVALID", message));
  expect(await (await repoOf(at.kv)).listAssessments()).toEqual([]);
});

test("non-admin cannot load or import", async () => {
  const at = site();
  const needsAdmin = failure("FORBIDDEN", "You need the ADMINISTER_PROJECTS permission in this project.");
  expect(await HANDLERS.loadSample(at.as(NOT_AN_ADMIN), request({}))).toEqual(needsAdmin);
  expect(await HANDLERS.importBundle(at.as(NOT_AN_ADMIN), request({ bundleJson: JSON.stringify(buildSampleBundle()) }))).toEqual(needsAdmin);
  expect(await HANDLERS.resetDemo(at.as(NOT_AN_ADMIN), request({ confirm: true }))).toEqual(needsAdmin);
  expect(await (await repoOf(at.kv)).listAssessments()).toEqual([]);
});

test("a caller without any permission in the project cannot read", async () => {
  const at = site();
  const { assessmentId } = await loadedSample(at);
  const needsBrowse = failure("FORBIDDEN", "You need the BROWSE_PROJECTS permission in this project.");
  expect(await HANDLERS.listAssessments(at.as([]), request({}))).toEqual(needsBrowse);
  expect(await HANDLERS.getAssessment(at.as([]), request({ assessmentId }))).toEqual(needsBrowse);
});

test.each<{ name: string; context: RequestLike["context"] }>([
  { name: "no context at all", context: {} },
  { name: "no project", context: { accountId: "synthetic-account-1", extension: {} } },
  { name: "no account", context: { extension: { project: { id: "10000" } } } },
  { name: "an empty account id", context: { accountId: "", extension: { project: { id: "10000" } } } },
  { name: "the account id of the actor of the CI pipeline", context: { accountId: CI_ACTOR_ID, extension: { project: { id: "10000" } } } },
  { name: "a project id that is no number", context: { accountId: "synthetic-account-1", extension: { project: { id: "10 OR 1" } } } },
])("missing project context: $name", async ({ context }) => {
  const at = site();
  const jira = fakeJira({ permissions: ADMIN });
  expect(await HANDLERS.loadSample(at.as(ADMIN, jira.client), { payload: {}, context })).toEqual(failure("FORBIDDEN", NO_PROJECT));
  // Jira is not asked about a project that the context does not name.
  expect(jira.calls).toEqual([]);
});

// K7: the history and the check runs name the CI pipeline by its actor, so no user
// acts with that account id, and what a user writes is never shown as the pipeline.
test("a Run check whose context has the account id of the actor of the CI pipeline is refused, and writes nothing", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("case-t");
  const before = await HANDLERS.getFinding(at.as(ADMIN), request({ findingId }));

  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId }, "10000", CI_ACTOR_ID))).toEqual(failure("FORBIDDEN", NO_PROJECT));
  expect(await HANDLERS.getFinding(at.as(ADMIN), request({ findingId }))).toEqual(before);
});

// IMP-10
test("browse-only user cannot run checks", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);

  expect(await HANDLERS.runCheck(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t") }))).toEqual(
    failure("FORBIDDEN", "You need the ADMINISTER_PROJECTS permission in this project."),
  );
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t") }))).toMatchObject({
    ok: true,
    data: { canEdit: false, canCreateWorkItem: false },
  });
  expect(await HANDLERS.getFinding(at.as(NOT_AN_ADMIN), request({ findingId: findingOf("case-t") }))).toMatchObject({
    ok: true,
    data: { canEdit: false, canCreateWorkItem: true },
  });
  expect(await HANDLERS.getFinding(at.as(ADMIN), request({ findingId: findingOf("case-t") }))).toMatchObject({
    ok: true,
    data: { canEdit: true, canCreateWorkItem: true },
  });
});

test("sample round trip", async () => {
  const at = site();
  const { assessmentId, findingOf } = await loadedSample(at);

  expect(await HANDLERS.getAssessment(at.as(BROWSE_ONLY), request({ assessmentId }))).toMatchObject({
    ok: true,
    data: {
      assessment: { id: assessmentId, name: "Meridian sample migration", origin: "BUNDLED" },
      summary: SAMPLE_SUMMARY,
      // Jira is asked, and it shows no work item.
      jiraDoneNotVerified: 0,
      findings: [
        { id: findingOf("plan-a"), artifactName: "plan-a", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET", basis: "SERVER_CHECK", stale: false, workItem: "NONE" },
        { artifactName: "order-b", verdict: "RETAINED" },
        { artifactName: "plan-c", verdict: "VERIFIED" },
        { artifactName: "order-d", verdict: "CONFLICT" },
        { artifactName: "order-e", verdict: "REVALIDATE" },
        { artifactName: "integration-f", verdict: "UNKNOWN" },
        {
          id: findingOf("case-t"),
          artifactName: "case-t",
          elementId: "MedicationRequest.dosageInstruction",
          verdict: "REVALIDATE",
          reasonCode: "EVIDENCE_INSUFFICIENT",
          basis: "SIMULATED",
          explanation:
            "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened. Based on simulated evidence included with the demo data.",
          stale: false,
          workItem: "NONE",
        },
      ],
    },
  });
  const specs = [
    { profileCanonical: "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest", sourceVersion: "3.1.1", targetVersion: "6.1.0", label: "PUBLISHED" },
    { profileCanonical: SYNTHETIC, sourceVersion: "1.0.0", targetVersion: "2.0.0", label: "SYNTHETIC" },
  ];
  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toEqual({
    ok: true,
    // An item of the list has no summary.
    data: [{ id: assessmentId, name: "Meridian sample migration", origin: "BUNDLED", createdAt: "2026-12-11T03:00:00.000Z", specs }],
  });
  // The sample is loaded once: the second call finds it.
  expect(await HANDLERS.loadSample(at.as(ADMIN), request({}))).toEqual({ ok: true, data: { assessmentId, created: false } });
});

// The list reads the records of the assessments and the specs that name their
// versions. It evaluates no finding, so it reads no finding, no evidence, no artifact and no run.
test("listAssessments reads no finding, no evidence, no artifact and no check run", async () => {
  const at = site();
  await loadedSample(at);
  const watching = observedKv(at.kv);
  const deps = { ...at.as(BROWSE_ONLY), repoFor: (projectId: string) => openKvsRepository(watching.kv, projectId, seqGen()) };

  expect(await HANDLERS.listAssessments(deps, request({}))).toMatchObject({ ok: true, data: [{ name: "Meridian sample migration" }] });

  expect(watching.gets.filter((key) => /:(finding|evidence|artifact|checkruns|log:findings|log:evidence):/.test(key))).toEqual([]);
  expect(watching.gets.some((key) => key.includes(":assessment:"))).toBe(true);
  expect(watching.sets).toEqual([]);
});

function tighteningBundle(name: string): string {
  return JSON.stringify({
    name,
    specPairs: [{ synthetic: true, source: { structureDefinition: syntheticV1, sourceUrl: "synthetic" }, target: { structureDefinition: syntheticV2, sourceUrl: "synthetic" } }],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] })] }],
    evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE)],
    mappings: [mapping("x", SYNTHETIC, DOSAGE)],
  });
}

// An import through the handler is always a custom one. The list is
// in the order of createdAt, newest first, whatever the order of the log is.
test("an imported bundle is a custom assessment, and the list has the newest assessment first", async () => {
  const at = site();
  at.setNow("2026-12-11T05:00:00.000Z");
  expect(await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle("Synthetic tightening later") }))).toMatchObject({
    ok: true,
    data: { created: true },
  });
  at.setNow("2026-12-11T04:00:00.000Z");
  await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle("Synthetic tightening earlier") }));
  at.setNow("2026-12-11T06:00:00.000Z");
  await loadedSample(at);

  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toMatchObject({
    ok: true,
    data: [
      { name: "Meridian sample migration", origin: "BUNDLED", createdAt: "2026-12-11T06:00:00.000Z" },
      { name: "Synthetic tightening later", origin: "CUSTOM", createdAt: "2026-12-11T05:00:00.000Z", specs: [{ label: "CUSTOM" }] },
      { name: "Synthetic tightening earlier", origin: "CUSTOM", createdAt: "2026-12-11T04:00:00.000Z" },
    ],
  });
});

const WORK_ITEM: Remediation = {
  state: "CREATED",
  correlationKey: "0123456789ab",
  issueId: "10007",
  issueKey: "MHI-7",
  createdAt: "2026-12-11T03:30:00.000Z",
  forArtifactHash: hashJson(CASE_T.artifactMissing),
};

async function withRemediation(at: Site, findingId: string, remediation: Remediation): Promise<void> {
  const repo = await repoOf(at.kv);
  const stored = await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error(`there is no finding ${findingId}`);
  }
  await repo.putFinding({ ...stored, remediation }, stored.revision);
}

// Plan refinement 31: a work item may be one that the caller cannot see in Jira, so its key leaves
// the server only when Jira showed the issue to this caller. The Jira of this test shows none.
test("issue keys never leak", async () => {
  const at = site();
  const { assessmentId, findingOf } = await loadedSample(at);
  await withRemediation(at, findingOf("case-t"), WORK_ITEM);

  const page = await HANDLERS.getAssessment(at.as(ADMIN), request({ assessmentId }));
  const view = await HANDLERS.getFinding(at.as(ADMIN), request({ findingId: findingOf("case-t") }));
  const list = await HANDLERS.listAssessments(at.as(ADMIN), request({}));

  expect(view).toMatchObject({ ok: true, data: { row: { id: findingOf("case-t"), workItem: "UNAVAILABLE" } } });
  expect(page).toMatchObject({ ok: true, data: { findings: [{}, {}, {}, {}, {}, {}, { artifactName: "case-t", workItem: "UNAVAILABLE" }] } });
  for (const response of [page, view, list]) {
    expect(JSON.stringify(response)).not.toContain("MHI-7");
    expect(JSON.stringify(response)).not.toContain("10007");
    expect(JSON.stringify(response)).not.toContain("0123456789ab");
  }
});

// The reset writes the new generation and does not read the old one.
// It takes { confirm: true } and nothing else.
test("resetDemo starts a fresh dataset", async () => {
  const at = site();
  const { assessmentId } = await loadedSample(at);

  expect(await HANDLERS.resetDemo(at.as(ADMIN), request({ confirm: true }))).toEqual({ ok: true, data: { reset: true } });

  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toEqual({ ok: true, data: [] });
  expect(await HANDLERS.getAssessment(at.as(BROWSE_ONLY), request({ assessmentId }))).toEqual(failure("NOT_FOUND", NOT_FOUND));
  expect(await HANDLERS.loadSample(at.as(ADMIN), request({}))).toEqual({ ok: true, data: { assessmentId, created: true } });
});

test("resetDemo works when the stored generation cannot be read, and leaves another project as it was", async () => {
  const at = site();
  await loadedSample(at);
  expect(await HANDLERS.loadSample(at.as(ADMIN), request({}, "20000"))).toMatchObject({ ok: true });
  await at.kv.set("v1:p:10000:generation", 7);
  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toEqual(failure("UPSTREAM", STORED_DATA_UNREADABLE));

  expect(await HANDLERS.resetDemo(at.as(ADMIN), request({ confirm: true }))).toEqual({ ok: true, data: { reset: true } });

  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toEqual({ ok: true, data: [] });
  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}, "20000"))).toMatchObject({ ok: true, data: [{ name: "Meridian sample migration" }] });
});

// A reset that was not confirmed resets nothing. The generation key of the project
// was never written, and it stays so.
test.each([
  { name: "false", payload: false },
  { name: "an empty object", payload: {} },
  { name: "a confirmation that is not true", payload: { confirm: "yes" } },
  { name: "a confirmation that is false", payload: { confirm: false } },
])("resetDemo refuses $name, and writes no generation", async ({ payload }) => {
  const at = site();
  const { assessmentId } = await loadedSample(at);

  expect(await HANDLERS.resetDemo(at.as(ADMIN), request(payload))).toEqual(failure("INPUT_INVALID", INPUT_FAILED));

  expect(await at.kv.get("v1:p:10000:generation")).toBeUndefined();
  expect((await (await repoOf(at.kv)).listAssessments()).map((assessment) => assessment.id)).toEqual([assessmentId]);
});

// A text that the user is shown holds no value of the input. The two canonicals are
// markers that must not appear in it.
test("an import whose source and target are two profiles is refused with a text and a log line that quote neither canonical", async () => {
  const at = site();
  const source = "https://example.invalid/review-source";
  const target = "https://example.invalid/review-target";
  const bundle = {
    name: "Synthetic two profiles",
    specPairs: [
      {
        synthetic: true,
        source: { structureDefinition: { ...syntheticV1, url: source }, sourceUrl: "synthetic" },
        target: { structureDefinition: { ...syntheticV2, url: target }, sourceUrl: "synthetic" },
      },
    ],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [],
    mappings: [mapping("x", source, DOSAGE)],
  };

  const answer = await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: JSON.stringify(bundle) }));

  expect(answer).toEqual(failure("INPUT_INVALID", "Source and target profiles differ."));
  expect(logged).toEqual([[JSON.stringify({ handler: "importBundle", code: "INPUT_INVALID", error: "InputError" })]]);
  expect(JSON.stringify([answer, logged])).not.toContain("review-source");
  expect(JSON.stringify([answer, logged])).not.toContain("review-target");
});

const RESET_BY_ANOTHER_ADMIN = request({ confirm: true }, "10000", "synthetic-account-2");

// A write operation reads the generation key again after its last write, and answers
// CONFLICT when the project was reset since the operation began. This is one request of an admin:
// every write of it waits until the resetDemo of another admin, which begins at its first write,
// has finished.
function heldAtItsFirstWrite(at: Site): { deps: HandlerDeps; resets: Promise<Result<unknown>>[] } {
  const resets: Promise<Result<unknown>>[] = [];
  const held = kvWithSetHook(at.kv, async () => {
    if (resets.length === 0) {
      resets.push(HANDLERS.resetDemo(at.as(ADMIN), RESET_BY_ANOTHER_ADMIN));
    }
    await Promise.all(resets);
  });
  return { deps: { ...at.as(ADMIN), repoFor: (projectId) => openKvsRepository(held, projectId, seqGen()) }, resets };
}

const GENERATION_CONFLICT = { code: "CONFLICT", error: "ConcurrencyError", key: "v1:p:10000:generation" };

// The project is empty, request A is held before its first write, request B resets the project and
// finishes, and A goes on. What A wrote is in a generation that is not the project's any more, so A
// must not answer created: true.
test("loadSample answers CONFLICT when the project was reset before its first write", async () => {
  const at = site();
  const held = heldAtItsFirstWrite(at);

  const answer = await HANDLERS.loadSample(held.deps, request({}));

  expect(await Promise.all(held.resets)).toEqual([{ ok: true, data: { reset: true } }]);
  expect(answer).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
  expect(logged).toEqual([[JSON.stringify({ handler: "loadSample", ...GENERATION_CONFLICT })]]);
  expect(await HANDLERS.listAssessments(at.as(BROWSE_ONLY), request({}))).toEqual({ ok: true, data: [] });
});

test("runCheck answers CONFLICT when the project was reset before its first write", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const held = heldAtItsFirstWrite(at);

  const answer = await HANDLERS.runCheck(held.deps, request({ findingId: findingOf("order-e") }));

  expect(await Promise.all(held.resets)).toEqual([{ ok: true, data: { reset: true } }]);
  expect(answer).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
  expect(logged).toEqual([[JSON.stringify({ handler: "runCheck", ...GENERATION_CONFLICT })]]);
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("order-e") }))).toEqual(failure("NOT_FOUND", NOT_FOUND));
});

// A sample that is stored is not written again, so this request writes nothing. The reset begins
// at its first read after the generation key.
test("loadSample of a stored sample answers CONFLICT when the project was reset while it was reading", async () => {
  const at = site();
  await loadedSample(at);
  const resets: Promise<Result<unknown>>[] = [];
  const heldAtItsFirstRead: KvLike = {
    ...at.kv,
    async get(key) {
      if (key !== "v1:p:10000:generation" && resets.length === 0) {
        resets.push(HANDLERS.resetDemo(at.as(ADMIN), RESET_BY_ANOTHER_ADMIN));
      }
      await Promise.all(resets);
      return at.kv.get(key);
    },
  };

  const answer = await HANDLERS.loadSample({ ...at.as(ADMIN), repoFor: (projectId) => openKvsRepository(heldAtItsFirstRead, projectId, seqGen()) }, request({}));

  expect(await Promise.all(resets)).toEqual([{ ok: true, data: { reset: true } }]);
  expect(answer).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
});

// Handler table: runCheck answers with the verdict and its reason.
// They are the ones that a later read finds.
test("runCheck answers with the verdict that is stored afterwards, for the current revision and for a new one", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("case-t");

  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId }))).toEqual({ ok: true, data: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" } });
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId }))).toMatchObject({
    ok: true,
    data: { row: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", basis: "SERVER_CHECK", stale: false } },
  });

  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash: STORED_CASE_T }))).toEqual({
    ok: true,
    data: { verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  });
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId }))).toMatchObject({
    ok: true,
    data: { row: { verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }, artifact: { hash: hashJson(CASE_T.artifactFixed), resource: CASE_T.artifactFixed } },
  });
});

test.each([
  { name: "text that is no JSON", revisionJson: "{", message: INPUT_FAILED },
  { name: "more than the envelope takes", revisionJson: "x".repeat(110_000), message: TOO_LARGE_TO_CHECK },
  { name: "a resource of another type", revisionJson: JSON.stringify({ resourceType: "Patient" }), message: "Revision must be a MedicationRequest resource." },
  {
    name: "a number that is too large to be one",
    revisionJson: '{"resourceType":"MedicationRequest","doseQuantity":1e999}',
    message: "A number in the JSON is too large or not finite.",
  },
])("runCheck refuses a revision that is $name", async ({ revisionJson, message }) => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId: findingOf("case-t"), revisionJson, expectedArtifactHash: STORED_CASE_T }))).toEqual(
    failure("INPUT_INVALID", message),
  );
  expect(await (await repoOf(at.kv)).listCheckRuns(findingOf("case-t"))).toEqual([]);
});

// A revision names the artifact that it replaces, which is the one of the view that
// opened the modal.
test.each([
  { name: "without the hash of the artifact that it replaces", payload: { revisionJson: JSON.stringify(CASE_T.artifactFixed) } },
  { name: "with a hash that is not one", payload: { revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash: "case-t" } },
  { name: "with a hash and no revision", payload: { expectedArtifactHash: STORED_CASE_T } },
])("runCheck refuses a call $name, and writes nothing", async ({ payload }) => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId: findingOf("case-t"), ...payload }))).toEqual(failure("INPUT_INVALID", INPUT_FAILED));
  expect(await (await repoOf(at.kv)).listCheckRuns(findingOf("case-t"))).toEqual([]);
});

// The artifact of the view that opened the modal was replaced since, by a pipeline
// or another tab. The revision is refused before the first write, with the stale revision message.
test("runCheck answers CONFLICT for a revision of an artifact that is no longer the active one, and writes nothing", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("case-t");
  const sent = { ...z.record(z.string(), z.unknown()).parse(CASE_T.artifactMissing), note: [{ text: "Synthetic note" }] };

  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId, revisionJson: JSON.stringify(sent), expectedArtifactHash: hashJson(CASE_T.artifactFixed) }))).toEqual(
    failure("CONFLICT", SAVED_AT_THE_SAME_TIME),
  );
  const repo = await repoOf(at.kv);
  expect(await repo.listCheckRuns(findingId)).toEqual([]);
  expect(await repo.getArtifact(hashJson(sent))).toBeUndefined();
  expect((await repo.getFinding(findingId))?.revision).toBe(1);
});

// The plan gives the form of both ids, and a payload is a strict object.
test.each<{ name: string; handler: HandlerName; payload: unknown }>([
  { name: "an assessment id of another form", handler: "getAssessment", payload: { assessmentId: "a_1" } },
  { name: "a finding id in the place of an assessment id", handler: "getAssessment", payload: { assessmentId: `f_${"0".repeat(32)}` } },
  { name: "a finding id with upper-case digits", handler: "getFinding", payload: { findingId: `f_${"A".repeat(32)}` } },
  { name: "no finding id", handler: "getFinding", payload: {} },
  { name: "a payload that is no object", handler: "getFinding", payload: "f_1" },
  { name: "no payload", handler: "listAssessments", payload: undefined },
  { name: "a property that the payload does not have", handler: "listAssessments", payload: { projectId: "20000" } },
  { name: "a property that the payload does not have", handler: "loadSample", payload: { origin: "CUSTOM" } },
  { name: "a property that the payload does not have", handler: "resetDemo", payload: { confirm: true, projectId: "20000" } },
  { name: "a bundle that is no text", handler: "importBundle", payload: { bundleJson: { name: "Synthetic" } } },
  { name: "more than its envelope takes", handler: "getFinding", payload: { findingId: `f_${"0".repeat(32)}`, padding: "x".repeat(2_000) } },
  { name: "a confirmation that is no boolean", handler: "createRemediation", payload: { findingId: `f_${"0".repeat(32)}`, confirmCreateAnyway: "yes" } },
])("$handler refuses $name", async ({ handler, payload }) => {
  const at = site();
  await loadedSample(at);
  expect(await HANDLERS[handler](at.as(ADMIN), request(payload))).toEqual(failure("INPUT_INVALID", INPUT_FAILED));
});

test("an id of the right form that names nothing is not found", async () => {
  const at = site();
  await loadedSample(at);
  expect(await HANDLERS.getAssessment(at.as(BROWSE_ONLY), request({ assessmentId: `a_${"0".repeat(32)}` }))).toEqual(failure("NOT_FOUND", NOT_FOUND));
  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: `f_${"0".repeat(32)}` }))).toEqual(failure("NOT_FOUND", NOT_FOUND));
  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId: `f_${"0".repeat(32)}` }))).toEqual(failure("NOT_FOUND", NOT_FOUND));
});

// The finding of case-t after a check of its current revision, which has no
// dosage instruction, and one Jira for the calls of a test: it holds what was created in it.
type Conflict = { at: Site; jira: FakeJira; assessmentId: string; findingId: string };

async function conflictOfCaseT(): Promise<Conflict> {
  const at = site();
  const { assessmentId, findingOf } = await loadedSample(at);
  const findingId = findingOf("case-t");
  expect(await HANDLERS.runCheck(at.as(ADMIN), request({ findingId }))).toEqual({ ok: true, data: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" } });
  return { at, jira: fakeJira({ permissions: ADMIN }), assessmentId, findingId };
}

const TO_DO = { statusName: "To Do", category: "new" };
const DONE = { statusName: "Done", category: "done" };
// The fake gives the first issue of a test the id 10000 and the key MHI-1, and site() gives every
// work item the key 000000000000.
const FIRST_WORK_ITEM = { key: "MHI-1", status: TO_DO, forCurrentRevision: true };
const LABEL = "cg-000000000000";

const stillWaiting = (retryNotBefore: string): string => `ContextGuard is still waiting for Jira search to catch up. Check again after ${retryNotBefore}.`;
const notConfirmed = (retryNotBefore: string): string => `We could not confirm whether a work item was created. Check again after ${retryNotBefore}.`;

// The sample has seven findings, and the one of case-t is the last.
function rowsWithCaseT(row: object): object[] {
  return [{}, {}, {}, {}, {}, {}, { artifactName: "case-t", ...row }];
}

test("createRemediation needs BROWSE_PROJECTS and CREATE_ISSUES", async () => {
  const { at, findingId } = await conflictOfCaseT();
  const payload = { findingId, confirmCreateAnyway: true };

  expect(await HANDLERS.createRemediation(at.as(BROWSE_ONLY), request(payload))).toEqual(failure("FORBIDDEN", "You need the CREATE_ISSUES permission in this project."));
  expect(await HANDLERS.createRemediation(at.as(["CREATE_ISSUES"]), request(payload))).toEqual(
    failure("FORBIDDEN", "You need the BROWSE_PROJECTS permission in this project."),
  );

  // IMP-10 has the admin permission for what writes evidence. A work item needs these two.
  const withBoth = fakeJira({ permissions: NOT_AN_ADMIN });
  expect(await HANDLERS.createRemediation(at.as(NOT_AN_ADMIN, withBoth.client), request({ findingId }))).toEqual({ ok: true, data: { workItem: FIRST_WORK_ITEM } });
  expect(withBoth.calls).toEqual(["myPermissions 10000", "pickIssueTypeId 10000", "createIssue 10000", "getIssueStatus 10000"]);
});

// Whichever way the work item came to be known, the answer is what Jira shows this caller of
// it now, and never the stored reference.
test("createRemediation answers with the work item as the caller sees it: a new one, a stored one, and one that was found by its label", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const deps = at.as(ADMIN, jira.client);

  jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual(failure("CONFLICT", notConfirmed("2026-12-11T03:01:00.000Z")));

  at.setNow("2026-12-11T03:01:01.000Z");
  jira.setStatus("10000", "indeterminate");
  jira.calls.length = 0;
  const found = { key: "MHI-1", status: { statusName: "In Progress", category: "indeterminate" }, forCurrentRevision: true };
  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual({ ok: true, data: { workItem: found } });
  expect(jira.calls).toEqual(["myPermissions 10000", `findIssuesByLabel 10000 ${LABEL}`, "getIssueStatus 10000"]);

  jira.setStatus("10000", "done");
  jira.calls.length = 0;
  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual({ ok: true, data: { workItem: { ...found, status: DONE } } });
  expect(jira.calls).toEqual(["myPermissions 10000", "getIssueStatus 10000"]);
  expect(jira.created).toHaveLength(1);
});

// R08.
test("createRemediation gives a caller who cannot see the stored work item no key", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual({ ok: true, data: { workItem: FIRST_WORK_ITEM } });

  // Jira shows this caller no issue.
  const ofAnother = fakeJira({ permissions: NOT_AN_ADMIN });
  const response = await HANDLERS.createRemediation(at.as(NOT_AN_ADMIN, ofAnother.client), request({ findingId }, "10000", "synthetic-account-2"));

  expect(response).toEqual({ ok: true, data: { workItem: "UNAVAILABLE" } });
  expect(JSON.stringify(response)).not.toContain("MHI-1");
  expect(ofAnother.calls).toEqual(["myPermissions 10000", "getIssueStatus 10000"]);
  expect(ofAnother.created).toHaveLength(0);
});

test("createRemediation answers UNAVAILABLE when Jira cannot say what the status of the new work item is", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  jira.failNext("getIssueStatus", new JiraError(503, "Jira answered with status 503."));

  const response = await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));

  expect(response).toEqual({ ok: true, data: { workItem: "UNAVAILABLE" } });
  expect(jira.created).toHaveLength(1);
  expect(logged).toEqual([]);
});

test("createRemediation passes confirmCreateAnyway on", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const deps = at.as(ADMIN, jira.client);
  jira.failNext("createIssue", new JiraError(504, "synthetic gateway timeout"));
  await HANDLERS.createRemediation(deps, request({ findingId }));

  at.setNow("2026-12-11T03:01:01.000Z");
  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual(
    failure("CONFLICT", `No work item with label ${LABEL} was found. If you are sure none was created, choose Create anyway.`),
  );
  expect(jira.created).toHaveLength(0);
  expect(await HANDLERS.createRemediation(deps, request({ findingId, confirmCreateAnyway: true }))).toEqual({ ok: true, data: { workItem: FIRST_WORK_ITEM } });
});

// Handler, with the two outcomes of a create that is open are
// CONFLICT with their own texts, which name the label and never an issue. A
// ConcurrencyError keeps the text that the resolver has for it; its message is for the log.
test("uncertain and multiple-match outcomes map to CONFLICT", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const deps = at.as(ADMIN, jira.client);
  jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));

  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual(failure("CONFLICT", notConfirmed("2026-12-11T03:01:00.000Z")));
  expect(await HANDLERS.createRemediation(deps, request({ findingId }))).toEqual(failure("CONFLICT", stillWaiting("2026-12-11T03:01:00.000Z")));

  const [first] = jira.created;
  await jira.client.createIssue({ projectId: "10000", issueTypeId: "10005", summary: first.summary, description: { type: "doc", version: 1, content: [] }, labels: first.labels, binding: first.binding });
  at.setNow("2026-12-11T03:01:01.000Z");
  const multiple = await HANDLERS.createRemediation(deps, request({ findingId }));
  expect(multiple).toEqual(failure("CONFLICT", `More than one work item has label ${LABEL}. Delete the duplicates in Jira, then choose Check again.`));
  expect(JSON.stringify(multiple)).not.toContain("MHI-");

  expect(logged).toEqual([
    [JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "UncertainOutcomeError" })],
    [JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "UncertainOutcomeError" })],
    [JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "MultipleMatchesError" })],
  ]);
});

test("createRemediation while another create is under way is CONFLICT with the text of the resolver", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await withRemediation(at, findingId, { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-11T02:59:50.000Z", forArtifactHash: hashJson(CASE_T.artifactMissing) });

  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
  expect(jira.calls).toEqual(["myPermissions 10000"]);
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "ConcurrencyError", key: `finding:${findingId}` })]]);
});

test("createRemediation that Jira refuses is UPSTREAM, and leaves no work item", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  jira.failNext("createIssue", new JiraError(400, "Jira answered with status 400."));

  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual(failure("UPSTREAM", COULD_NOT_COMPLETE));
  expect(await HANDLERS.getFinding(at.as(ADMIN, jira.client), request({ findingId }))).toMatchObject({ ok: true, data: { row: { workItem: "NONE" } } });
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", code: "UPSTREAM", error: "JiraError" })]]);
});

test("createRemediation for a finding that needs no action is refused with the text of the plan", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const jira = fakeJira({ permissions: ADMIN });

  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId: findingOf("plan-a") }))).toEqual(
    failure("INPUT_INVALID", "Only findings that need action can get a work item."),
  );
  expect(jira.calls).toEqual(["myPermissions 10000"]);
});

// The work item was written into a generation that no later request reads.
test("createRemediation answers CONFLICT when the project was reset while Jira created the issue", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const resetting: JiraClient = {
    ...jira.client,
    async createIssue(input) {
      const issue = await jira.client.createIssue(input);
      expect(await HANDLERS.resetDemo(at.as(ADMIN), request({ confirm: true }))).toEqual({ ok: true, data: { reset: true } });
      return issue;
    },
  };

  expect(await HANDLERS.createRemediation(at.as(ADMIN, resetting), request({ findingId }))).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
  expect(await HANDLERS.listAssessments(at.as(ADMIN), request({}))).toEqual({ ok: true, data: [] });
});

// A path that ends well and writes nothing reads a work item too,
// and it may be one of a generation that no later request reads. The request has opened its
// repository, and so is bound to its generation, when another request resets the project and loads
// the sample again; the finding has the same id in both generations.
test.each<{ name: string; arrange: (conflict: Conflict) => Promise<void> }>([
  {
    name: "a work item that is stored",
    arrange: async ({ at, jira, findingId }) => {
      expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual({ ok: true, data: { workItem: FIRST_WORK_ITEM } });
    },
  },
  {
    name: "a work item that is found by its label",
    arrange: async ({ at, jira, findingId }) => {
      jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
      expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual(failure("CONFLICT", notConfirmed("2026-12-11T03:01:00.000Z")));
      at.setNow("2026-12-11T03:01:01.000Z");
    },
  },
])("createRemediation answers CONFLICT for $name when the project was reset and loaded again before the request read the finding", async ({ arrange }) => {
  const conflict = await conflictOfCaseT();
  const { at, jira, findingId } = conflict;
  await arrange(conflict);
  logged = [];
  const deps = at.as(ADMIN, jira.client);
  const ofTheOtherRequest: unknown[] = [];
  const resetAfterOpening: HandlerDeps = {
    ...deps,
    repoFor: async (projectId) => {
      const repo = await deps.repoFor(projectId);
      ofTheOtherRequest.push(await HANDLERS.resetDemo(at.as(ADMIN), request({ confirm: true })), await HANDLERS.loadSample(at.as(ADMIN), request({})));
      return repo;
    },
  };

  const response = await HANDLERS.createRemediation(resetAfterOpening, request({ findingId }));

  expect(ofTheOtherRequest).toMatchObject([
    { ok: true, data: { reset: true } },
    { ok: true, data: { created: true } },
  ]);
  expect(response).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "ConcurrencyError", key: "v1:p:10000:generation" })]]);
  // A request that begins now reads the generation that is active.
  expect(await HANDLERS.getFinding(deps, request({ findingId }))).toMatchObject({ ok: true, data: { row: { id: findingId, workItem: "NONE" } } });
  expect(jira.created).toHaveLength(1);
});

test("getFinding shows a visible work item", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
  jira.calls.length = 0;

  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY, jira.client), request({ findingId }))).toMatchObject({
    ok: true,
    data: { row: { verdict: "CONFLICT", workItem: FIRST_WORK_ITEM }, closedByCheckAfterWorkItem: false },
  });
  expect(jira.calls).toEqual(["myPermissions 10000", "getIssueStatus 10000"]);
});

test.each<{ name: string; arrange: (jira: FakeJira) => JiraClient }>([
  { name: "Jira shows the caller no such issue", arrange: () => fakeJira({ permissions: BROWSE_ONLY }).client },
  {
    name: "Jira fails",
    arrange: (jira) => {
      jira.failNext("getIssueStatus", new JiraError(503, "Jira answered with status 503."));
      return jira.client;
    },
  },
])("getFinding tolerates unavailable work item ($name)", async ({ arrange }) => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));

  const response = await HANDLERS.getFinding(at.as(BROWSE_ONLY, arrange(jira)), request({ findingId }));

  expect(response).toMatchObject({ ok: true, data: { row: { verdict: "CONFLICT", workItem: "UNAVAILABLE" } } });
  expect(JSON.stringify(response)).not.toContain("MHI-1");
  expect(logged).toEqual([]);
});

const PERMISSIONS_PATH = "/rest/api/3/mypermissions?projectId=10000&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS,CREATE_ISSUES";

// The client of the adapter over a transport that answers the permissions of the
// caller, and whatever else bodyOf has a body for, with 200. For any other request it rejects the
// promise, as fetch does when Jira cannot be reached.
function jiraThatAnswersOnly(
  permissions: Permission[],
  bodyOf: (path: string) => unknown = () => undefined,
  rejection: Error = new TypeError("fetch failed"),
): { client: JiraClient; paths: string[] } {
  const paths: string[] = [];
  const request: RequestJira = (path) => {
    paths.push(path);
    const body = path === PERMISSIONS_PATH ? { permissions: Object.fromEntries(permissions.map((permission) => [permission, { havePermission: true }])) } : bodyOf(path);
    return body === undefined ? Promise.reject(rejection) : Promise.resolve({ status: 200, json: () => Promise.resolve(body) });
  };
  return { client: createJiraClient(request), paths };
}

// What asUser().requestJira of @forge/api 8.6.0 rejects with when the user has not allowed
// access (out/api/fetch.js). Forge shows "Allow access" when this error leaves the resolver, so a
// handler is rejected with it, the same error, and makes no Result and no log line of it.
const NEEDS_ACCESS = new NeedsAuthenticationError("Authentication Required", "atlassian-token-service-key");

test.each<{ handler: HandlerName; payload: unknown }>([
  { handler: "loadSample", payload: {} },
  { handler: "importBundle", payload: { bundleJson: "{}" } },
  { handler: "listAssessments", payload: {} },
  { handler: "getAssessment", payload: { assessmentId: `a_${"0".repeat(32)}` } },
  { handler: "getFinding", payload: { findingId: `f_${"0".repeat(32)}` } },
  { handler: "runCheck", payload: { findingId: `f_${"0".repeat(32)}` } },
  { handler: "createRemediation", payload: { findingId: `f_${"0".repeat(32)}` } },
  { handler: "resetDemo", payload: { confirm: true } },
])("$handler is rejected with the error of Forge when the user has not allowed access", async ({ handler, payload }) => {
  const at = site();
  const unconsented = createJiraClient(() => Promise.reject(NEEDS_ACCESS));

  await expect(HANDLERS[handler](at.as([], unconsented), request(payload))).rejects.toBe(NEEDS_ACCESS);
  expect(logged).toEqual([]);
});

test("getFinding is rejected with the error of Forge when it meets the request for the status", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
  const unconsented = jiraThatAnswersOnly(BROWSE_ONLY, () => undefined, NEEDS_ACCESS);

  await expect(HANDLERS.getFinding(at.as(BROWSE_ONLY, unconsented.client), request({ findingId }))).rejects.toBe(NEEDS_ACCESS);
  expect(unconsented.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/issue/10000?fields=status"]);
  expect(logged).toEqual([]);
});

test("getAssessment is rejected with the error of Forge when it meets the search", async () => {
  const { at, assessmentId } = await conflictOfCaseT();
  const unconsented = jiraThatAnswersOnly(BROWSE_ONLY, () => undefined, NEEDS_ACCESS);

  await expect(HANDLERS.getAssessment(at.as(BROWSE_ONLY, unconsented.client), request({ assessmentId }))).rejects.toBe(NEEDS_ACCESS);
  expect(logged).toEqual([]);
});

// The request for the create was not answered by Jira, so the outcome is
// stored as open before the error leaves.
test("createRemediation is rejected with the error of Forge when it meets the create, and leaves the work item UNCERTAIN", async () => {
  const { at, findingId } = await conflictOfCaseT();
  const issueTypes = { total: 1, issueTypes: [{ id: "10005", name: "Task", subtask: false }] };
  const unconsented = jiraThatAnswersOnly(NOT_AN_ADMIN, (path) => (path === "/rest/api/3/issue/createmeta/10000/issuetypes" ? issueTypes : undefined), NEEDS_ACCESS);

  await expect(HANDLERS.createRemediation(at.as(NOT_AN_ADMIN, unconsented.client), request({ findingId }))).rejects.toBe(NEEDS_ACCESS);
  expect(unconsented.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/issue/createmeta/10000/issuetypes", "/rest/api/3/issue"]);
  expect((await (await repoOf(at.kv)).getFinding(findingId))?.remediation).toMatchObject({ state: "UNCERTAIN", correlationKey: "000000000000" });
  expect(logged).toEqual([]);
});

const GENERATION_KEY = "v1:p:10000:generation";
const THROTTLED = new Error("synthetic throttling of the KVS");

function holdsUncertain(value: unknown): boolean {
  return JSON.stringify(value).includes('"state":"UNCERTAIN"');
}

// The error that asks for access wins over what the storage does after it. The path
// claims no success, so it does not ask about the generation.
test("createRemediation is rejected with the error of Forge when the generation cannot be read after UNCERTAIN was stored", async () => {
  const { at, findingId } = await conflictOfCaseT();
  const issueTypes = { total: 1, issueTypes: [{ id: "10005", name: "Task", subtask: false }] };
  const unconsented = jiraThatAnswersOnly(NOT_AN_ADMIN, (path) => (path === "/rest/api/3/issue/createmeta/10000/issuetypes" ? issueTypes : undefined), NEEDS_ACCESS);
  let isUncertainStored = false;
  const throttled: KvLike = {
    get: (key) => (isUncertainStored && key === GENERATION_KEY ? Promise.reject(THROTTLED) : at.kv.get(key)),
    async set(key, value, opts) {
      await at.kv.set(key, value, opts);
      isUncertainStored = isUncertainStored || holdsUncertain(value);
    },
    delete: (key) => at.kv.delete(key),
  };
  const deps: HandlerDeps = { ...at.as(NOT_AN_ADMIN, unconsented.client), repoFor: (projectId) => openKvsRepository(throttled, projectId, seqGen()) };

  await expect(HANDLERS.createRemediation(deps, request({ findingId }))).rejects.toBe(NEEDS_ACCESS);

  expect(isUncertainStored).toBe(true);
  expect((await (await repoOf(at.kv)).getFinding(findingId))?.remediation).toMatchObject({ state: "UNCERTAIN", correlationKey: "000000000000" });
  expect(logged).toEqual([]);
});

// The write that fails is logged, once, with the name of its error and its key, and with no code:
// the caller is answered with no Result. PENDING_CREATE keeps the key of the try.
test("createRemediation is rejected with the error of Forge when UNCERTAIN cannot be stored, and logs the failure of the write", async () => {
  const { at, findingId } = await conflictOfCaseT();
  const issueTypes = { total: 1, issueTypes: [{ id: "10005", name: "Task", subtask: false }] };
  const unconsented = jiraThatAnswersOnly(NOT_AN_ADMIN, (path) => (path === "/rest/api/3/issue/createmeta/10000/issuetypes" ? issueTypes : undefined), NEEDS_ACCESS);
  const refused: string[] = [];
  const throttled: KvLike = {
    get: (key) => at.kv.get(key),
    set(key, value, opts) {
      if (holdsUncertain(value)) {
        refused.push(key);
        return Promise.reject(THROTTLED);
      }
      return at.kv.set(key, value, opts);
    },
    delete: (key) => at.kv.delete(key),
  };
  const deps: HandlerDeps = { ...at.as(NOT_AN_ADMIN, unconsented.client), repoFor: (projectId) => openKvsRepository(throttled, projectId, seqGen()) };

  await expect(HANDLERS.createRemediation(deps, request({ findingId }))).rejects.toBe(NEEDS_ACCESS);

  expect(unconsented.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/issue/createmeta/10000/issuetypes", "/rest/api/3/issue"]);
  expect(refused).toHaveLength(1);
  expect((await (await repoOf(at.kv)).getFinding(findingId))?.remediation).toMatchObject({ state: "PENDING_CREATE", correlationKey: "000000000000" });
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", error: "StorageError", key: refused.at(0) })]]);
});

// The first try made MHI-1 and was answered with 504, so the panel shows a recovery.
// Another tab then resets the project and loads the sample, both to their end. "Check again" of the
// first tab asks with recoverOnly for a finding that has the same id and no work item: nothing is
// created.
test("createRemediation with recoverOnly creates no issue for a finding whose work item a reset took away, and answers CONFLICT", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toEqual(failure("CONFLICT", notConfirmed("2026-12-11T03:01:00.000Z")));
  expect(await HANDLERS.getFinding(at.as(ADMIN, jira.client), request({ findingId }))).toMatchObject({ ok: true, data: { recovery: { state: "UNCERTAIN" } } });

  expect(await HANDLERS.resetDemo(at.as(ADMIN), request({ confirm: true }))).toEqual({ ok: true, data: { reset: true } });
  expect(await HANDLERS.loadSample(at.as(ADMIN), request({}))).toMatchObject({ ok: true, data: { created: true } });
  at.setNow("2026-12-11T03:01:01.000Z");
  jira.calls.length = 0;
  logged = [];

  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId, recoverOnly: true }))).toEqual(failure("CONFLICT", SAVED_AT_THE_SAME_TIME));

  expect(jira.calls).toEqual(["myPermissions 10000"]);
  expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "ConcurrencyError", key: `finding:${findingId}` })]]);
  expect(await HANDLERS.getFinding(at.as(ADMIN, jira.client), request({ findingId }))).toMatchObject({ ok: true, data: { row: { id: findingId, workItem: "NONE" } } });
});

// Handler: what a view shows of the finding does not depend on Jira.
test("getFinding gives the finding, with its work item UNAVAILABLE and no key, when Jira does not answer the request for the status", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
  const unreachable = jiraThatAnswersOnly(BROWSE_ONLY);

  const response = await HANDLERS.getFinding(at.as(BROWSE_ONLY, unreachable.client), request({ findingId }));

  expect(response).toMatchObject({ ok: true, data: { row: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", workItem: "UNAVAILABLE" }, closedByCheckAfterWorkItem: false } });
  expect(JSON.stringify(response)).not.toContain("MHI-1");
  expect(unreachable.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/issue/10000?fields=status"]);
  expect(logged).toEqual([]);
});

test("getAssessment gives the page, with its work items and the Done number UNAVAILABLE and no key, when Jira does not answer the search", async () => {
  const { at, jira, assessmentId, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
  jira.setStatus("10000", "done");
  const unreachable = jiraThatAnswersOnly(BROWSE_ONLY);

  const response = await HANDLERS.getAssessment(at.as(BROWSE_ONLY, unreachable.client), request({ assessmentId }));

  expect(response).toMatchObject({
    ok: true,
    data: { summary: SAMPLE_SUMMARY, jiraDoneNotVerified: "UNAVAILABLE", findings: rowsWithCaseT({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", workItem: "UNAVAILABLE" }) },
  });
  expect(JSON.stringify(response)).not.toContain("MHI-1");
  expect(unreachable.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/search/jql"]);
  expect(logged).toEqual([]);
});

// A create that Jira did not answer may have made an issue, so it is no refusal.
test("createRemediation leaves the work item UNCERTAIN when Jira does not answer the create", async () => {
  const { at, findingId } = await conflictOfCaseT();
  const issueTypes = { total: 1, issueTypes: [{ id: "10005", name: "Task", subtask: false }] };
  const unreachable = jiraThatAnswersOnly(NOT_AN_ADMIN, (path) => (path === "/rest/api/3/issue/createmeta/10000/issuetypes" ? issueTypes : undefined));

  const response = await HANDLERS.createRemediation(at.as(NOT_AN_ADMIN, unreachable.client), request({ findingId }));

  expect(response).toEqual(failure("CONFLICT", notConfirmed("2026-12-11T03:01:00.000Z")));
  expect(unreachable.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/issue/createmeta/10000/issuetypes", "/rest/api/3/issue"]);
  expect((await (await repoOf(at.kv)).getFinding(findingId))?.remediation).toEqual({
    state: "UNCERTAIN",
    correlationKey: "000000000000",
    since: "2026-12-11T03:00:00.000Z",
    retryNotBefore: "2026-12-11T03:01:00.000Z",
    forArtifactHash: hashJson(CASE_T.artifactMissing),
  });
  expect(logged).toEqual([[JSON.stringify({ handler: "createRemediation", code: "CONFLICT", error: "UncertainOutcomeError" })]]);
});

// Done in Jira is not a verdict. The number is of the findings that still need
// action while Jira shows their work item as done.
test("getAssessment counts Done not verified", async () => {
  const { at, jira, assessmentId, findingId } = await conflictOfCaseT();
  const deps = at.as(ADMIN, jira.client);
  await HANDLERS.createRemediation(deps, request({ findingId }));

  const open = await HANDLERS.getAssessment(deps, request({ assessmentId }));
  expect(open).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 0, findings: rowsWithCaseT({ verdict: "CONFLICT", workItem: FIRST_WORK_ITEM }) } });

  jira.setStatus("10000", "done");
  jira.calls.length = 0;
  const done = await HANDLERS.getAssessment(deps, request({ assessmentId }));
  expect(done).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 1, findings: rowsWithCaseT({ verdict: "CONFLICT", workItem: { ...FIRST_WORK_ITEM, status: DONE } }) } });
  expect(jira.calls).toEqual(["myPermissions 10000", "listRemediationIssues 10000"]);

  jira.failNext("listRemediationIssues", new JiraError(503, "Jira answered with status 503."));
  const withoutJira = await HANDLERS.getAssessment(deps, request({ assessmentId }));
  expect(withoutJira).toMatchObject({ ok: true, data: { summary: { NEEDS_ACTION: 3 }, jiraDoneNotVerified: "UNAVAILABLE", findings: rowsWithCaseT({ verdict: "CONFLICT", workItem: "UNAVAILABLE" }) } });
  expect(JSON.stringify(withoutJira)).not.toContain("MHI-1");
  expect(logged).toEqual([]);

  // G03, step 5 of the loop: the passing check resolves the finding, so nothing is left to count.
  expect(await HANDLERS.runCheck(deps, request({ findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash: STORED_CASE_T }))).toMatchObject({
    ok: true,
    data: { verdict: "VERIFIED" },
  });
  const verified = await HANDLERS.getAssessment(deps, request({ assessmentId }));
  expect(verified).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 0, findings: rowsWithCaseT({ verdict: "VERIFIED", workItem: { key: "MHI-1", status: DONE, forCurrentRevision: false } }) } });
});

// A work item for an earlier revision of the artifact is shown as that,
// and is not counted, also when the finding still needs action.
test("a done work item for an earlier artifact revision is not counted", async () => {
  const { at, jira, assessmentId, findingId } = await conflictOfCaseT();
  const deps = at.as(ADMIN, jira.client);
  await HANDLERS.createRemediation(deps, request({ findingId }));
  jira.setStatus("10000", "done");
  const secondDraft = medicationRequest({ intent: "order", note: [{ text: "Synthetic: second draft" }] });
  expect(await HANDLERS.runCheck(deps, request({ findingId, revisionJson: JSON.stringify(secondDraft), expectedArtifactHash: STORED_CASE_T }))).toMatchObject({
    ok: true,
    data: { verdict: "CONFLICT" },
  });

  const page = await HANDLERS.getAssessment(deps, request({ assessmentId }));

  expect(page).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 0, findings: rowsWithCaseT({ verdict: "CONFLICT", workItem: { key: "MHI-1", status: DONE, forCurrentRevision: false } }) } });
  expect(await HANDLERS.getFinding(deps, request({ findingId }))).toMatchObject({ ok: true, data: { row: { workItem: { key: "MHI-1", forCurrentRevision: false } } } });
});

// Check again sends what Create sends, so it is offered only for a work item whose
// outcome is open, where the call looks for the issue first. The screen offers it for a view that
// has a recovery, so the view has one for the two open states and for no other.
const ViewWithRecovery = z.looseObject({
  recovery: z.strictObject({ state: z.enum(["PENDING_CREATE", "UNCERTAIN"]), label: z.string(), retryNotBefore: z.string() }).optional(),
});

test.each<{ name: string; arrange: (conflict: Conflict) => Promise<void>; workItem: unknown; hasRecovery: boolean }>([
  { name: "a finding with no work item", arrange: () => Promise.resolve(), workItem: "NONE", hasRecovery: false },
  {
    name: "a create that is under way",
    arrange: ({ at, findingId }) =>
      withRemediation(at, findingId, { state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: "2026-12-11T02:59:59.000Z", forArtifactHash: hashJson(CASE_T.artifactMissing) }),
    workItem: "PENDING",
    hasRecovery: true,
  },
  {
    name: "a work item whose outcome is not known",
    arrange: async ({ at, jira, findingId }) => {
      jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
      await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
    },
    workItem: "UNCERTAIN",
    hasRecovery: true,
  },
  {
    name: "a created work item",
    arrange: async ({ at, jira, findingId }) => {
      await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
    },
    workItem: FIRST_WORK_ITEM,
    hasRecovery: false,
  },
])("the view of $name has a recovery to check again with: $hasRecovery", async ({ arrange, workItem, hasRecovery }) => {
  const conflict = await conflictOfCaseT();
  const { at, jira, findingId } = conflict;
  await arrange(conflict);

  const view = await HANDLERS.getFinding(at.as(ADMIN, jira.client), request({ findingId }));

  if (!view.ok) {
    throw new Error(`getFinding failed: ${view.error.code}`);
  }
  expect(view.data).toMatchObject({ row: { workItem } });
  expect(ViewWithRecovery.parse(view.data).recovery !== undefined).toBe(hasRecovery);
});

// An issue as a create of the work item of case-t makes it, with the key that site() gives.
async function issueBoundToCaseT(jira: FakeJira, findingId: string): Promise<void> {
  await jira.client.createIssue({
    projectId: "10000",
    issueTypeId: "10005",
    summary: "Resolve dosageInstruction conflict in case-t",
    description: { type: "doc", version: 1, content: [] },
    labels: ["contextguard", LABEL],
    binding: { findingId, correlationKey: "000000000000", artifactHash: hashJson(CASE_T.artifactMissing) },
  });
}

// R11. Two issues are bound to a work item whose outcome is open as they are
// to a created one, and the next Check again would end in "More than one work item", so the page
// says so. A create that is still taken to be under way (for 60 seconds) is not
// looked for. The page reads only: what is stored stays as it is.
test.each<{ name: string; arrange: (conflict: Conflict) => Promise<void>; state: string; workItem: string }>([
  {
    name: "a created work item",
    arrange: async ({ at, jira, findingId }) => {
      await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
      await issueBoundToCaseT(jira, findingId);
    },
    state: "CREATED",
    workItem: "DUPLICATE",
  },
  {
    name: "a work item whose outcome is not known",
    arrange: async ({ at, jira, findingId }) => {
      jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
      await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
      await issueBoundToCaseT(jira, findingId);
    },
    state: "UNCERTAIN",
    workItem: "DUPLICATE",
  },
  {
    name: "a create that began 60 seconds ago",
    arrange: async ({ at, jira, findingId }) => {
      await withRemediation(at, findingId, { state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: "2026-12-11T02:59:00.000Z", forArtifactHash: hashJson(CASE_T.artifactMissing) });
      await issueBoundToCaseT(jira, findingId);
      await issueBoundToCaseT(jira, findingId);
    },
    state: "PENDING_CREATE",
    workItem: "DUPLICATE",
  },
  {
    name: "a create that began a millisecond less than 60 seconds ago",
    arrange: async ({ at, jira, findingId }) => {
      await withRemediation(at, findingId, { state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: "2026-12-11T02:59:00.001Z", forArtifactHash: hashJson(CASE_T.artifactMissing) });
      await issueBoundToCaseT(jira, findingId);
      await issueBoundToCaseT(jira, findingId);
    },
    state: "PENDING_CREATE",
    workItem: "PENDING",
  },
])("two issues with the label and the binding of $name make it $workItem, and are not counted and not linked", async ({ arrange, state, workItem }) => {
  const conflict = await conflictOfCaseT();
  const { at, jira, assessmentId, findingId } = conflict;
  await arrange(conflict);
  expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1", "MHI-2"]);
  jira.setStatus("10000", "done");
  jira.setStatus("10001", "done");
  const stored = await (await repoOf(at.kv)).getFinding(findingId);
  expect(stored?.remediation?.state).toBe(state);

  const page = await HANDLERS.getAssessment(at.as(ADMIN, jira.client), request({ assessmentId }));

  expect(page).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 0, findings: rowsWithCaseT({ verdict: "CONFLICT", workItem }) } });
  expect(JSON.stringify(page)).not.toContain("MHI-");
  expect(await (await repoOf(at.kv)).getFinding(findingId)).toEqual(stored);
});

// FindingView.
test("getFinding gives the verdict, the last 20 history entries newest first, the evidence of the claim, the artifact and the spec", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("order-d");
  const repo = await repoOf(at.kv);
  const stored = await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error("order-d has no finding");
  }
  const entries = Array.from({ length: 24 }, (_, index) => ({
    ...stored.recorded,
    at: `2026-12-11T03:00:${String(index + 1).padStart(2, "0")}.000Z`,
    actor: "synthetic-account-1",
    versions: stored.history[0]?.versions ?? { engine: "", evaluator: "", normalization: "", registry: "" },
    trigger: "REASSESS" as const,
  }));
  await repo.putFinding({ ...stored, history: [...stored.history, ...entries] }, stored.revision);

  const result = await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId }));

  expect(result).toMatchObject({
    ok: true,
    data: {
      row: { id: findingId, artifactName: "order-d", elementId: "MedicationRequest.requester", verdict: "CONFLICT", workItem: "NONE", stale: false },
      live: { verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED", scope: "Single synthetic resource revision; selected constraint only." },
      spec: { label: "PUBLISHED", sourceVersion: "3.1.1", targetVersion: "6.1.0" },
      artifact: { resource: { resourceType: "MedicationRequest", intent: "order" } },
      evidence: [{ artifactName: "order-d", proven: { kind: "EXACT", count: 1 } }, { artifactName: "order-d", proven: { kind: "EXACT", count: 0 } }],
    },
  });
  const history = result.ok && typeof result.data === "object" && result.data !== null && "history" in result.data ? result.data.history : undefined;
  expect(history).toHaveLength(20);
  expect(history).toMatchObject([{ at: "2026-12-11T03:00:24.000Z" }, ...Array.from({ length: 18 }, () => ({})), { at: "2026-12-11T03:00:05.000Z" }]);
  // No check has run, and there is no work item: neither field is there.
  expect(result).not.toHaveProperty("data.lastCheck");
  expect(result).not.toHaveProperty("data.closedByCheckAfterWorkItem");
  expect(result).not.toHaveProperty("data.recovery");
});

// Both states of a work item whose outcome is open tell the UI from when it may be tried
// again. For a create that is under way that is 60 seconds after it began.
test.each<{ name: string; remediation: Remediation; workItem: string; recovery: unknown }>([
  {
    name: "a work item that is being created",
    remediation: { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-11T02:59:30.000Z", forArtifactHash: "artifact-1" },
    workItem: "PENDING",
    recovery: { state: "PENDING_CREATE", label: "cg-0123456789ab", retryNotBefore: "2026-12-11T03:00:30.000Z" },
  },
  {
    name: "a work item whose outcome is not known",
    remediation: {
      state: "UNCERTAIN",
      correlationKey: "0123456789ab",
      since: "2026-12-11T02:58:00.000Z",
      retryNotBefore: "2026-12-11T02:59:00.000Z",
      forArtifactHash: "artifact-1",
    },
    workItem: "UNCERTAIN",
    recovery: { state: "UNCERTAIN", label: "cg-0123456789ab", retryNotBefore: "2026-12-11T02:59:00.000Z" },
  },
])("getFinding tells from when $name may be tried again", async ({ remediation, workItem, recovery }) => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  await withRemediation(at, findingOf("case-t"), remediation);

  const result = await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t") }));

  expect(result).toMatchObject({ ok: true, data: { row: { workItem }, recovery } });
  expect(result).not.toHaveProperty("data.closedByCheckAfterWorkItem");
});

// The last check, and whether a check closed the work item.
test("getFinding says who checked last, and whether a check after the work item closed it", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("case-t");
  at.setNow("2026-12-11T03:10:00.000Z");
  await HANDLERS.runCheck(at.as(ADMIN), request({ findingId }));
  await withRemediation(at, findingId, WORK_ITEM);

  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId }))).toMatchObject({
    ok: true,
    data: { lastCheck: { at: "2026-12-11T03:10:00.000Z", actor: "synthetic-account-1" }, closedByCheckAfterWorkItem: false },
  });

  at.setNow("2026-12-11T03:40:00.000Z");
  await HANDLERS.runCheck(at.as(ADMIN), request({ findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash: STORED_CASE_T }, "10000", "synthetic-account-2"));

  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId }))).toMatchObject({
    ok: true,
    data: {
      row: { verdict: "VERIFIED", workItem: "UNAVAILABLE" },
      lastCheck: { at: "2026-12-11T03:40:00.000Z", actor: "synthetic-account-2" },
      closedByCheckAfterWorkItem: true,
    },
  });
});

// A check that passes on the artifact as it is resolves the finding. It
// needs no new revision, and the work item keeps its status in Jira.
test("a passing check without a new revision resolves the finding of order-e, and Jira keeps the status of its work item", async () => {
  const at = site();
  const jira = fakeJira({ permissions: ADMIN });
  const { findingOf } = await loadedSample(at);
  const findingId = findingOf("order-e");
  expect(await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }))).toMatchObject({ ok: true });
  expect(jira.created.map((issue) => issue.status)).toEqual([TO_DO]);

  at.setNow("2026-12-11T03:10:00.000Z");
  expect(await HANDLERS.runCheck(at.as(ADMIN, jira.client), request({ findingId }))).toEqual({ ok: true, data: { verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" } });

  expect(await HANDLERS.getFinding(at.as(BROWSE_ONLY, jira.client), request({ findingId }))).toMatchObject({
    ok: true,
    data: { row: { verdict: "VERIFIED", workItem: FIRST_WORK_ITEM }, closedByCheckAfterWorkItem: true },
  });
  expect(jira.created.map((issue) => issue.status)).toEqual([TO_DO]);
});

// The message of an error of the repository is for the log
// only: the user gets one of these texts, and the log gets the name of the error and its key.
function failingRepository(error: Error): HandlerDeps["repoFor"] {
  const refuse = (): Promise<never> => Promise.reject(error);
  return () =>
    Promise.resolve({
      getSpec: refuse,
      putSpec: refuse,
      getArtifact: refuse,
      putArtifact: refuse,
      putEvidence: refuse,
      listEvidence: refuse,
      getAssessment: refuse,
      listAssessments: refuse,
      putAssessment: refuse,
      getFinding: refuse,
      listFindings: refuse,
      putFinding: refuse,
      appendCheckRun: refuse,
      listCheckRuns: refuse,
      assertRoomForAssessment: refuse,
      assertRoomForEvidence: refuse,
      assertGenerationIsActive: refuse,
      reset: refuse,
    });
}

class SyntheticFault extends Error {}

test.each<{ name: string; error: Error; code: string; message: string; log: Record<string, string> }>([
  {
    name: "a write that lost to another one",
    error: new ConcurrencyError("finding:f_1", "finding:f_1 is at revision 2, and the writer expected revision 1"),
    code: "CONFLICT",
    message: SAVED_AT_THE_SAME_TIME,
    log: { error: "ConcurrencyError", key: "finding:f_1" },
  },
  {
    name: "a record that does not match",
    error: new ImmutableRecordError("evidence:e_1", "evidence:e_1 is stored with other content"),
    code: "CONFLICT",
    message: RECORD_DOES_NOT_MATCH,
    log: { error: "ImmutableRecordError", key: "evidence:e_1" },
  },
  {
    name: "a stored value that cannot be read",
    error: new StoredValueError("v1:p:10000:ginitial:finding:f_1:r:1"),
    code: "UPSTREAM",
    message: STORED_DATA_UNREADABLE,
    log: { error: "StoredValueError", key: "v1:p:10000:ginitial:finding:f_1:r:1" },
  },
  {
    name: "a record that cannot be stored",
    error: new UnstorableValueError("finding:f_1", "finding:f_1 would not pass its schema when it is read back"),
    code: "UPSTREAM",
    message: COULD_NOT_COMPLETE,
    log: { error: "UnstorableValueError", key: "finding:f_1" },
  },
  { name: "an error that has no mapping", error: new SyntheticFault("synthetic: a secret value"), code: "UPSTREAM", message: COULD_NOT_COMPLETE, log: { error: "Error" } },
])("$name is $code with a text of its own, and the log has the error and its key", async ({ error, code, message, log }) => {
  const at = site();
  const deps = { ...at.as(ADMIN), repoFor: failingRepository(error) };

  expect(await HANDLERS.getFinding(deps, request({ findingId: `f_${"0".repeat(32)}` }))).toEqual(failure(code, message));

  expect(logged).toEqual([[JSON.stringify({ handler: "getFinding", code, ...log })]]);
});

test("a failure of Jira is UPSTREAM, and nothing is read or written", async () => {
  const at = site();
  const jira = fakeJira({ permissions: ADMIN });
  jira.failNext("myPermissions", new JiraError(503, "Jira answered with status 503."));
  const deps = { ...at.as(ADMIN, jira.client), repoFor: failingRepository(new SyntheticFault("the repository was opened")) };

  expect(await HANDLERS.loadSample(deps, request({}))).toEqual(failure("UPSTREAM", COULD_NOT_COMPLETE));
  expect(logged).toEqual([[JSON.stringify({ handler: "loadSample", code: "UPSTREAM", error: "JiraError" })]]);
});

// Logging: every failure is logged with its handler and code, and never with
// anything of the payload.
test("every failure is logged once, without the payload, and a success is not logged", async () => {
  const at = site();
  const { findingOf } = await loadedSample(at);
  expect(logged).toEqual([]);

  await HANDLERS.loadSample(at.as(BROWSE_ONLY), request({}));
  await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: '{"secret":"synthetic-secret-value"}' }));
  await HANDLERS.getFinding(at.as(BROWSE_ONLY), request({ findingId: findingOf("case-t"), secret: "synthetic-secret-value" }));
  await HANDLERS.getAssessment(at.as(BROWSE_ONLY), request({ assessmentId: `a_${"0".repeat(32)}` }));
  await HANDLERS.runCheck(
    at.as(ADMIN),
    request({ findingId: findingOf("case-t"), revisionJson: '{"resourceType":"Patient","secret":"synthetic-secret-value"}', expectedArtifactHash: STORED_CASE_T }),
  );

  expect(logged).toEqual([
    [JSON.stringify({ handler: "loadSample", code: "FORBIDDEN" })],
    [JSON.stringify({ handler: "importBundle", code: "INPUT_INVALID", error: "InputError" })],
    [JSON.stringify({ handler: "getFinding", code: "INPUT_INVALID" })],
    [JSON.stringify({ handler: "getAssessment", code: "NOT_FOUND" })],
    [JSON.stringify({ handler: "runCheck", code: "INPUT_INVALID", error: "InputError" })],
  ]);
});

// limits: the message of a LimitError is shown as it is.
test("the eleventh assessment of a project is refused with the text of the limit", async () => {
  const at = site();
  for (let count = 1; count <= 10; count += 1) {
    await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle(`Synthetic tightening ${String(count)}`) }));
  }
  expect(await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle("Synthetic tightening 11") }))).toEqual(
    failure("INPUT_INVALID", "Limit reached. Reset demo data to continue."),
  );
  expect(logged).toEqual([[JSON.stringify({ handler: "importBundle", code: "INPUT_INVALID", error: "LimitError", key: "log:assessments" })]]);
});

// Jira is asked once for every call, as the user, about the project of the context.
test("every handler asks Jira for the permissions of the project in the context, and of no other", async () => {
  const at = site();
  const jira = fakeJira({ permissions: ADMIN });
  await HANDLERS.loadSample(at.as(ADMIN, jira.client), request({}, "10000"));
  await HANDLERS.listAssessments(at.as(ADMIN, jira.client), request({ projectId: "20000" }, "10000"));
  await HANDLERS.listAssessments(at.as(ADMIN, jira.client), request({}, "20000"));
  expect(jira.calls).toEqual(["myPermissions 10000", "myPermissions 10000", "myPermissions 20000"]);
});

// The panel of a Jira issue. Its one function, issueFinding, is no handler of the resolver of
// the project page. The issue is the one of the Forge context.
function issueRequest(issueId: string, projectId = "10000", payload: unknown = {}): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: projectId }, issue: { id: issueId } } } };
}

const OF_CASE_T = { assessmentName: "Meridian sample migration", artifactName: "case-t", elementId: "MedicationRequest.dosageInstruction" };

// Through the loop of G03. The panel says of a finding what the page of its assessment
// counts (refinement 32) and what the screen of the finding says of its resolution. The
// answer names no issue, and the function reads only.
test("issueFinding gives the finding of the issue while its work item is open, when it is Done in Jira and not verified, and when a check resolved it", async () => {
  const { at, jira, assessmentId, findingId } = await conflictOfCaseT();
  const admin = at.as(ADMIN, jira.client);
  await HANDLERS.createRemediation(admin, request({ findingId }));
  const observed = observedKv(at.kv);
  const reader = { ...admin, repoFor: (projectId: string) => openKvsRepository(observed.kv, projectId, seqGen()) };

  expect(await issueFinding(reader, issueRequest("10000"))).toEqual({
    ok: true,
    data: { ...OF_CASE_T, verdict: "CONFLICT", nextStep: "Update the artifact with the fix, then revalidate.", doneInJiraNotVerified: false },
  });

  jira.setStatus("10000", "done");
  jira.calls.length = 0;
  expect(await issueFinding(reader, issueRequest("10000"))).toEqual({
    ok: true,
    data: {
      ...OF_CASE_T,
      verdict: "CONFLICT",
      nextStep: "The work item is Done, but no passing check proves the fix. Update the artifact and revalidate.",
      doneInJiraNotVerified: true,
    },
  });
  expect(jira.calls).toEqual(["myPermissions 10000", "listRemediationIssues 10000"]);
  // The page of the assessment counts this finding, and no other.
  expect(await HANDLERS.getAssessment(admin, request({ assessmentId }))).toMatchObject({ ok: true, data: { jiraDoneNotVerified: 1 } });

  at.setNow("2026-12-11T03:40:00.000Z");
  expect(await HANDLERS.runCheck(admin, request({ findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash: STORED_CASE_T }))).toMatchObject({ ok: true, data: { verdict: "VERIFIED" } });
  expect(await issueFinding(reader, issueRequest("10000"))).toEqual({
    ok: true,
    data: { ...OF_CASE_T, verdict: "VERIFIED", nextStep: "No action needed.", doneInJiraNotVerified: false, resolvedAt: "2026-12-11T03:40:00.000Z" },
  });

  expect(observed.sets).toEqual([]);
  expect(jira.created.map((issue) => issue.status)).toEqual([DONE]);
  expect(logged).toEqual([]);
});

test("issueFinding answers NOT_LINKED for an issue that is the work item of no finding, and asks Jira for the permissions only", async () => {
  const at = site();
  const jira = fakeJira({ permissions: BROWSE_ONLY });
  const reader = at.as(BROWSE_ONLY, jira.client);

  // A project without an assessment, a project whose findings have no work item, and another
  // issue than the one of the work item.
  expect(await issueFinding(reader, issueRequest("10007"))).toEqual({ ok: true, data: "NOT_LINKED" });
  const { findingOf } = await loadedSample(at);
  expect(await issueFinding(reader, issueRequest("10007"))).toEqual({ ok: true, data: "NOT_LINKED" });
  await withRemediation(at, findingOf("case-t"), WORK_ITEM);
  expect(await issueFinding(reader, issueRequest("10008"))).toEqual({ ok: true, data: "NOT_LINKED" });

  expect(jira.calls).toEqual(["myPermissions 10000", "myPermissions 10000", "myPermissions 10000"]);
  expect(logged).toEqual([]);
});

async function findingOfAssessmentNamed(at: Site, name: string): Promise<string> {
  const findingId = (await (await repoOf(at.kv)).listAssessments()).find((assessment) => assessment.name === name)?.mappings.at(0)?.findingId;
  if (findingId === undefined) {
    throw new Error(`there is no assessment ${name}`);
  }
  return findingId;
}

// createdAt decides which assessment is the newest, not the order of the
// log. The sample is the first in the log, and the import that follows it is older.
test("issueFinding takes the finding of the newest assessment when more than one finding names the issue", async () => {
  const at = site();
  const reader = at.as(BROWSE_ONLY);
  at.setNow("2026-12-11T05:00:00.000Z");
  const { findingOf } = await loadedSample(at);
  at.setNow("2026-12-11T04:00:00.000Z");
  await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle("Synthetic tightening earlier") }));
  await withRemediation(at, findingOf("case-t"), WORK_ITEM);
  await withRemediation(at, await findingOfAssessmentNamed(at, "Synthetic tightening earlier"), WORK_ITEM);

  expect(await issueFinding(reader, issueRequest("10007"))).toMatchObject({ ok: true, data: { assessmentName: "Meridian sample migration", artifactName: "case-t" } });

  at.setNow("2026-12-11T06:00:00.000Z");
  await HANDLERS.importBundle(at.as(ADMIN), request({ bundleJson: tighteningBundle("Synthetic tightening later") }));
  await withRemediation(at, await findingOfAssessmentNamed(at, "Synthetic tightening later"), WORK_ITEM);

  expect(await issueFinding(reader, issueRequest("10007"))).toMatchObject({ ok: true, data: { assessmentName: "Synthetic tightening later", artifactName: "x" } });
});

// SEC01 for the panel: the dataset is the one of the project in the context.
test("issueFinding does not find the finding of another project", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const admin = at.as(ADMIN, jira.client);
  await HANDLERS.createRemediation(admin, request({ findingId }));
  jira.calls.length = 0;

  expect(await issueFinding(admin, issueRequest("10000", "20000"))).toEqual({ ok: true, data: "NOT_LINKED" });
  expect(jira.calls).toEqual(["myPermissions 20000"]);
});

test("issueFinding needs BROWSE_PROJECTS, and refuses with the text of the other reads", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));

  expect(await issueFinding(at.as([]), issueRequest("10000"))).toEqual(failure("FORBIDDEN", "You need the BROWSE_PROJECTS permission in this project."));
  expect(logged).toEqual([[JSON.stringify({ handler: "issueFinding", code: "FORBIDDEN" })]]);
});

// As the page of an assessment does when Jira does not answer the search (plan refinement
// 31). The work item is Done in the Jira that created it, which the reader's Jira cannot say.
test("issueFinding gives the finding, with UNAVAILABLE for Done in Jira, when Jira does not answer the search", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  await HANDLERS.createRemediation(at.as(ADMIN, jira.client), request({ findingId }));
  jira.setStatus("10000", "done");
  const unreachable = jiraThatAnswersOnly(BROWSE_ONLY);

  const response = await issueFinding(at.as(BROWSE_ONLY, unreachable.client), issueRequest("10000"));

  expect(response).toEqual({
    ok: true,
    data: { ...OF_CASE_T, verdict: "CONFLICT", nextStep: "Update the artifact with the fix, then revalidate.", doneInJiraNotVerified: "UNAVAILABLE" },
  });
  expect(unreachable.paths).toEqual([PERMISSIONS_PATH, "/rest/api/3/search/jql"]);
  expect(logged).toEqual([]);
});

// Jira answers the search and shows no issue of this work item, as when its labels were
// taken off. The page of the assessment shows such a work item as unavailable and does not count
// it, and the panel says that the status is unavailable; it does not say that the item is not Done.
test("issueFinding gives UNAVAILABLE for Done in Jira when the search of Jira does not show the work item", async () => {
  const at = site();
  const { assessmentId, findingOf } = await loadedSample(at);
  await HANDLERS.runCheck(at.as(ADMIN), request({ findingId: findingOf("case-t") }));
  await withRemediation(at, findingOf("case-t"), WORK_ITEM);
  const jira = fakeJira({ permissions: BROWSE_ONLY });
  const reader = at.as(BROWSE_ONLY, jira.client);

  expect(await issueFinding(reader, issueRequest("10007"))).toEqual({
    ok: true,
    data: { ...OF_CASE_T, verdict: "CONFLICT", nextStep: "Update the artifact with the fix, then revalidate.", doneInJiraNotVerified: "UNAVAILABLE" },
  });
  expect(jira.calls).toEqual(["myPermissions 10000", "listRemediationIssues 10000"]);
  expect(await HANDLERS.getAssessment(reader, request({ assessmentId }))).toMatchObject({
    ok: true,
    data: { jiraDoneNotVerified: 0, findings: rowsWithCaseT({ verdict: "CONFLICT", workItem: "UNAVAILABLE" }) },
  });
});

// The payload is the empty object. The issue of this context is the work item of no
// finding, and the payload names the one that is.
test("issueFinding takes no payload, so a payload cannot name the issue", async () => {
  const { at, jira, findingId } = await conflictOfCaseT();
  const admin = at.as(ADMIN, jira.client);
  await HANDLERS.createRemediation(admin, request({ findingId }));

  expect(await issueFinding(admin, issueRequest("10001", "10000", { issueId: "10000" }))).toEqual(failure("INPUT_INVALID", INPUT_FAILED));
  expect(logged).toEqual([[JSON.stringify({ handler: "issueFinding", code: "INPUT_INVALID" })]]);
});

// A context that names no issue cannot be used, and is refused as one that names no project.
test.each<{ name: string; extension: NonNullable<RequestLike["context"]["extension"]> }>([
  { name: "no issue", extension: { project: { id: "10000" } } },
  { name: "an issue without an id", extension: { project: { id: "10000" }, issue: {} } },
  { name: "an issue with an empty id", extension: { project: { id: "10000" }, issue: { id: "" } } },
])("issueFinding refuses a context with $name", async ({ extension }) => {
  const at = site();
  await loadedSample(at);

  expect(await issueFinding(at.as(BROWSE_ONLY), { payload: {}, context: { accountId: "synthetic-account-1", extension } })).toEqual(failure("FORBIDDEN", NO_PROJECT));
  expect(logged).toEqual([[JSON.stringify({ handler: "issueFinding", code: "FORBIDDEN" })]]);
});

test("issueFinding answers a failure of Jira with the fixed text, and logs it once without the payload", async () => {
  const at = site();
  const jira = fakeJira({ permissions: BROWSE_ONLY });
  jira.failNext("myPermissions", new JiraError(503, "Jira answered with status 503."));

  expect(await issueFinding(at.as(BROWSE_ONLY, jira.client), issueRequest("10000"))).toEqual(failure("UPSTREAM", COULD_NOT_COMPLETE));
  expect(logged).toEqual([[JSON.stringify({ handler: "issueFinding", code: "UPSTREAM", error: "JiraError" })]]);
});

// The first time that a user opens the panel, Forge asks them to allow access.
test("issueFinding is rejected with the error of Forge when the user has not allowed access", async () => {
  const at = site();
  const unconsented = createJiraClient(() => Promise.reject(NEEDS_ACCESS));

  await expect(issueFinding(at.as([], unconsented), issueRequest("10000"))).rejects.toBe(NEEDS_ACCESS);
  expect(logged).toEqual([]);
});
