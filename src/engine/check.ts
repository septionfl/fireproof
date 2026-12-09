import { invalidDosageDetail, invalidReferenceDetail, isNonEmptyString, isPlainObject } from "./shapes";
import type { ElementConstraint, Proven } from "./types";

type CheckInputCode = "NOT_A_RESOURCE" | "RESOURCE_TYPE_MISMATCH";

// The app layer turns this error into an InputError, and the handler shows its
// message to the user as INPUT_INVALID. The text is the plan's for a revision that
// is not a resource of the right type. The type that it names comes from the rule, so
// the message carries nothing from the input (AUD-15).
export class CheckInputError extends Error {
  readonly code: CheckInputCode;

  constructor(code: CheckInputCode, resourceType: string) {
    super(`Revision must be a ${resourceType} resource.`);
    this.name = "CheckInputError";
    this.code = code;
  }
}

type ElementObservation = { kind: "EXACT"; count: number } | { kind: "INVALID_SHAPE"; detail: string };

function counted(count: number): ElementObservation {
  return { kind: "EXACT", count };
}

function invalidShape(detail: string): ElementObservation {
  return { kind: "INVALID_SHAPE", detail };
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

type ItemValidator = (item: unknown) => string | undefined;

// Reference and Dosage have a validator. resolveConstraint gives no ELEMENT constraint with
// another complex type, so a constraint that has one did not come from it.
function itemValidatorOf(type: string): ItemValidator | undefined {
  switch (type) {
    case "Reference":
      return invalidReferenceDetail;
    case "Dosage":
      return invalidDosageDetail;
    default:
      return undefined;
  }
}

// The count is the number of valid items, whatever max is. Only relate compares it with the
// cardinality.
function observeItems(items: readonly unknown[], invalidItemDetail: ItemValidator): ElementObservation {
  for (const item of items) {
    if (item === null) {
      return invalidShape("NULL_IN_ARRAY");
    }
    const detail = invalidItemDetail(item);
    if (detail !== undefined) {
      return invalidShape(detail);
    }
  }
  return counted(items.length);
}

function observeComplex(value: unknown, extensionPair: unknown, constraint: ElementConstraint): ElementObservation {
  // A type without a validator is refused before
  // the data is read, so that the engine gives no count, not even 0, for a type that it cannot
  // validate.
  const invalidItemDetail = itemValidatorOf(constraint.allowedTypes[0]);
  if (invalidItemDetail === undefined) {
    return invalidShape("TYPE_NOT_SUPPORTED");
  }
  // Plan refinement 35: only a primitive has a _name property beside it.
  if (extensionPair !== undefined) {
    return invalidShape("EXTENSION_PAIR_ON_COMPLEX");
  }
  if (isAbsent(value)) {
    return counted(0);
  }
  // Representation says whether the JSON has one value or an array, not max.
  if (constraint.representation === "SINGLE") {
    return Array.isArray(value) ? invalidShape("ARRAY_FOR_SINGLE") : observeItems([value], invalidItemDetail);
  }
  if (!Array.isArray(value)) {
    return invalidShape("NOT_AN_ARRAY");
  }
  // FHIR JSON has no empty array.
  return value.length === 0 ? invalidShape("EMPTY_ARRAY") : observeItems(value, invalidItemDetail);
}

// The rule uses this one pattern for date, dateTime and instant.
const DATE_OR_TIME = /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?)?)?$/;

type ValueCheck = (value: unknown) => boolean;

function isDateOrTime(value: unknown): boolean {
  return typeof value === "string" && DATE_OR_TIME.test(value);
}

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean";
}

function isSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value);
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

// The check of a value for each primitive type that the plan lists. Another type has
// none.
function valueCheckOf(type: string): ValueCheck | undefined {
  switch (type) {
    case "date":
    case "dateTime":
    case "instant":
      return isDateOrTime;
    case "string":
    case "code":
    case "uri":
    case "url":
    case "canonical":
    case "id":
    case "markdown":
      return isNonEmptyString;
    case "boolean":
      return isBoolean;
    case "integer":
    case "positiveInt":
    case "unsignedInt":
      return isSafeInteger;
    case "decimal":
      return isFiniteNumber;
    default:
      return undefined;
  }
}

// The pair of a primitive is valid with a non-empty extension list or with an id.
function isExtensionPair(extensionPair: unknown): boolean {
  return (
    isPlainObject(extensionPair) &&
    ((Array.isArray(extensionPair.extension) && extensionPair.extension.length > 0) || typeof extensionPair.id === "string")
  );
}

