import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { AssessmentBundleSchema } from "../../src/app/assessment";
import { SUPPORTED_CLAIMS } from "../../src/engine/registry-data";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import { BUNDLE_SCHEMA_PATH, bundleJsonSchemaText } from "../../scripts/bundle-schema";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { ciDeps } from "../helpers/ci-deps";

const TEMPLATE_TEXT = readFileSync("examples/bundle-template.json", "utf8");
const BUNDLE_FORMAT = readFileSync("docs/BUNDLE_FORMAT.md", "utf8");

function templateObject(): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(JSON.parse(TEMPLATE_TEXT));
}

// The committed schema is what the generator writes, so a change of the bundle schema that is not
// regenerated fails here.
test("the committed JSON Schema of a bundle is the one that npm run schema:bundle writes", () => {
  expect(readFileSync(BUNDLE_SCHEMA_PATH, "utf8")).toBe(bundleJsonSchemaText());
});

test("the template is indented with two spaces and ends with a newline", () => {
  expect(TEMPLATE_TEXT).toBe(`${JSON.stringify(JSON.parse(TEMPLATE_TEXT), null, 2)}\n`);
});

test("the template passes the bundle schema of the server", () => {
  expect(AssessmentBundleSchema.safeParse(JSON.parse(TEMPLATE_TEXT)).success).toBe(true);
});

// A validator of the keywords that the generated schema uses, and of no other: an unknown keyword
// fails the test instead of passing unchecked.
const KNOWN_KEYWORDS = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "enum",
  "const",
  "oneOf",
  "minimum",
  "maximum",
]);

const SchemaNodeSchema = z.record(z.string(), z.unknown());
type SchemaNode = z.infer<typeof SchemaNodeSchema>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeMatches(type: unknown, value: unknown): boolean {
  switch (type) {
    case undefined:
      return true;
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    default:
      throw new Error(`unknown type ${String(type)}`);
  }
}

// The paths at which the value breaks the schema; none means that it passes.
function violations(schema: SchemaNode, value: unknown, at: string): string[] {
  const unknown = Object.keys(schema).filter((keyword) => !KNOWN_KEYWORDS.has(keyword));
  if (unknown.length > 0) {
    throw new Error(`unknown keywords ${unknown.join(", ")} at ${at}`);
  }
  if (!typeMatches(schema.type, value)) {
    return [`${at}: type`];
  }
  const found: string[] = [];
  if (schema.const !== undefined && value !== schema.const) {
    found.push(`${at}: const`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    found.push(`${at}: enum`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) found.push(`${at}: minLength`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) found.push(`${at}: maxLength`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) found.push(`${at}: pattern`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) found.push(`${at}: minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) found.push(`${at}: maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) found.push(`${at}: minItems`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) found.push(`${at}: maxItems`);
    const items = SchemaNodeSchema.safeParse(schema.items);
    if (items.success) {
      value.forEach((item, index) => found.push(...violations(items.data, item, `${at}.${String(index)}`)));
    }
  }
  if (isPlainObject(value)) {
    const properties = SchemaNodeSchema.safeParse(schema.properties);
    const known = properties.success ? properties.data : {};
    const required = z.array(z.string()).safeParse(schema.required);
    for (const key of required.success ? required.data : []) {
      if (!(key in value)) found.push(`${at}.${key}: required`);
    }
    for (const [key, member] of Object.entries(value)) {
      const memberSchema = SchemaNodeSchema.safeParse(known[key]);
      if (memberSchema.success) {
        found.push(...violations(memberSchema.data, member, `${at}.${key}`));
      } else if (schema.additionalProperties === false) {
        found.push(`${at}.${key}: additionalProperties`);
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const passing = schema.oneOf.filter((option) => violations(SchemaNodeSchema.parse(option), value, at).length === 0);
    if (passing.length !== 1) found.push(`${at}: oneOf`);
  }
  return found;
}

const JSON_SCHEMA = SchemaNodeSchema.parse(JSON.parse(readFileSync(BUNDLE_SCHEMA_PATH, "utf8")));

test("the template passes the JSON Schema of a bundle", () => {
  expect(violations(JSON_SCHEMA, JSON.parse(TEMPLATE_TEXT), "$")).toEqual([]);
});

// The validator above refuses what the schema refuses, so its pass of the template means something.
test("the JSON Schema refuses a field more, a missing field, a wrong name and too many artifacts", () => {
  const withField = { ...templateObject(), comment: "synthetic" };
  const withoutMappings = Object.fromEntries(Object.entries(templateObject()).filter(([key]) => key !== "mappings"));
  const withWrongName = { ...templateObject(), name: "My first assessment!" };
  const artifacts = z.array(z.unknown()).parse(templateObject().artifacts);
  const withNineArtifacts = { ...templateObject(), artifacts: Array.from({ length: 9 }, () => artifacts.at(0)) };

  expect(violations(JSON_SCHEMA, withField, "$")).toEqual(["$.comment: additionalProperties"]);
  expect(violations(JSON_SCHEMA, withoutMappings, "$")).toEqual(["$.mappings: required"]);
  expect(violations(JSON_SCHEMA, withWrongName, "$")).toEqual(["$.name: pattern"]);
  expect(violations(JSON_SCHEMA, withNineArtifacts, "$")).toEqual(["$.artifacts: maxItems"]);
});

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

const PageSchema = z.looseObject({
  ok: z.literal(true),
  data: z.looseObject({
    assessment: z.looseObject({ name: z.string() }),
    specs: z.array(z.looseObject({ label: z.string() })),
    findings: z.array(z.looseObject({ id: z.string(), artifactName: z.string(), verdict: z.string() })),
  }),
});
const ListSchema = z.looseObject({ ok: z.literal(true), data: z.array(z.looseObject({ id: z.string() })) });
const ArtifactShownSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ artifact: z.looseObject({ hash: z.string() }) }) });

