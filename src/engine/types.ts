import { z } from "zod";

import { canonicalJson } from "./canonical-json";

export const VERDICTS = ["RETAINED", "VERIFIED", "REVALIDATE", "CONFLICT", "UNKNOWN", "NOT_APPLICABLE"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const REASON_CODES = [
  "EVIDENCE_ENTAILS_TARGET",
  "CURRENT_CHECK_PASSED",
  "CURRENT_CHECK_FAILED",
  "ARTIFACT_REVISION_CHANGED",
  "EVIDENCE_INSUFFICIENT",
  "PROVENANCE_UNTRUSTED",
  "APPLICABILITY_UNRESOLVED",
  "UNSUPPORTED_RULE",
  "CONTRADICTORY_EVIDENCE",
  "INTENT_UNRESOLVED",
  "AUTHORIZED_SCOPE_EXCLUSION",
  "INPUT_INVALID",
  "INVALID_SHAPE",
  // The assessment was created under other normalization or registry rules.
  "VERSION_INCOMPATIBLE",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type MaxCard = number | "*";

export type ElementDef = {
  id: string;
  min: number;
  max: MaxCard;
  types: string[];
  condition: string[];
  sliced: boolean;
  otherHash: string;
};

// An invariant that several elements carry is kept once: elementId is its first owner and
// elementIds lists all owners, sorted (V12-05).
export type InvariantDef = {
  key: string;
  severity: string;
  human: string;
  expression: string;
  elementId: string;
  elementIds: string[];
};

// A snapshot holds the content of a specification only. Where and when it was imported is
// kept with the assessment, so one definition from two bundles is stored once.
// Type, kind, derivation and fhirVersion let resolveConstraint refuse a definition that it
// does not support.
export type SpecSnapshot = {
  hash: string;
  canonical: string;
  version: string;
  type: string;
  kind: string;
  derivation: string;
  fhirVersion: string;
  elements: ElementDef[];
  invariants: InvariantDef[];
};

export type Card = { min: number; max: MaxCard };

// IMP-06: a change that the engine does not evaluate is still reported, so that it can be shown as
// not evaluated. supported says whether the registry recognizes the invariant, and
// UNSUPPORTED_FIELD_CHANGED stands for a change in the rest of the element definition, which
// otherHash covers. CG-11: a condition that changes is an event of its own, because the
// cardinality can stay the same when it does.
// diffSnapshots produces these, but the types are here and not in diff.ts, because
// the frontend describes changes and diff.ts reaches node:crypto through the registry
// lookups.
export type Change =
  | { type: "CARDINALITY_CHANGED"; elementId: string; from: Card; to: Card; direction: "TIGHTENED" | "RELAXED" | "MIXED" }
  | { type: "ELEMENT_ADDED" | "ELEMENT_REMOVED"; elementId: string }
  | { type: "INVARIANT_ADDED" | "INVARIANT_REMOVED" | "INVARIANT_CHANGED"; key: string; elementId: string; supported: boolean }
  | { type: "CONDITION_CHANGED"; elementId: string; from: string[]; to: string[] }
  | { type: "UNSUPPORTED_FIELD_CHANGED"; elementId: string };

// The first class says that the engine supports the change. Whether the evidence still holds
// is read from the verdict, so the class is not called evaluated.
// classifyChange gives these, but the type is here and not in classify.ts, because
// the frontend labels the classes and classify.ts reaches node:crypto through
// resolveConstraint.
export type ChangeClass = "MAPPED_SUPPORTED" | "MAPPED_UNRESOLVED" | "SUPPORTED_UNMAPPED" | "NOT_EVALUATED";

export type ConditionalRule = { invariantKey: string; field: "intent"; values: string[]; validValues: string[] };

// Representation is the JSON form of the element, one value or an array. The base FHIR
// element sets it, not max in the profile: an element that repeats in the base resource is an
// array even where a profile limits it to 0..1.
export type ElementConstraint = {
  kind: "ELEMENT";
  profileCanonical: string;
  elementId: string;
  min: number;
  max: MaxCard;
  representation: "SINGLE" | "ARRAY";
  valueKind: "primitive" | "complex";
  allowedTypes: string[];
  conditional?: ConditionalRule;
};

export type UnsupportedConstraint = { kind: "UNSUPPORTED"; profileCanonical: string; elementId: string; detail: string };

export type Constraint = ElementConstraint | UnsupportedConstraint;

// INVALID_SHAPE is an observation of its own, so a shape the evaluator cannot interpret is never
// counted as present (V12-04).
export type Proven =
  | { kind: "EXACT"; count: number; intent?: string }
  | { kind: "INTERVAL"; min: number; max: MaxCard; intent?: string }
  | { kind: "INVALID_SHAPE"; detail: string };

export type EvidenceOrigin = "SERVER_CHECK" | "ADMIN_ATTESTED" | "SIMULATED";

export type EvidenceView = {
  id: string;
  artifactHash: string;
  specHash: string;
  constraintHash: string;
  origin: EvidenceOrigin;
  proven: Proven;
  trusted: boolean;
  complete: boolean;
};

export type Applicability =
  | { status: "APPLICABLE" }
  | { status: "UNRESOLVED" }
  | { status: "EXCLUDED"; scopeRecordTrusted: boolean };

export type ReconcileInput = {
  constraint: Constraint;
  targetSpecHash: string;
  currentArtifactHash: string;
  applicability: Applicability;
  evidence: EvidenceView[];
};

// basis is the origin of the evidence the verdict rests on, and null when no evidence was used.
export type ReconcileResult = {
  verdict: Verdict;
  reasonCode: ReasonCode;
  evidenceIds: string[];
  basis: EvidenceOrigin | null;
};

// Zod 4 form of the plan's z.number().int().nonnegative().safe(); z.int() accepts safe
// integers only.
const CountSchema = z.int().nonnegative();
const MaxCardSchema = z.union([CountSchema, z.literal("*")]);

// Plan refinement 17 (IMP-01): min and max are checked against each other, not only one by one.
function rejectInvertedRange(range: { min: number; max: MaxCard }, ctx: z.core.$RefinementCtx): void {
  if (range.max !== "*" && range.min > range.max) {
    ctx.addIssue("min must not be greater than max");
  }
}

export const ProvenSchema: z.ZodType<Proven> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("EXACT"), count: CountSchema, intent: z.string().optional() }),
  z
    .strictObject({ kind: z.literal("INTERVAL"), min: CountSchema, max: MaxCardSchema, intent: z.string().optional() })
    .superRefine(rejectInvertedRange),
  z.strictObject({ kind: z.literal("INVALID_SHAPE"), detail: z.string() }),
]);

