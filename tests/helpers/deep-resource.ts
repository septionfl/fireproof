import { BUNDLE_NODES_BASE, BUNDLE_NODES_PER_RESOURCE } from "../../src/app/resource-intake";
import { DEFAULT_COMPLEXITY_LIMITS } from "../../src/engine/complexity-limits";

// About 300 KB, below the 400 KB that an import takes. JSON.parse reads this depth, while a
// recursive walk of the parsed value runs out of call stack.
export const DEEPLY_NESTED_RESOURCE_TEXT = `{"resourceType":"MedicationRequest","x":${"[".repeat(150_000)}${"]".repeat(150_000)}}`;

// The bundle of an import encloses each resource in four more levels, and the server measures that
// bundle with a limit of 25.
export const NESTED_TOO_DEEPLY = "MedicationRequest 1 is nested too deeply. The limit is 21 levels.";

export const TOO_MANY_VALUES_TOGETHER = "These MedicationRequest resources have too many values together.";

export function nestedArrays(levels: number): unknown {
  let value: unknown = 0;
  for (let level = 0; level < levels; level += 1) {
    value = [value];
  }
  return value;
}

export function nestedObjects(levels: number): unknown {
  let value: unknown = 0;
  for (let level = 0; level < levels; level += 1) {
    value = { a: value };
  }
  return value;
}

// The resource is the first level, so a value in levels - 1 containers under it gives it the depth.
export function medicationRequestOfDepth(levels: number, nest: (levels: number) => unknown): Record<string, unknown> {
  return { resourceType: "MedicationRequest", x: nest(levels - 1) };
}

// The root, its resourceType, the array and the numbers in it. Each number takes two bytes, so a
// resource of about 50,000 values is also above 100 KB.
export function medicationRequestOfValues(values: number): Record<string, unknown> {
  return { resourceType: "MedicationRequest", values: Array.from({ length: values - 3 }, () => 0) };
}

// Resources with as many values together as the bundle of their import takes, and extra more. Each
// of them is far below the limits of one resource.
export function medicationRequestsOfValuesTogether(count: number, extra: number): Record<string, unknown>[] {
  const together = DEFAULT_COMPLEXITY_LIMITS.maxNodes - BUNDLE_NODES_BASE - count * BUNDLE_NODES_PER_RESOURCE + extra;
  const each = Math.floor(together / count);
  return Array.from({ length: count }, (_, index) => medicationRequestOfValues(index === 0 ? together - each * (count - 1) : each));
}