// A position is there when its value or its pair is valid. A value or a pair that is
// given and not valid makes the shape invalid, whatever the other one is, so that such a position
// is never counted.
function invalidPositionDetail(isValidValue: ValueCheck, value: unknown, extensionPair: unknown): string | undefined {
  if (!isAbsent(value) && !isValidValue(value)) {
    return "BAD_VALUE";
  }
  return isAbsent(extensionPair) || isExtensionPair(extensionPair) ? undefined : "BAD_EXTENSION_PAIR";
}

function isEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

// The values and the pairs of an array of primitives are two arrays, and one position
// is the same index in both. null stands at a position for the one that is absent, so a position
// where both are null holds nothing.
function observePrimitiveArray(value: unknown, extensionPair: unknown, isValidValue: ValueCheck): ElementObservation {
  if (isEmptyArray(value) || isEmptyArray(extensionPair)) {
    return invalidShape("EMPTY_ARRAY");
  }
  const values = isAbsent(value) ? [] : value;
  const pairs = isAbsent(extensionPair) ? [] : extensionPair;
  if (!Array.isArray(values)) {
    return invalidShape("NOT_AN_ARRAY");
  }
  if (!Array.isArray(pairs)) {
    return invalidShape("BAD_EXTENSION_PAIR");
  }
  const positionCount = Math.max(values.length, pairs.length);
  for (let position = 0; position < positionCount; position += 1) {
    const positionValue: unknown = values[position];
    const positionPair: unknown = pairs[position];
    if (isAbsent(positionValue) && isAbsent(positionPair)) {
      return invalidShape("NULL_PAIR");
    }
    const detail = invalidPositionDetail(isValidValue, positionValue, positionPair);
    if (detail !== undefined) {
      return invalidShape(detail);
    }
  }
  return counted(positionCount);
}

function observePrimitive(value: unknown, extensionPair: unknown, constraint: ElementConstraint): ElementObservation {
  // As for a complex type, a type that the engine
  // cannot validate is refused before the data is read.
  const isValidValue = valueCheckOf(constraint.allowedTypes[0]);
  if (isValidValue === undefined) {
    return invalidShape("UNSUPPORTED_PRIMITIVE_TYPE");
  }
  // A value and its pair that are both null hold nothing. This is so for a single
  // value and for an array.
  if (value === null && extensionPair === null) {
    return invalidShape("NULL_PAIR");
  }
  if (constraint.representation === "ARRAY") {
    return observePrimitiveArray(value, extensionPair, isValidValue);
  }
  if (Array.isArray(value)) {
    return invalidShape("ARRAY_FOR_SINGLE");
  }
  const detail = invalidPositionDetail(isValidValue, value, extensionPair);
  if (detail !== undefined) {
    return invalidShape(detail);
  }
  // One null with no partner is counted as absent, as the plan does for a complex value.
  return counted(isAbsent(value) && isAbsent(extensionPair) ? 0 : 1);
}

// The resource must be an object whose resourceType is the first segment of the
// element id.
function fieldsOfResource(resource: unknown, elementId: string): Record<string, unknown> {
  const resourceType = elementId.split(".")[0];
  if (!isPlainObject(resource)) {
    throw new CheckInputError("NOT_A_RESOURCE", resourceType);
  }
  if (resource.resourceType !== resourceType) {
    throw new CheckInputError("RESOURCE_TYPE_MISMATCH", resourceType);
  }
  return resource;
}

// The shape is judged by valueKind and allowedTypes, not by what the JSON
// happens to hold. The property has the name that follows the first dot of the element id, and the
// extension pair of a primitive is the property with "_" before that name.
function observeFields(fields: Record<string, unknown>, constraint: ElementConstraint): ElementObservation {
  const name = constraint.elementId.slice(constraint.elementId.indexOf(".") + 1);
  const value = fields[name];
  const extensionPair = fields[`_${name}`];
  return constraint.valueKind === "complex"
    ? observeComplex(value, extensionPair, constraint)
    : observePrimitive(value, extensionPair, constraint);
}

export function observeElement(resource: unknown, constraint: ElementConstraint): ElementObservation {
  return observeFields(fieldsOfResource(resource, constraint.elementId), constraint);
}

// A conditional rule is compared by intent (relate), so an EXACT observation carries
// the intent of the resource when it is a string.
export function runTargetedCheck(resource: unknown, constraint: ElementConstraint): Proven {
  const fields = fieldsOfResource(resource, constraint.elementId);
  const observation = observeFields(fields, constraint);
  return observation.kind === "EXACT" && typeof fields.intent === "string" ? { ...observation, intent: fields.intent } : observation;
}
