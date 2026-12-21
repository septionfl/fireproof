// About 300 KB, below the 400 KB that an import takes. JSON.parse reads this depth, while a
// recursive walk of the parsed value runs out of call stack.
export const DEEPLY_NESTED_RESOURCE_TEXT = `{"resourceType":"MedicationRequest","x":${"[".repeat(150_000)}${"]".repeat(150_000)}}`;

export const NESTED_TOO_DEEPLY = "MedicationRequest 1 is nested too deeply. The limit is 25 levels.";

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