const ConditionalRuleSchema = z.strictObject({
  invariantKey: z.string(),
  field: z.literal("intent"),
  values: z.array(z.string()),
  validValues: z.array(z.string()),
});

export const ConstraintSchema: z.ZodType<Constraint> = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("ELEMENT"),
      profileCanonical: z.string(),
      elementId: z.string(),
      min: CountSchema,
      max: MaxCardSchema,
      representation: z.enum(["SINGLE", "ARRAY"]),
      valueKind: z.enum(["primitive", "complex"]),
      allowedTypes: z.array(z.string()),
      conditional: ConditionalRuleSchema.optional(),
    })
    .superRefine(rejectInvertedRange),
  z.strictObject({
    kind: z.literal("UNSUPPORTED"),
    profileCanonical: z.string(),
    elementId: z.string(),
    detail: z.string(),
  }),
]);

const EvidenceViewSchema = z.strictObject({
  id: z.string(),
  artifactHash: z.string(),
  specHash: z.string(),
  constraintHash: z.string(),
  origin: z.enum(["SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED"]),
  proven: ProvenSchema,
  trusted: z.boolean(),
  complete: z.boolean(),
});

const ApplicabilitySchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("APPLICABLE") }),
  z.strictObject({ status: z.literal("UNRESOLVED") }),
  z.strictObject({ status: z.literal("EXCLUDED"), scopeRecordTrusted: z.boolean() }),
]);

// An id that comes back with different content is corrupt data, so the parse fails. Equal
// copies stay in; dedupeEvidence() drops them after the parse.
function rejectReusedEvidenceId(input: ReconcileInput, ctx: z.core.$RefinementCtx): void {
  const firstCanonicalTextById = new Map<string, string>();
  for (const view of input.evidence) {
    const canonicalText = canonicalJson(view);
    const firstCanonicalText = firstCanonicalTextById.get(view.id);
    if (firstCanonicalText === undefined) {
      firstCanonicalTextById.set(view.id, canonicalText);
    } else if (firstCanonicalText !== canonicalText) {
      ctx.addIssue("an evidence id is reused with different content");
    }
  }
}

export const ReconcileInputSchema: z.ZodType<ReconcileInput> = z
  .strictObject({
    constraint: ConstraintSchema,
    targetSpecHash: z.string(),
    currentArtifactHash: z.string(),
    applicability: ApplicabilitySchema,
    evidence: z.array(EvidenceViewSchema),
  })
  .superRefine(rejectReusedEvidenceId);
