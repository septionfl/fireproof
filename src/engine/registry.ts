import { sha256Hex } from "./canonical";
import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "./registry-data";
import type { SupportedClaim, SupportedInvariant } from "./registry-data";
import type { InvariantDef } from "./types";

// The registry itself lives in registry-data.ts, which the frontend can use. The lookups are kept
// apart, because recognizeInvariant needs sha256Hex and canonical.ts brings in node:crypto.

// An invariant is recognized only when its profile, key and severity are the registered ones. Its
// expression must also match the registered one character for character, and it must belong to the
// registered element alone.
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
