import { z } from "zod";

import { hashJson } from "./canonical";
import type { ElementDef, InvariantDef, SpecSnapshot } from "./types";

type SpecValidationCode =
  | "NOT_STRUCTURE_DEFINITION"
  | "MISSING_IDENTITY"
  | "INVALID_IDENTIFIER"
  | "MISSING_SNAPSHOT"
  | "DUPLICATE_ELEMENT"
  | "INVALID_CARDINALITY"
  | "CONFLICTING_INVARIANT"
  | "TOO_COMPLEX"
  | "NON_FINITE_NUMBER";

// The message reaches the user as INPUT_INVALID. Each code therefore has one fixed text, which
// carries no value and no path taken from the input.
const SPEC_VALIDATION_MESSAGES: Record<SpecValidationCode, string> = {
  NOT_STRUCTURE_DEFINITION: "The JSON is not a valid StructureDefinition.",
  MISSING_IDENTITY: "StructureDefinition must have url, version, type, kind, derivation and fhirVersion.",
  INVALID_IDENTIFIER: "StructureDefinition has a url, version or element id that is not a valid identifier.",
  MISSING_SNAPSHOT:
    "StructureDefinition has no snapshot. Generate a snapshot (for example with SUSHI or the IG Publisher) before importing.",
  DUPLICATE_ELEMENT: "StructureDefinition snapshot has two elements with the same id.",
  INVALID_CARDINALITY: "StructureDefinition snapshot has an element with an invalid min or max.",
  CONFLICTING_INVARIANT: "StructureDefinition snapshot defines one invariant key in two different ways.",
  TOO_COMPLEX: "The JSON is nested too deeply or has too many values (limit: 25 levels, 50,000 values).",
  NON_FINITE_NUMBER: "A number in the JSON is too large or not finite.",
};

export class SpecValidationError extends Error {
  readonly code: SpecValidationCode;

  constructor(code: SpecValidationCode) {
    super(SPEC_VALIDATION_MESSAGES[code]);
    this.name = "SpecValidationError";
    this.code = code;
  }
}

// A depth above 25 or more than 50.000 nodes is too complex. The TOO_COMPLEX message
// names both numbers, so the two change together.
const DEFAULT_COMPLEXITY_LIMITS = { maxDepth: 25, maxNodes: 50_000 };

// Depth counts the objects and arrays around a value, the value itself included, so [[0]] has
// depth 2. A node is any value: the root, every container and every scalar.
// The recursion goes no deeper than maxDepth.
// The guard is for what JSON.parse returns. A value that JSON text cannot hold, such as an
// undefined array element, is not rejected here: it comes from a bug in the caller, and The code keeps
// the TypeError that hashJson throws for it apart from input errors.
export function assertJsonComplexity(
  value: unknown,
  limits: { maxDepth: number; maxNodes: number } = DEFAULT_COMPLEXITY_LIMITS,
): void {
  let nodeCount = 0;
  const visit = (node: unknown, enclosingContainers: number): void => {
    nodeCount += 1;
    if (nodeCount > limits.maxNodes) {
      throw new SpecValidationError("TOO_COMPLEX");
    }
    // JSON.parse reads 1e999 as Infinity, for which canonical JSON has no form.
    if (typeof node === "number" && !Number.isFinite(node)) {
      throw new SpecValidationError("NON_FINITE_NUMBER");
    }
    if (typeof node !== "object" || node === null) {
      return;
    }
    const depth = enclosingContainers + 1;
    if (depth > limits.maxDepth) {
      throw new SpecValidationError("TOO_COMPLEX");
    }
    const members: unknown[] = Array.isArray(node) ? node : Object.values(node);
    for (const member of members) {
      visit(member, depth);
    }
  };
  visit(value, 0);
}

// These identifiers reach the UI and the Rovo output, so free text must not
// pass as one. The element id pattern is the plan's without the backslash before "[", which
// no-useless-escape rejects inside a character class; it matches the same characters.
const CANONICAL_PATTERN = /^https?:\/\/\S{1,200}$/;
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,40}$/;
const ELEMENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9.[\]:_-]{0,199}$/;

// otherHash covers every field of an element that is not listed here. extension is
// not listed, because an extension on a definition can carry meaning (V12-05).
export const IGNORED_ELEMENT_FIELDS: readonly string[] = [
  "id",
  "path",
  "min",
  "max",
  "constraint",
  "condition",
  "short",
  "definition",
  "comment",
  "requirements",
  "alias",
  "mapping",
  "base",
  "isSummary",
  "meaningWhenMissing",
  "example",
];

