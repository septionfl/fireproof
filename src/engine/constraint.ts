import { hashJson } from "./canonical";
import { findSupportedClaim, recognizeInvariant } from "./registry";
import type { SupportedClaim, SupportedInvariant } from "./registry-data";
import type {
  ConditionalRule,
  Constraint,
  ElementConstraint,
  ElementDef,
  InvariantDef,
  SpecSnapshot,
  UnsupportedConstraint,
} from "./types";

// Only these two complex types get a shape validator, so a value of another complex type
// could not be counted.
const COMPLEX_TYPES_WITH_SHAPE_VALIDATOR: readonly string[] = ["Reference", "Dosage"];

// A root-level element id has exactly one dot and no ":". The candidates for Case T are taken from
// these.
export function isRootLevel(elementId: string): boolean {
  return elementId.split(".").length === 2 && !elementId.includes(":");
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((member, index) => member === sortedRight[index]);
}

type ConditionCheck = { recognized: true; conditions: SupportedInvariant[] } | { recognized: false; key: string };

// Rule 5 of the plan: every condition key of the element must be listed by the claim, recognized in
// this profile, and registered for this element.
function recognizeConditions(spec: SpecSnapshot, element: ElementDef, claim: SupportedClaim): ConditionCheck {
  const conditions: SupportedInvariant[] = [];
  for (const key of new Set(element.condition)) {
    const invariant = spec.invariants.find((candidate) => candidate.key === key);
    const supported = invariant === undefined ? undefined : recognizeInvariant(invariant, spec.canonical);
    if (supported === undefined || supported.appliesTo !== element.id || !claim.invariantKeys.includes(key)) {
      return { recognized: false, key };
    }
    conditions.push(supported);
  }
  return { recognized: true, conditions };
}

// Rule 6 of the plan: a registered rule that the definition still has, but that the element no
// longer points to, must not be ignored silently.
function unlinkedInvariantKey(spec: SpecSnapshot, element: ElementDef, claim: SupportedClaim): string | undefined {
  return claim.invariantKeys.find(
    (key) => spec.invariants.some((invariant) => invariant.key === key) && !element.condition.includes(key),
  );
}

// A claim is read only from a profile (derivation constraint) on an R4 resource whose type
// starts the element id. The prefix "4.0." keeps R4B (4.3.0) and R5 out.
function isSupportedSpec(spec: SpecSnapshot, elementId: string): boolean {
  return (
    spec.type === elementId.split(".")[0] &&
    spec.kind === "resource" &&
    spec.derivation === "constraint" &&
    spec.fhirVersion.startsWith("4.0.")
  );
}

// An error invariant on any element that is not registered for this profile and names the
// element may bind it with a rule that ContextGuard does not evaluate. The rule calls for the name as
// a whole word (\brequester\b). Comparing the words of the expression gives the same answer
// without a pattern built from an element id.
function unregisteredInvariantNaming(spec: SpecSnapshot, elementId: string): InvariantDef | undefined {
  const elementName = elementId.slice(elementId.lastIndexOf(".") + 1);
  return spec.invariants.find(
    (invariant) =>
      invariant.severity === "error" &&
      recognizeInvariant(invariant, spec.canonical) === undefined &&
      invariant.expression.split(/\W+/).includes(elementName),
  );
}

// The registry is frozen and a constraint is plain data, so the constraint gets its own arrays.
function copyOfRule(rule: SupportedInvariant["rule"]): ConditionalRule {
  return { ...rule, values: [...rule.values], validValues: [...rule.validValues] };
}

// The rules are applied in the plan's order, and the first one that fails gives the detail.
export function resolveConstraint(spec: SpecSnapshot, elementId: string): Constraint {
  const unsupported = (detail: string): UnsupportedConstraint => ({
    kind: "UNSUPPORTED",
    profileCanonical: spec.canonical,
    elementId,
    detail,
  });

  const element = spec.elements.find((candidate) => candidate.id === elementId);
  if (element === undefined) {
    return unsupported("ELEMENT_NOT_IN_SPEC");
  }
  const claim = findSupportedClaim(spec.canonical, elementId);
  if (claim === undefined) {
    return unsupported("NOT_IN_REGISTRY");
  }
  if (element.sliced) {
    return unsupported("SLICED_ELEMENT");
  }
  if (!sameMembers(element.types, claim.allowedTypes)) {
    return unsupported("TYPE_MISMATCH");
  }
  const conditionCheck = recognizeConditions(spec, element, claim);
  if (!conditionCheck.recognized) {
    return unsupported(`UNRECOGNIZED_INVARIANT:${conditionCheck.key}`);
  }
  const unlinkedKey = unlinkedInvariantKey(spec, element, claim);
  if (unlinkedKey !== undefined) {
    return unsupported(`INVARIANT_NOT_LINKED:${unlinkedKey}`);
  }
  if (conditionCheck.conditions.length > 1) {
    return unsupported("MULTIPLE_CONDITIONS");
  }
  const condition = conditionCheck.conditions.at(0);
  // Rule 8 of the plan.
  if (condition !== undefined && element.max === 0) {
    return unsupported("EMPTY_EFFECTIVE_CONSTRAINT");
  }

  // The validation rules add the next three guards. They follow the plan's rules, which keeps the details
  // that the plan's tests expect: a profile under another canonical is NOT_IN_REGISTRY, and the
  // invariant guard would answer first for it.
  if (claim.valueKind === "complex" && !claim.allowedTypes.every((type) => COMPLEX_TYPES_WITH_SHAPE_VALIDATOR.includes(type))) {
    return unsupported("TYPE_NOT_SUPPORTED");
  }
  if (!isSupportedSpec(spec, elementId)) {
    return unsupported("SPEC_NOT_SUPPORTED");
  }
  const unregisteredInvariant = unregisteredInvariantNaming(spec, elementId);
  if (unregisteredInvariant !== undefined) {
    return unsupported(`UNRECOGNIZED_INVARIANT:${unregisteredInvariant.key}`);
  }

  const constraint: ElementConstraint = {
    kind: "ELEMENT",
    profileCanonical: spec.canonical,
    elementId,
    min: element.min,
    max: element.max,
    representation: claim.representation,
    valueKind: claim.valueKind,
    allowedTypes: [...claim.allowedTypes],
  };
  return condition === undefined ? constraint : { ...constraint, conditional: copyOfRule(condition.rule) };
}

export function constraintHash(constraint: Constraint): string {
  return hashJson(constraint);
}
