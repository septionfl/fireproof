// One validator for each complex type that the registry has, in place of one general rule for
// all complex types. A value counts only in the synthetic form that ContextGuard supports. Another
// FHIR form is not called wrong, it is just not counted.
// Each validator returns the detail of the INVALID_SHAPE observation for a value that does not
// count, and undefined for one that does.

const REFERENCE_KEYS: readonly string[] = ["reference", "type", "display"];
const DOSAGE_KEYS: readonly string[] = ["text", "sequence", "patientInstruction"];

// Relative reference pattern: a relative literal reference such as Practitioner/synthetic-1.
const RELATIVE_REFERENCE = /^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$/;

// The values are those of JSON text, where an object that is not an array is a plain one.
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isAbsentOrNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

// An absolute URL is a string that parses as a URL with no base, so one that only starts like a URL
// is malformed. The parser drops whitespace at both ends of its
// input, so a string that has some is no URL as it is written, and it is malformed too
//  (decided 9 Dec).
function isAbsoluteUrl(reference: string): boolean {
  return reference === reference.trim() && URL.canParse(reference);
}

// Four forms are unsupported: identifier-only, extension, logical reference and
// absolute URL. A logical reference is one with an identifier (FHIR R4, Reference.identifier), so
// the identifier covers the first and the third.
export function invalidReferenceDetail(value: unknown): "UNSUPPORTED_REFERENCE_FORM" | "MALFORMED_REFERENCE" | undefined {
  if (!isPlainObject(value)) {
    return "MALFORMED_REFERENCE";
  }
  const hasAbsoluteUrl = typeof value.reference === "string" && isAbsoluteUrl(value.reference);
  if (value.identifier !== undefined || value.extension !== undefined || hasAbsoluteUrl) {
    return "UNSUPPORTED_REFERENCE_FORM";
  }
  const supported =
    hasOnlyKeys(value, REFERENCE_KEYS) &&
    typeof value.reference === "string" &&
    RELATIVE_REFERENCE.test(value.reference) &&
    isAbsentOrNonEmptyString(value.type) &&
    isAbsentOrNonEmptyString(value.display);
  return supported ? undefined : "MALFORMED_REFERENCE";
}

export function invalidDosageDetail(value: unknown): "UNSUPPORTED_DOSAGE_FORM" | undefined {
  const supported =
    isPlainObject(value) &&
    hasOnlyKeys(value, DOSAGE_KEYS) &&
    isNonEmptyString(value.text) &&
    (value.sequence === undefined || Number.isSafeInteger(value.sequence)) &&
    isAbsentOrNonEmptyString(value.patientInstruction);
  return supported ? undefined : "UNSUPPORTED_DOSAGE_FORM";
}