// Zod 4. These are not strict objects, because a StructureDefinition has many fields that
// are not read here.
const CardinalitySchema = z.object({
  min: z.int().nonnegative(),
  max: z.union([
    z.literal("*"),
    z
      .string()
      .regex(/^\d+$/)
      .transform((digits) => Number(digits))
      .pipe(z.int()),
  ]),
});

const InvariantSchema = z.object({ key: z.string(), severity: z.string(), human: z.string(), expression: z.string() });

const ElementPartsSchema = z.object({
  type: z.array(z.object({ code: z.string() })).optional(),
  condition: z.array(z.string()).optional(),
  constraint: z.array(InvariantSchema).optional(),
});

type NormalizedElement = { element: ElementDef; ownInvariants: z.infer<typeof InvariantSchema>[] };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIdentityText(value: unknown): string {
  if (typeof value !== "string") {
    throw new SpecValidationError("MISSING_IDENTITY");
  }
  return value;
}

function readSnapshotElements(snapshot: unknown): unknown[] {
  if (!isJsonObject(snapshot) || !Array.isArray(snapshot.element) || snapshot.element.length === 0) {
    throw new SpecValidationError("MISSING_SNAPSHOT");
  }
  return snapshot.element;
}

function normalizeElement(rawElement: unknown): NormalizedElement {
  const parts = ElementPartsSchema.safeParse(rawElement);
  if (!isJsonObject(rawElement) || !parts.success) {
    throw new SpecValidationError("NOT_STRUCTURE_DEFINITION");
  }
  const { id } = rawElement;
  if (typeof id !== "string" || !ELEMENT_ID_PATTERN.test(id)) {
    throw new SpecValidationError("INVALID_IDENTIFIER");
  }
  const cardinality = CardinalitySchema.safeParse(rawElement);
  if (!cardinality.success || (cardinality.data.max !== "*" && cardinality.data.min > cardinality.data.max)) {
    throw new SpecValidationError("INVALID_CARDINALITY");
  }
  const hashedFields = Object.entries(rawElement).filter(([field]) => !IGNORED_ELEMENT_FIELDS.includes(field));
  return {
    element: {
      id,
      min: cardinality.data.min,
      max: cardinality.data.max,
      types: (parts.data.type ?? []).map((type) => type.code),
      condition: parts.data.condition ?? [],
      sliced: rawElement.slicing !== undefined,
      otherHash: hashJson(Object.fromEntries(hashedFields)),
    },
    ownInvariants: parts.data.constraint ?? [],
  };
}

// A key that comes back with the same expression and severity is
// one invariant with several owners. With another definition it is a conflict, which is reported
// and not hidden.
function collectInvariants(normalizedElements: readonly NormalizedElement[]): InvariantDef[] {
  const invariantsByKey = new Map<string, InvariantDef>();
  for (const { element, ownInvariants } of normalizedElements) {
    for (const { key, severity, human, expression } of ownInvariants) {
      const known = invariantsByKey.get(key);
      if (known === undefined) {
        invariantsByKey.set(key, { key, severity, human, expression, elementId: element.id, elementIds: [element.id] });
      } else if (known.expression !== expression || known.severity !== severity) {
        throw new SpecValidationError("CONFLICTING_INVARIANT");
      } else if (!known.elementIds.includes(element.id)) {
        known.elementIds.push(element.id);
      }
    }
  }
  return [...invariantsByKey.values()].map((invariant) => ({ ...invariant, elementIds: [...invariant.elementIds].sort() }));
}

export function normalizeSnapshot(raw: unknown): SpecSnapshot {
  assertJsonComplexity(raw);
  if (!isJsonObject(raw) || raw.resourceType !== "StructureDefinition") {
    throw new SpecValidationError("NOT_STRUCTURE_DEFINITION");
  }
  const canonical = readIdentityText(raw.url);
  const version = readIdentityText(raw.version);
  // resolveConstraint reads these four to decide whether it supports the definition.
  const type = readIdentityText(raw.type);
  const kind = readIdentityText(raw.kind);
  const derivation = readIdentityText(raw.derivation);
  const fhirVersion = readIdentityText(raw.fhirVersion);
  if (!CANONICAL_PATTERN.test(canonical) || !VERSION_PATTERN.test(version)) {
    throw new SpecValidationError("INVALID_IDENTIFIER");
  }
  const normalizedElements = readSnapshotElements(raw.snapshot).map(normalizeElement);
  const elements = normalizedElements.map(({ element }) => element);
  if (new Set(elements.map((element) => element.id)).size !== elements.length) {
    throw new SpecValidationError("DUPLICATE_ELEMENT");
  }
  const invariants = collectInvariants(normalizedElements);
  return { hash: hashJson(raw), canonical, version, type, kind, derivation, fhirVersion, elements, invariants };
}