type Imported = { deps: HandlerDeps; page: z.infer<typeof PageSchema>["data"] };

function projectOfAJudge(): HandlerDeps {
  const kv = fakeKv();
  const newGeneration = seqGen();
  return {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-21T03:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
}

async function imported(bundleJson: string): Promise<Imported> {
  const deps = projectOfAJudge();
  expect(await HANDLERS.importBundle(deps, request({ bundleJson }))).toMatchObject({ ok: true, data: { created: true } });
  const assessmentId = ListSchema.parse(await HANDLERS.listAssessments(deps, request({}))).data.at(0)?.id;
  const page = PageSchema.parse(await HANDLERS.getAssessment(deps, request({ assessmentId }))).data;
  return { deps, page };
}

// The artifact of the step "Update artifact and revalidate" in docs/BUNDLE_FORMAT.md.
function revisionOfTheGuide(): string {
  const block = /```json\r?\n([\s\S]*?)\r?\n *```/.exec(BUNDLE_FORMAT);
  if (block?.[1] === undefined) {
    throw new Error("the bundle format has no artifact");
  }
  return block[1];
}

test("the template imports as BUNDLE_FORMAT.md says: one finding to revalidate on a custom specification, which the revision of the guide makes a passed check", async () => {
  const { deps, page } = await imported(TEMPLATE_TEXT);

  expect(page.assessment.name).toBe("My first assessment");
  expect(page.specs.map((spec) => spec.label)).toEqual(["CUSTOM"]);
  expect(page.findings.map((finding) => [finding.artifactName, finding.verdict])).toEqual([["my-order", "REVALIDATE"]]);

  const findingId = page.findings.at(0)?.id;
  const shown = ArtifactShownSchema.parse(await HANDLERS.getFinding(deps, request({ findingId }))).data.artifact;
  expect(await HANDLERS.runCheck(deps, request({ findingId, revisionJson: revisionOfTheGuide(), expectedArtifactHash: shown.hash }))).toEqual({
    ok: true,
    data: { verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" },
  });
});

test("the template with dosage instructions in its revision imports as evidence retained", async () => {
  const bundle = templateObject();
  const artifact = z.strictObject({ name: z.string(), revisions: z.array(z.record(z.string(), z.unknown())) }).parse(z.array(z.unknown()).parse(bundle.artifacts).at(0));
  const withDosage = { ...bundle, artifacts: [{ ...artifact, revisions: artifact.revisions.map((revision) => ({ ...revision, dosageInstruction: [{ text: "Synthetic: once daily" }] })) }] };

  const { page } = await imported(JSON.stringify(withDosage));

  expect(page.findings.map((finding) => [finding.artifactName, finding.verdict])).toEqual([["my-order", "RETAINED"]]);
});

// A bundle brings specifications, artifacts and evidence, and no rule. The template's artifact is
// mapped a second time, to MedicationRequest.intent, which its specifications have and the registry
// doesn't.
const ClaimedFindingSchema = z.looseObject({ artifactName: z.string(), elementId: z.string(), verdict: z.string(), reasonCode: z.string(), explanation: z.string() });

function templateWithTheIntentMapped(): Record<string, unknown> {
  const bundle = templateObject();
  const mappings = z.array(z.record(z.string(), z.unknown())).parse(bundle.mappings);
  return { ...bundle, mappings: [...mappings, ...mappings.map((mapping) => ({ ...mapping, elementId: "MedicationRequest.intent" }))] };
}

test("a mapping to a claim outside the registry gets insufficient context, for a review by hand, as BUNDLE_FORMAT.md says", async () => {
  const { page } = await imported(JSON.stringify(templateWithTheIntentMapped()));

  expect(page.findings.map((finding) => ClaimedFindingSchema.parse(finding)).map(({ elementId, verdict, reasonCode, explanation }) => [elementId, verdict, reasonCode, explanation])).toEqual([
    ["MedicationRequest.dosageInstruction", "REVALIDATE", "EVIDENCE_INSUFFICIENT", expect.any(String)],
    ["MedicationRequest.intent", "UNKNOWN", "UNSUPPORTED_RULE", "This rule is outside the semantics ContextGuard evaluates. Review it manually."],
  ]);
  expect(BUNDLE_FORMAT).toContain('gets "Insufficient context" with "This rule is outside the semantics ContextGuard evaluates. Review it manually."');
});

test.each(["CHECK", "IMPORT"])("evidence of the kind %s for a claim outside the registry refuses the whole import, as BUNDLE_FORMAT.md says", async (kind) => {
  const bundle = templateWithTheIntentMapped();
  const evidence = z.array(z.record(z.string(), z.unknown())).parse(bundle.evidence);
  const seed =
    kind === "CHECK"
      ? { kind, artifactName: "my-order", revision: 0, against: "SOURCE", profileCanonical: evidence.at(0)?.profileCanonical, elementId: "MedicationRequest.intent" }
      : {
          kind,
          artifactName: "my-order",
          revision: 0,
          profileCanonical: evidence.at(0)?.profileCanonical,
          elementId: "MedicationRequest.intent",
          result: "PASS",
          evaluator: { name: "Synthetic validator", version: "1.0.0" },
          executionRef: "synthetic-run-1",
          executedAt: "2026-12-01T09:30:00Z",
          approved: true,
        };
  const judge = projectOfAJudge();

  expect(await HANDLERS.importBundle(judge, request({ bundleJson: JSON.stringify({ ...bundle, evidence: [...evidence, seed] }) }))).toEqual({
    ok: false,
    error: { code: "INPUT_INVALID", message: "The bundle is not valid at evidence.1.elementId." },
  });
  expect(ListSchema.parse(await HANDLERS.listAssessments(judge, request({}))).data).toEqual([]);
  expect(BUNDLE_FORMAT).toContain('A `CHECK` or an `IMPORT` for such a claim refuses the whole bundle, with "The bundle is not valid at evidence.');
});

// The claims that the registry evaluates, each with its profile and its element, are those that
// BUNDLE_FORMAT.md lists.
test("BUNDLE_FORMAT.md lists every claim that ContextGuard evaluates, with its profile and its element", () => {
  const listed = SUPPORTED_CLAIMS.filter(({ profileCanonical, elementId }) => BUNDLE_FORMAT.includes(`| \`${profileCanonical}\` | \`${elementId}\` |`));

  expect(listed).toEqual(SUPPORTED_CLAIMS);
});
