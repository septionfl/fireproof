import { sha256Hex } from "./canonical";
import { SUPPORTED_CLAIMS, SUPPORTED_INVARIANTS } from "./registry-data";
import type { SupportedClaim, SupportedInvariant } from "./registry-data";
import type { InvariantDef } from "./types";

// The registry itself is in registry-data.ts, which the frontend can use. The lookups are
// apart from it, because recognizeInvariant needs sha256Hex and canonical.ts brings in
// node:crypto.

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
