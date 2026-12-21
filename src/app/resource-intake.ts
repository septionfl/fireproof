// The frontend uses this module to preview a paste, so it reaches no node:* module.
import { DEFAULT_COMPLEXITY_LIMITS } from "../engine/complexity-limits";
import { isIntentCode } from "../engine/explain";
import { MAX_REVISION_BYTES, utf8Bytes } from "./payload-bytes";

// An import makes one artifact of each resource, and a bundle holds at most this many artifacts.
export const MAX_RESOURCES_PER_IMPORT = 8;

// The server measures the bundle that an import builds, not only each resource. In it, four levels
// enclose a resource: the bundle, artifacts, the artifact and revisions. The bundle adds its own
// values, most of them in the two definitions, and some for each resource. A test counts real
// bundles, so these numbers change when the bundle does.
export const RESOURCE_DEPTH_IN_BUNDLE = 4;
export const BUNDLE_NODES_BASE = 6883;
export const BUNDLE_NODES_PER_RESOURCE = 15;

const MAX_RESOURCE_DEPTH = DEFAULT_COMPLEXITY_LIMITS.maxDepth - RESOURCE_DEPTH_IN_BUNDLE;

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
const nestedTooDeeply = (position: number): string =>
  `MedicationRequest ${String(position)} is nested too deeply. The limit is ${String(MAX_RESOURCE_DEPTH)} levels.`;
const tooManyValues = (position: number): string => `MedicationRequest ${String(position)} has too many values.`;
const numberTooLarge = (position: number): string => `MedicationRequest ${String(position)} has a number that is too large.`;
const TOO_MANY_VALUES_TOGETHER = "These MedicationRequest resources have too many values together.";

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

type Complexity = { kind: "WITHIN_LIMITS"; nodes: number } | { kind: "TOO_MANY_VALUES" } | { kind: "NUMBER_TOO_LARGE" } | { kind: "TOO_DEEP" };

// The checks of assertJsonComplexity in the same order, with a stack in place of recursion. The
// depth is the part of the limit that a resource has in the bundle of its import. JSON.parse reads
// nesting far deeper than a recursive walk can follow, and JSON.stringify is such a walk. So this
// check comes before any measure of size.
function complexityOf(value: unknown): Complexity {
  const stack: { node: unknown; enclosingContainers: number }[] = [{ node: value, enclosingContainers: 0 }];
  let nodes = 0;
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    nodes += 1;
    if (nodes > DEFAULT_COMPLEXITY_LIMITS.maxNodes) {
      return { kind: "TOO_MANY_VALUES" };
    }
    const { node, enclosingContainers } = next;
    // JSON.parse reads 1e999 as Infinity, which the server refuses.
    if (typeof node === "number" && !Number.isFinite(node)) {
      return { kind: "NUMBER_TOO_LARGE" };
    }
    if (typeof node !== "object" || node === null) {
      continue;
    }
    const depth = enclosingContainers + 1;
    if (depth > MAX_RESOURCE_DEPTH) {
      return { kind: "TOO_DEEP" };
    }
    // Pushed last to first, so the first member is visited first, as the recursion visits it.
    const members: unknown[] = Array.isArray(node) ? node : Object.values(node);
    for (let index = members.length - 1; index >= 0; index -= 1) {
      stack.push({ node: members[index], enclosingContainers: depth });
    }
  }
  return { kind: "WITHIN_LIMITS", nodes };
}

// The first resource that a check of complexity refuses, or the count of values of them all.
function complexityOfAll(resources: readonly Record<string, unknown>[]): { ok: true; nodes: number } | { ok: false; message: string } {
  let nodes = 0;
  for (const [index, resource] of resources.entries()) {
    const complexity = complexityOf(resource);
    switch (complexity.kind) {
      case "TOO_MANY_VALUES":
        return { ok: false, message: tooManyValues(index + 1) };
      case "NUMBER_TOO_LARGE":
        return { ok: false, message: numberTooLarge(index + 1) };
      case "TOO_DEEP":
        return { ok: false, message: nestedTooDeeply(index + 1) };
      case "WITHIN_LIMITS":
        nodes += complexity.nodes;
    }
  }
  return { ok: true, nodes };
}

// A searchset Bundle is opened one level only. A Bundle inside it stays one resource, which the
// import then skips, so nesting cannot multiply the work. FHIR leaves entry out of a Bundle that
// holds nothing, such as the answer to a search that found nothing.
function itemsOfBundle(bundle: Record<string, unknown>): Items {
  const { entry } = bundle;
  if (entry === undefined) {
    return { ok: true, items: [] };
  }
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
  const complexity = complexityOfAll(resources);
  if (!complexity.ok) {
    return complexity;
  }
  const largeAt = resources.findIndex((resource) => utf8Bytes(JSON.stringify(resource)) > MAX_REVISION_BYTES);
  if (largeAt !== -1) {
    return { ok: false, message: tooLarge(largeAt + 1) };
  }
  // The limits of each resource come first, so a message names the resource when one is at fault.
  if (complexity.nodes + BUNDLE_NODES_BASE + resources.length * BUNDLE_NODES_PER_RESOURCE > DEFAULT_COMPLEXITY_LIMITS.maxNodes) {
    return { ok: false, message: TOO_MANY_VALUES_TOGETHER };
  }
  return { ok: true, resources, skipped };
}

export function describeResources(resources: readonly Record<string, unknown>[]): ResourceLine[] {
  return resources.map((resource, index) => {
    const { intent, requester } = resource;
    return {
      position: index + 1,
      intent: isIntentCode(intent) ? intent : undefined,
      hasRequester: requester !== undefined && requester !== null,
    };
  });
}
