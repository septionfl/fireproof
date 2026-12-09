import { sha256Hex } from "./canonical";
import type { ConditionalRule, InvariantDef } from "./types";

// This file is the contract of what ContextGuard evaluates (V12-05). A change to it needs a new
// REGISTRY_VERSION.
export type SupportedInvariant = {
  profileCanonical: string;
  key: string;
  severity: "error";
  expressionHash: string;
  ownerElementId: string;
  appliesTo: string;
  rule: ConditionalRule;
};

// Representation comes from the base FHIR element (base.max "1" is SINGLE, anything else is
// ARRAY), so it is set here and not read from max in the profile.
export type SupportedClaim = {
  profileCanonical: string;
  elementId: string;
  valueKind: "primitive" | "complex";
  representation: "SINGLE" | "ARRAY";
  allowedTypes: readonly string[];
  invariantKeys: readonly string[];
};

const US_CORE_MEDICATION_REQUEST = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";
const SYNTHETIC_MEDICATION_REQUEST = "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest";

export const SUPPORTED_INVARIANTS: readonly SupportedInvariant[] = [
  {
    profileCanonical: US_CORE_MEDICATION_REQUEST,
    key: "us-core-21",
    severity: "error",
    // The SHA-256 of the expression in the bundled 6.1.0 profile, character for character.
    // The expression there has no space in "'reflex-order'or".
    expressionHash: "2bb1041af6b67c408fb77491d390075a8e8aab1807e96eb0d26da4f381d6ea81",
    ownerElementId: "MedicationRequest",
    appliesTo: "MedicationRequest.requester",
    rule: {
      invariantKey: "us-core-21",
      field: "intent",
      values: ["order", "original-order", "reflex-order", "filler-order", "instance-order"],
      // The codes of the required binding of MedicationRequest.intent in FHIR R4. The
      // bundled 6.1.0 profile lists the same eight in the short text of that element.
      validValues: ["proposal", "plan", "order", "original-order", "reflex-order", "filler-order", "instance-order", "option"],
    },
  },
];

export const SUPPORTED_CLAIMS: readonly SupportedClaim[] = [
  {
    profileCanonical: US_CORE_MEDICATION_REQUEST,
    elementId: "MedicationRequest.requester",
    valueKind: "complex",
    representation: "SINGLE",
    allowedTypes: ["Reference"],
    invariantKeys: ["us-core-21"],
  },
  {
    profileCanonical: SYNTHETIC_MEDICATION_REQUEST,
    elementId: "MedicationRequest.dosageInstruction",
    valueKind: "complex",
    representation: "ARRAY",
    allowedTypes: ["Dosage"],
    invariantKeys: [],
  },
];

// An invariant is recognized only when its profile, key and severity
// are the registered ones, its expression is the registered one character for character, and it
// belongs to the registered element alone.
export function recognizeInvariant(invariant: InvariantDef, profileCanonical: string): SupportedInvariant | undefined {
  return SUPPORTED_INVARIANTS.find(
    (supported) =>
      supported.profileCanonical === profileCanonical &&
      supported.key === invariant.key &&
      supported.severity === invariant.severity &&
      supported.expressionHash === sha256Hex(invariant.expression) &&
      invariant.elementIds.length === 1 &&
      invariant.elementIds[0] === supported.ownerElementId,
  );
}

export function findSupportedClaim(profileCanonical: string, elementId: string): SupportedClaim | undefined {
  return SUPPORTED_CLAIMS.find((claim) => claim.profileCanonical === profileCanonical && claim.elementId === elementId);
}
