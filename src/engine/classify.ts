import { resolveConstraint } from "./constraint";
import { SUPPORTED_INVARIANTS } from "./registry-data";
import type { Change, ChangeClass, SpecSnapshot } from "./types";

type ClaimMappings = ReadonlyMap<string, "APPLICABLE" | "UNRESOLVED">;

type InvariantChange = Extract<Change, { key: string }>;

function classOfSupportedChange(elementId: string, mappings: ClaimMappings): ChangeClass {
  const mapping = mappings.get(elementId);
  if (mapping === undefined) {
    return "SUPPORTED_UNMAPPED";
  }
  return mapping === "APPLICABLE" ? "MAPPED_SUPPORTED" : "MAPPED_UNRESOLVED";
}

// An invariant event bears on the element that the registry says the invariant
// applies to, not on the element that defines it, and it is supported only when the event says so.
// The event is supported only when that element resolves to a constraint in the target and
// the constraint carries this invariant. Otherwise the engine does not evaluate what the event
// changes.
function elementOfSupportedInvariant(change: InvariantChange, target: SpecSnapshot): string | undefined {
  const registered = SUPPORTED_INVARIANTS.find(
    (invariant) => invariant.profileCanonical === target.canonical && invariant.key === change.key,
  );
  if (!change.supported || registered === undefined) {
    return undefined;
  }
  const constraint = resolveConstraint(target, registered.appliesTo);
  return constraint.kind === "ELEMENT" && constraint.conditional?.invariantKey === change.key ? registered.appliesTo : undefined;
}

// One switch over every type of change, so that each event is in exactly one
// class. The plan's signature has the source spec in ctx, and no rule reads it.
export function classifyChange(
  change: Change,
  ctx: { source: SpecSnapshot; target: SpecSnapshot; mappings: ClaimMappings },
): ChangeClass {
  switch (change.type) {
    case "CARDINALITY_CHANGED":
    case "CONDITION_CHANGED":
      return resolveConstraint(ctx.target, change.elementId).kind === "ELEMENT"
        ? classOfSupportedChange(change.elementId, ctx.mappings)
        : "NOT_EVALUATED";
    case "INVARIANT_ADDED":
    case "INVARIANT_CHANGED":
    case "INVARIANT_REMOVED": {
      const elementId = elementOfSupportedInvariant(change, ctx.target);
      return elementId === undefined ? "NOT_EVALUATED" : classOfSupportedChange(elementId, ctx.mappings);
    }
    case "ELEMENT_ADDED":
    case "ELEMENT_REMOVED":
    case "UNSUPPORTED_FIELD_CHANGED":
      return "NOT_EVALUATED";
    default:
      return change satisfies never;
  }
}
