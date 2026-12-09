import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";

import ts from "typescript";
import { expect, test } from "vitest";

import { ConstraintSchema, ProvenSchema, REASON_CODES, ReconcileInputSchema } from "../../src/engine/types";

const view = { id: "e1", artifactHash: "h1", specHash: "s1", constraintHash: "c1", origin: "SERVER_CHECK",
  proven: { kind: "EXACT", count: 1 }, trusted: true, complete: true };
const input = { constraint: { kind: "ELEMENT", profileCanonical: "p", elementId: "MedicationRequest.requester",
    min: 1, max: 1, representation: "SINGLE", valueKind: "complex", allowedTypes: ["Reference"] },
  targetSpecHash: "s1", currentArtifactHash: "h1", applicability: { status: "APPLICABLE" }, evidence: [view] };

test("accepts a well-formed input", () => {
  expect(ReconcileInputSchema.safeParse(input).success).toBe(true);
});

test("rejects string booleans", () => {
  expect(ReconcileInputSchema.safeParse({ ...input, evidence: [{ ...view, trusted: "false" }] }).success).toBe(false);
});

test("rejects unknown keys", () => {
  expect(ReconcileInputSchema.safeParse({ ...input, extra: 1 }).success).toBe(false);
});

test("rejects negative counts and max '1' as string", () => {
  expect(ProvenSchema.safeParse({ kind: "EXACT", count: -1 }).success).toBe(false);
  expect(ConstraintSchema.safeParse({ ...input.constraint, max: "1" }).success).toBe(false);
});

test("rejects inverted intervals and constraints, and unsafe integers", () => {
  expect(ProvenSchema.safeParse({ kind: "INTERVAL", min: 2, max: 1 }).success).toBe(false);
  expect(ConstraintSchema.safeParse({ ...input.constraint, min: 2, max: 1 }).success).toBe(false);
  expect(ProvenSchema.safeParse({ kind: "EXACT", count: 2 ** 53 }).success).toBe(false);
  expect(ProvenSchema.safeParse({ kind: "INTERVAL", min: 3, max: "*" }).success).toBe(true);
});

// The JSON form of an element, one value or an array, is part of an ELEMENT constraint.
test("an ELEMENT constraint needs representation SINGLE or ARRAY", () => {
  const withoutRepresentation = Object.fromEntries(Object.entries(input.constraint).filter(([key]) => key !== "representation"));
  expect(ConstraintSchema.safeParse(withoutRepresentation).success).toBe(false);
  expect(ConstraintSchema.safeParse({ ...input.constraint, representation: "LIST" }).success).toBe(false);
  expect(ConstraintSchema.safeParse({ ...input.constraint, representation: "ARRAY" }).success).toBe(true);
});

test("accepts INVALID_SHAPE observations and rejects unknown origins", () => {
  expect(ProvenSchema.safeParse({ kind: "INVALID_SHAPE", detail: "NOT_AN_OBJECT" }).success).toBe(true);
  expect(ReconcileInputSchema.safeParse({ ...input, evidence: [{ ...view, origin: "TRUST_ME" }] }).success).toBe(false);
});

const rule = { invariantKey: "inv-1", field: "intent", values: ["order"], validValues: ["order"] };

test("accepts a constraint with a conditional rule", () => {
  expect(ConstraintSchema.safeParse({ ...input.constraint, conditional: rule }).success).toBe(true);
});

// The plan's own test adds a key at the top level only; its type block asks for every object to
// be strict.
test.each([
  { where: "the constraint", value: { ...input, constraint: { ...input.constraint, extra: 1 } } },
  { where: "the conditional rule", value: { ...input, constraint: { ...input.constraint, conditional: { ...rule, extra: 1 } } } },
  { where: "the applicability", value: { ...input, applicability: { status: "APPLICABLE", extra: 1 } } },
  { where: "an evidence view", value: { ...input, evidence: [{ ...view, extra: 1 }] } },
  { where: "a proven observation", value: { ...input, evidence: [{ ...view, proven: { kind: "EXACT", count: 1, extra: 1 } }] } },
])("rejects an unknown key in $where", ({ value }) => {
  expect(ReconcileInputSchema.safeParse(value).success).toBe(false);
});

// The schema only validates. Identical copies pass here and are removed afterwards by
// dedupeEvidence().
test("rejects an evidence id that is reused with different content", () => {
  const sameIdOtherCount = { ...view, proven: { kind: "EXACT", count: 2 } };
  expect(ReconcileInputSchema.safeParse({ ...input, evidence: [view, sameIdOtherCount] }).success).toBe(false);
});

test("keeps identical copies of one evidence entry", () => {
  expect(ReconcileInputSchema.parse({ ...input, evidence: [view, { ...view }] }).evidence).toStrictEqual([view, view]);
});

// constraintHash is what binds an evidence entry to its constraint, so it has no default.
test("rejects an evidence view without constraintHash", () => {
  const viewWithoutConstraintHash = Object.fromEntries(Object.entries(view).filter(([key]) => key !== "constraintHash"));
  expect(ReconcileInputSchema.safeParse({ ...input, evidence: [viewWithoutConstraintHash] }).success).toBe(false);
});

test("VERSION_INCOMPATIBLE is a reason code (D-19)", () => {
  expect(REASON_CODES).toContain("VERSION_INCOMPATIBLE");
});

// The frontend imports engine modules, and a Node built-in cannot be bundled for
// the browser. canonical.ts brings in node:crypto, so none of these modules may import it.
// The rule also holds for a type import, which the scan below lists like any other, and
// registry-data.ts is under it because the Settings screen reads the registry from that file.
const MODULES_THE_FRONTEND_USES = ["types.ts", "canonical-json.ts", "registry-data.ts"];

test.each(MODULES_THE_FRONTEND_USES)("%s imports no Node built-in and not canonical.ts", (fileName) => {
  const source = readFileSync(new URL(`../../src/engine/${fileName}`, import.meta.url), "utf8");
  const specifiers = ts.preProcessFile(source, true, true).importedFiles.map((imported) => imported.fileName);
  expect(specifiers.filter((specifier) => isBuiltin(specifier) || /(^|\/)canonical(\.ts|\.js)?$/.test(specifier))).toEqual([]);
});
