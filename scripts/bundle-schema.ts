import { writeFileSync } from "node:fs";

import { z } from "zod";

import { AssessmentBundleSchema } from "../src/app/assessment";

export const BUNDLE_SCHEMA_PATH = "docs/assessment-bundle.schema.json";

// The JSON Schema of what a bundle's author writes, so the input side of the schema. JSON Schema
// has no form for a refinement: the check of a calendar date and of an instant is left out, and
// docs/BUNDLE_FORMAT.md says so.
export function bundleJsonSchemaText(): string {
  const schema = z.toJSONSchema(AssessmentBundleSchema, { io: "input" });
  return `${JSON.stringify(schema, null, 2)}\n`;
}

if (process.argv.at(1)?.endsWith("bundle-schema.ts") === true) {
  writeFileSync(BUNDLE_SCHEMA_PATH, bundleJsonSchemaText(), "utf8");
}
