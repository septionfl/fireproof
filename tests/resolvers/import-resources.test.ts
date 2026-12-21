import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";

import type { Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { answerGate } from "../../src/ci/gate";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { ciDeps } from "../helpers/ci-deps";
import { DEEPLY_NESTED_RESOURCE_TEXT, NESTED_TOO_DEEPLY } from "../helpers/deep-resource";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];
const BROWSE_ONLY: Permission[] = ["BROWSE_PROJECTS"];
const INPUT_FAILED = "The input failed validation.";
const NON_FINITE_NUMBER = "A number in the JSON is too large or not finite.";

const AXID_WITHOUT_REQUESTER = { ...axid, requester: undefined };
const TYLENOL_WITHOUT_REQUESTER = { ...tylenol, requester: undefined };
// The contained and the referenced form of the Axid order in US Core 6.1.0 differ from the coded
// one in how they name the medication only. The check reads intent and requester.
const AXID_WITH_CONTAINED_MEDICATION = {
  ...axid,
  medicationCodeableConcept: undefined,
  contained: [{ resourceType: "Medication", id: "med2", code: axid.medicationCodeableConcept }],
  medicationReference: { reference: "#med2" },
};
const AXID_WITH_REFERENCED_MEDICATION = { ...axid, medicationCodeableConcept: undefined, medicationReference: { reference: "Medication/uscore-med2" } };

const ImportedSchema = z.strictObject({ ok: z.literal(true), data: z.strictObject({ assessmentId: z.string(), created: z.boolean() }) });
const PageSchema = z.looseObject({
  ok: z.literal(true),
  data: z.looseObject({
    assessment: z.looseObject({ id: z.string(), name: z.string(), origin: z.string() }),
    specs: z.array(z.looseObject({ label: z.string(), sourceVersion: z.string(), targetVersion: z.string() })),
    findings: z.array(z.looseObject({ id: z.string(), artifactName: z.string(), verdict: z.string(), reasonCode: z.string(), basis: z.string().nullable() })),
  }),
});
const ListSchema = z.looseObject({ ok: z.literal(true), data: z.array(z.looseObject({ id: z.string() })) });
const TokenSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ token: z.string() }) });

type Site = { kv: ReturnType<typeof fakeKv>; as: (permissions: Permission[]) => HandlerDeps };

function site(): Site {
  const kv = fakeKv();
  const newGeneration = seqGen();
  return {
    kv,
    as: (permissions) => ({
      repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
      resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
      jira: fakeJira({ permissions }).client,
      now: () => "2026-12-20T12:00:00.000Z",
      newKey: () => "000000000000",
      ci: ciDeps(kv),
    }),
  };
}

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

function failure(code: string, message: string): unknown {
  return { ok: false, error: { code, message } };
}

