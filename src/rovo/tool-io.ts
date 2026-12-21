import { z } from "zod";

// How the actions and the tools read Rovo's payload, and how a tool logs a failure. This module
// reaches neither Jira nor the storage, so the tool that checks resources can use it.

const FieldsSchema = z.record(z.string(), z.unknown());

// Rovo puts the action's inputs into the payload and, in some places, a context beside them. The
// rest of the payload is Rovo's and may change, so it gets no strict schema. A field is read when
// it is there, and the one value that is used must have its form.
export function fieldOf(value: unknown, name: string): unknown {
  const fields = FieldsSchema.safeParse(value);
  return fields.success ? fields.data[name] : undefined;
}

// An input that the model left out can arrive as nothing, as null or as an empty text.
export function isNotGiven(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

// The resolver's text for a failure without its own text. The resolver's module reaches Jira and
// the storage, so the text is here as well, and a test holds the two to one text.
export const COULD_NOT_COMPLETE_TEXT = "ContextGuard could not complete this request. Try again.";

// logFailure in the resolver names the resolver's handlers and the agent's action. A tool writes the
// same line under its own name, so a failure is logged once and holds no payload.
export function logToolFailure(handler: "rovoCheckMedicationRequest" | "rovoGetReleaseGate", named: { error: string; key: string | undefined }): void {
  console.error(JSON.stringify({ handler, code: "UPSTREAM", ...named }));
}
