import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, test } from "vitest";

// Files are named by their path from the repository root, with forward slashes.
const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

// A type import counts like any other import, and preProcessFile lists both alike.
function importSpecifiersOf(file: string): string[] {
  const source = readFileSync(join(REPOSITORY_ROOT, file), "utf8");
  return ts.preProcessFile(source, true, true).importedFiles.map((imported) => imported.fileName);
}

function isFile(file: string): boolean {
  const path = join(REPOSITORY_ROOT, file);
  return existsSync(path) && statSync(path).isFile();
}

const MODULE_ENDINGS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

// An import that the walk cannot follow would let a file go unseen, so it is an error.
function fileOfRelativeImport(importer: string, specifier: string): string {
  const withoutEnding = posix.join(posix.dirname(importer), specifier);
  const file = MODULE_ENDINGS.map((ending) => `${withoutEnding}${ending}`).find(isFile);
  if (file === undefined) {
    throw new Error(`${importer} imports ${specifier}, which is no file of this repository`);
  }
  return file;
}

function isSourceFile(file: string): boolean {
  return file.endsWith(".ts") || file.endsWith(".tsx");
}

type Walk = { files: string[]; builtinImports: string[] };

// The walk follows relative imports. A package is not followed, and a Node built-in is what
// the walk looks for: a bundle for the browser cannot hold one.
function walkFrom(root: string): Walk {
  const files = [root];
  const builtinImports: string[] = [];
  // The list grows while it is walked, so every file that is reached is read once.
  for (const file of files) {
    for (const specifier of isSourceFile(file) ? importSpecifiersOf(file) : []) {
      if (isBuiltin(specifier)) {
        builtinImports.push(`${file} imports ${specifier}`);
      } else if (specifier.startsWith(".")) {
        const imported = fileOfRelativeImport(file, specifier);
        if (!files.includes(imported)) {
          files.push(imported);
        }
      }
    }
  }
  return { files: [...files].sort(), builtinImports: [...builtinImports].sort() };
}

// relate.ts imports nothing but types, so the walk reaches types.ts only when it follows a type
// import.
test("the walk follows an import of types", () => {
  expect(walkFrom("src/engine/relate.ts").files).toEqual([
    "src/engine/canonical-json.ts",
    "src/engine/relate.ts",
    "src/engine/types.ts",
  ]);
});

// constraint.ts reaches node:crypto through canonical.ts and through registry.ts, which imports
// canonical.ts as well.
test("the walk finds a Node built-in behind a chain of imports", () => {
  expect(walkFrom("src/engine/constraint.ts").builtinImports).toEqual(["src/engine/canonical.ts imports node:crypto"]);
});

// The browser bundle is built from the frontend entry. The import check adds
// src/resolvers/views.ts as a second root.
const ROOTS = ["src/frontend/index.tsx"];

test.each(ROOTS)("%s reaches no file that imports a Node built-in", (root) => {
  expect(walkFrom(root).builtinImports).toEqual([]);
});

// The frontend takes the verdict labels, the groups and their labels from these two modules,
// before any frontend file imports them.
test.each(["src/engine/explain.ts", "src/engine/group.ts"])("%s reaches no file that imports a Node built-in", (file) => {
  expect(walkFrom(file).builtinImports).toEqual([]);
});
