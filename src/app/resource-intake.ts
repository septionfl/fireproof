// The frontend uses this module to preview a paste, so it reaches no node:* module.
import { SUPPORTED_INVARIANTS } from "../engine/registry-data";
import { MAX_REVISION_BYTES, utf8Bytes } from "./payload-bytes";

// An import makes one artifact of each resource, and a bundle holds at most this many artifacts.
export const MAX_RESOURCES_PER_IMPORT = 8;

export type ResourceIntake = { ok: true; resources: Record<string, unknown>[]; skipped: number } | { ok: false; message: string };

export type ResourceLine = { position: number; intent: string | undefined; hasRequester: boolean };

// Messages name positions and limits only. A pasted value never goes into one, because the text
// may hold data that must not be shown back or logged.
const EMPTY = "Paste at least one MedicationRequest resource.";
const NOT_JSON = "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line.";
const lineNotJson = (line: number): string => `Line ${String(line)} isn't valid JSON.`;
const itemNotResource = (position: number): string => `Item ${String(position)} isn't a FHIR resource. Each item needs a resourceType.`;
const bundleEntryWithoutResource = (position: number): string => `Bundle entry ${String(position)} has no resource.`;

function noMedicationRequest(skipped: number): string {
  if (skipped === 0) {
    return "No MedicationRequest found.";
  }
  return `No MedicationRequest found. ${String(skipped)} ${skipped === 1 ? "other resource was skipped." : "other resources were skipped."}`;
}

const tooMany = (count: number): string =>
  `Up to ${String(MAX_RESOURCES_PER_IMPORT)} MedicationRequest resources per import. This text has ${String(count)}.`;
const tooLarge = (position: number): string => `MedicationRequest ${String(position)} is larger than 100 KB.`;

// The codes that FHIR R4 allows for MedicationRequest.intent. Any other value is shown as missing,
// so the preview never repeats a pasted value that is not a code.
const INTENT_CODES = SUPPORTED_INVARIANTS.at(0)?.rule.validValues ?? [];

// Values come from JSON text, where an object that is not an array is a plain one.
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Items = { ok: true; items: unknown[] } | { ok: false; message: string };

function parsedJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

// A searchset Bundle is opened one level only. A Bundle inside it stays one resource, which the
// import then skips, so nesting cannot multiply the work.
function itemsOfBundle(bundle: Record<string, unknown>): Items {
  const { entry } = bundle;
  if (!Array.isArray(entry)) {
    return { ok: false, message: itemNotResource(1) };
  }
  const items: unknown[] = [];
  for (const [index, element] of entry.entries()) {
    const resource: unknown = isJsonObject(element) ? element.resource : undefined;
    if (!isJsonObject(resource)) {
      return { ok: false, message: bundleEntryWithoutResource(index + 1) };
    }
    items.push(resource);
  }
  return { ok: true, items };
}

function itemsOfValue(value: unknown): Items {
  if (Array.isArray(value)) {
    return { ok: true, items: value };
  }
  if (!isJsonObject(value)) {
    return { ok: false, message: itemNotResource(1) };
  }
  return value.resourceType === "Bundle" ? itemsOfBundle(value) : { ok: true, items: [value] };
}

// NDJSON counts lines in the text as pasted, empty ones included, so a line number matches the
// editor. trim() drops a carriage return and a byte order mark.
function itemsOfLines(text: string): Items {
  const lines = text.split(/\r?\n/).map((line, index) => ({ number: index + 1, text: line.trim() }));
  const filled = lines.filter((line) => line.text.length > 0);
  if (filled.length === 1) {
    return { ok: false, message: NOT_JSON };
  }
  const items: unknown[] = [];
  for (const line of filled) {
    const parsed = parsedJson(line.text);
    if (!parsed.ok) {
      return { ok: false, message: lineNotJson(line.number) };
    }
    items.push(parsed.value);
  }
  return { ok: true, items };
}

export function parseMedicationRequests(text: string): ResourceIntake {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: EMPTY };
  }
  const whole = parsedJson(trimmed);
  const parsed = whole.ok ? itemsOfValue(whole.value) : itemsOfLines(text);
  if (!parsed.ok) {
    return parsed;
  }
  const resources: Record<string, unknown>[] = [];
  let skipped = 0;
  for (const [index, item] of parsed.items.entries()) {
    if (!isJsonObject(item) || typeof item.resourceType !== "string") {
      return { ok: false, message: itemNotResource(index + 1) };
    }
    if (item.resourceType === "MedicationRequest") {
      resources.push(item);
    } else {
      skipped += 1;
    }
  }
  if (resources.length === 0) {
    return { ok: false, message: noMedicationRequest(skipped) };
  }
  if (resources.length > MAX_RESOURCES_PER_IMPORT) {
    return { ok: false, message: tooMany(resources.length) };
  }
  const largeAt = resources.findIndex((resource) => utf8Bytes(JSON.stringify(resource)) > MAX_REVISION_BYTES);
  if (largeAt !== -1) {
    return { ok: false, message: tooLarge(largeAt + 1) };
  }
  return { ok: true, resources, skipped };
}

export function describeResources(resources: readonly Record<string, unknown>[]): ResourceLine[] {
  return resources.map((resource, index) => {
    const { intent, requester } = resource;
    return {
      position: index + 1,
      intent: typeof intent === "string" && INTENT_CODES.includes(intent) ? intent : undefined,
      hasRequester: requester !== undefined && requester !== null,
    };
  });
}