async function importedPage(deps: HandlerDeps, resources: unknown[], against: "SOURCE" | "TARGET"): Promise<z.infer<typeof PageSchema>["data"]> {
  const imported = ImportedSchema.parse(await HANDLERS.importResources(deps, request({ resourcesText: JSON.stringify(resources), against })));
  return PageSchema.parse(await HANDLERS.getAssessment(deps, request({ assessmentId: imported.data.assessmentId }))).data;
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

// The table of what an import of the official US Core 6.1.0 examples gives, and the forms of them
// without a requester.
test.each([
  { resource: "the coded Axid order", value: axid, against: "TARGET", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { resource: "the coded Axid order", value: axid, against: "SOURCE", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { resource: "the Axid order without requester", value: AXID_WITHOUT_REQUESTER, against: "TARGET", verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" },
  { resource: "the Axid order without requester", value: AXID_WITHOUT_REQUESTER, against: "SOURCE", verdict: "REVALIDATE", reasonCode: "EVIDENCE_INSUFFICIENT" },
  { resource: "the self-prescribed Tylenol plan", value: tylenol, against: "TARGET", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { resource: "the self-prescribed Tylenol plan", value: tylenol, against: "SOURCE", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { resource: "the Tylenol plan without requester", value: TYLENOL_WITHOUT_REQUESTER, against: "TARGET", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { resource: "the Tylenol plan without requester", value: TYLENOL_WITHOUT_REQUESTER, against: "SOURCE", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { resource: "the Axid order with a contained medication", value: AXID_WITH_CONTAINED_MEDICATION, against: "TARGET", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { resource: "the Axid order with a contained medication", value: AXID_WITH_CONTAINED_MEDICATION, against: "SOURCE", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
  { resource: "the Axid order with a referenced medication", value: AXID_WITH_REFERENCED_MEDICATION, against: "TARGET", verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  { resource: "the Axid order with a referenced medication", value: AXID_WITH_REFERENCED_MEDICATION, against: "SOURCE", verdict: "RETAINED", reasonCode: "EVIDENCE_ENTAILS_TARGET" },
] as const)("$resource, checked against $against, is $verdict ($reasonCode)", async ({ value, against, verdict, reasonCode }) => {
  const page = await importedPage(site().as(ADMIN), [value], against);
  expect(page.findings.map((finding) => [finding.artifactName, finding.verdict, finding.reasonCode, finding.basis])).toEqual([
    ["medicationrequest-1", verdict, reasonCode, "SERVER_CHECK"],
  ]);
});

test("an import is labelled as the published US Core pair, with the origin of the bundled definitions", async () => {
  const page = await importedPage(site().as(ADMIN), [axid, tylenol], "TARGET");
  expect(page.assessment.origin).toBe("BUNDLED");
  expect(page.assessment.name).toMatch(/^MedicationRequest import [0-9a-f]{8}$/);
  expect(page.specs.map(({ label, sourceVersion, targetVersion }) => [label, sourceVersion, targetVersion])).toEqual([["PUBLISHED", "3.1.1", "6.1.0"]]);
  expect(page.findings.map((finding) => finding.artifactName)).toEqual(["medicationrequest-1", "medicationrequest-2"]);
});

test("the same resources imported again open the one assessment that is there", async () => {
  const at = site();
  const payload = { resourcesText: JSON.stringify(axid), against: "TARGET" };
  const first = ImportedSchema.parse(await HANDLERS.importResources(at.as(ADMIN), request(payload)));
  expect(await HANDLERS.importResources(at.as(ADMIN), request(payload))).toEqual({ ok: true, data: { assessmentId: first.data.assessmentId, created: false } });
  expect(first.data.created).toBe(true);
  expect(ListSchema.parse(await HANDLERS.listAssessments(at.as(ADMIN), request({}))).data).toHaveLength(1);
});

test("a caller who may only browse the project cannot import resources", async () => {
  const at = site();
  expect(await HANDLERS.importResources(at.as(BROWSE_ONLY), request({ resourcesText: JSON.stringify(axid), against: "TARGET" }))).toEqual(
    failure("FORBIDDEN", "You need the ADMINISTER_PROJECTS permission in this project."),
  );
  expect(ListSchema.parse(await HANDLERS.listAssessments(at.as(ADMIN), request({}))).data).toEqual([]);
});

test.each([
  { problem: "a key that the payload does not have", payload: { resourcesText: JSON.stringify(axid), against: "TARGET", origin: "CUSTOM" }, message: INPUT_FAILED },
  { problem: "a version that is neither SOURCE nor TARGET", payload: { resourcesText: JSON.stringify(axid), against: "6.1.0" }, message: INPUT_FAILED },
  { problem: "resources that are no text", payload: { resourcesText: [axid], against: "TARGET" }, message: INPUT_FAILED },
  { problem: "a payload of more than 400,000 bytes", payload: { resourcesText: "x".repeat(400_000), against: "TARGET" }, message: "Too large to import. The limit is 400 KB." },
  { problem: "text that is no JSON", payload: { resourcesText: '{ "resourceType": ', against: "TARGET" }, message: "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line." },
  { problem: "a Patient only", payload: { resourcesText: '{"resourceType":"Patient"}', against: "TARGET" }, message: "No MedicationRequest found. 1 other resource was skipped." },
  { problem: "an empty text", payload: { resourcesText: "", against: "SOURCE" }, message: "Paste at least one MedicationRequest resource." },
])("$problem is refused", async ({ payload, message }) => {
  const at = site();
  expect(await HANDLERS.importResources(at.as(ADMIN), request(payload))).toEqual(failure("INPUT_INVALID", message));
  expect(ListSchema.parse(await HANDLERS.listAssessments(at.as(ADMIN), request({}))).data).toEqual([]);
});

function nestedNote(levels: number, secret: string): unknown {
  let value: unknown = secret;
  for (let level = 0; level < levels; level += 1) {
    value = [value];
  }
  return value;
}

// The message of a resource that is too complex names the limit, and the log names the error.
// Neither quotes the resource.
test("a resource that is nested too deeply is refused with the limit, and nothing of it is shown or logged", async () => {
  const at = site();
  const secret = "synthetic-secret-value";
  const resource = { resourceType: "MedicationRequest", note: nestedNote(30, secret) };
  const answer = await HANDLERS.importResources(at.as(ADMIN), request({ resourcesText: JSON.stringify(resource), against: "TARGET" }));
  expect(answer).toEqual(failure("INPUT_INVALID", NESTED_TOO_DEEPLY));
  expect(JSON.stringify(answer)).not.toContain(secret);
  expect(JSON.stringify(logged)).not.toContain(secret);
  expect(logged).toEqual([[JSON.stringify({ handler: "importResources", code: "INPUT_INVALID", error: "InputError" })]]);
});

// A recursive walk of this resource runs out of call stack. The parser refuses it, so the answer is
// the input's fault and not an import that could not complete.
test("a resource nested 150,000 levels deep is refused with the limit of depth", async () => {
  const at = site();
  const answer = await HANDLERS.importResources(at.as(ADMIN), request({ resourcesText: DEEPLY_NESTED_RESOURCE_TEXT, against: "TARGET" }));
  expect(answer).toEqual(failure("INPUT_INVALID", NESTED_TOO_DEEPLY));
  expect(ListSchema.parse(await HANDLERS.listAssessments(at.as(ADMIN), request({}))).data).toEqual([]);
});

// JSON.parse reads 1e999 as Infinity, which the parser takes. The server's check of each resource
// still refuses it.
test("a resource that the parser takes and the server's check refuses is refused with the check's message", async () => {
  const at = site();
  const answer = await HANDLERS.importResources(at.as(ADMIN), request({ resourcesText: '{"resourceType":"MedicationRequest","x":1e999}', against: "TARGET" }));
  expect(answer).toEqual(failure("INPUT_INVALID", NON_FINITE_NUMBER));
  expect(logged).toEqual([[JSON.stringify({ handler: "importResources", code: "INPUT_INVALID", error: "SpecValidationError" })]]);
});

test("the eleventh assessment of a project is refused with the text of the limit", async () => {
  const at = site();
  for (let count = 1; count <= 10; count += 1) {
    expect(await HANDLERS.importResources(at.as(ADMIN), request({ resourcesText: JSON.stringify({ ...axid, id: `synthetic-${String(count)}` }), against: "TARGET" }))).toMatchObject({
      ok: true,
      data: { created: true },
    });
  }
  expect(await HANDLERS.importResources(at.as(ADMIN), request({ resourcesText: JSON.stringify({ ...axid, id: "synthetic-11" }), against: "TARGET" }))).toEqual(
    failure("INPUT_INVALID", "Limit reached. Reset demo data to continue."),
  );
});

// A pipeline gates on an imported assessment as on any other. The resource that fails the check
// fails the gate, and the pipeline's POST of the fixed resource passes it, as the CI pipeline.
test("an imported Axid order without requester fails the CI gate, and the pipeline's POST of the order with requester passes it", async () => {
  const at = site();
  const deps = at.as(ADMIN);
  const page = await importedPage(deps, [AXID_WITHOUT_REQUESTER], "TARGET");
  const { token } = TokenSchema.parse(await HANDLERS.createCiToken(deps, request({}))).data;
  const gateDeps = { kv: at.kv, now: deps.now, log: () => undefined };
  const authorization = [`Bearer ${token}`];

  const gate = await answerGate(gateDeps, { method: "GET", body: "", path: "/", headers: { authorization }, queryParameters: { assessmentId: [page.assessment.id] } });
  expect(gate.outputKey).toBe("gate-fail-c");

  const posted = await answerGate(gateDeps, {
    method: "POST",
    body: JSON.stringify({ assessmentId: page.assessment.id, artifacts: [{ name: "medicationrequest-1", resource: axid }] }),
    path: "/",
    headers: { authorization, "content-type": ["application/json"] },
    queryParameters: {},
  });
  expect(posted.outputKey).toBe("gate-pass");
  expect(page.findings).toHaveLength(1);
  const [finding] = page.findings;
  const repo = await deps.repoFor("10000");
  expect((await repo.listCheckRuns(finding.id)).map((run) => [run.actor, run.result])).toEqual([["ci", "ENTAILS"]]);
  expect((await repo.getFinding(finding.id))?.history.map(({ actor, verdict, trigger }) => [actor, verdict, trigger])).toEqual([
    ["synthetic-account-1", "CONFLICT", "IMPORT"],
    ["ci", "VERIFIED", "CHECK"],
  ]);
});
