import { createHash } from "node:crypto";

export function canonicalJson(value: unknown): string {
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError("canonical JSON has no form for a non-finite number");
      }
      return JSON.stringify(value);
    case "object":
      if (value === null) {
        return "null";
      }
      if (Array.isArray(value)) {
        return canonicalArray(value);
      }
      if (isPlainObject(value)) {
        return canonicalObject(value);
      }
      throw new TypeError("canonical JSON has no form for an object that is not a plain object");
    default:
      throw new TypeError(`canonical JSON has no form for a value of type ${typeof value}`);
  }
}

// An undefined element cannot be left out the way an undefined property is: the elements after it
// would shift. Writing null for it, as JSON.stringify does, would give [undefined] and [null] one
// hash, so it is rejected. Array.from rather than map,
// because map skips a hole and join would then write "[,1]".
function canonicalArray(elements: readonly unknown[]): string {
  return `[${Array.from(elements, (element) => canonicalJson(element)).join(",")}]`;
}

// sort() without a comparator orders by UTF-16 code unit, which no runtime or locale changes.

function canonicalObject(object: Record<string, unknown>): string {
  const members = Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${members.join(",")}}`;
}

// Object.keys shows nothing of a Date, Map or Set, so each would be written as {} and all of them
// would share one hash. The prototype is judged by its shape, not by identity with
// Object.prototype, so that JSON parsed in another realm still counts as plain.

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
