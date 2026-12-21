import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

const SOURCE_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

// A search for `from "@forge/` would miss some imports. An import for its side effects, import()
// and require() name a package without `from`, so every quoted text that starts with @forge/
// counts.
const FORGE_PACKAGE_IN_QUOTES = /["'`]@forge\//;

function sourceFilesIn(folder: string): string[] {
  return readdirSync(join(SOURCE_ROOT, folder), { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => path.replaceAll("\\", "/"))
    .sort();
}

test.each([
  { form: "an import", source: 'import { kvs } from "@forge/kvs";' },
  { form: "an import of types", source: "import type { Kvs } from '@forge/kvs';" },
  { form: "an import for its side effects", source: 'import "@forge/api";' },
  { form: "a re-export", source: 'export * from "@forge/api";' },
  { form: "a dynamic import", source: 'const api = await import("@forge/api");' },
  { form: "a dynamic import with a template text", source: "const api = await import(`@forge/api`);" },
  { form: "a require call", source: 'const api = require("@forge/api");' },
  { form: "an import in a type position", source: 'type Api = typeof import("@forge/api");' },
])("$form of a @forge package is found", ({ source }) => {
  expect(FORGE_PACKAGE_IN_QUOTES.test(source)).toBe(true);
});

test("a comment that names the packages without quotes is not taken for an import", () => {
  expect(FORGE_PACKAGE_IN_QUOTES.test("// No @forge/* import here: pure modules depend on this contract.")).toBe(false);
});

// The engine and the app layer never import @forge/*. The first assertion shows that
// the folder was read, so a moved or empty folder cannot pass unnoticed.
test.each([
  { folder: "engine", knownFile: "reconcile.ts" },
  { folder: "app", knownFile: "repository.ts" },
])("no file in src/$folder names a @forge package", ({ folder, knownFile }) => {
  const files = sourceFilesIn(folder);
  expect(files).toContain(knownFile);
  const filesThatNameForge = files.filter((file) => FORGE_PACKAGE_IN_QUOTES.test(readFileSync(join(SOURCE_ROOT, folder, file), "utf8")));
  expect(filesThatNameForge).toEqual([]);
});
