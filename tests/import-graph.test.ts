import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, onTestFinished, test } from "vitest";

const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

// The walk resolves a specifier as the compiler does, with the options of tsconfig.json.
const COMPILER_OPTIONS = ts.parseJsonSourceFileConfigFileContent(
  ts.readJsonConfigFile(join(REPOSITORY_ROOT, "tsconfig.json"), (path) => ts.sys.readFile(path)),
  ts.sys,
  REPOSITORY_ROOT,
).options;

function withoutParentheses(expression: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(expression) ? withoutParentheses(expression.expression) : expression;
}

function isImportOrRequireCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  );
}

// The node in the place of the module specifier, for every form that names another module. A type
// import counts like any other import. A call without an argument stands for the specifier that it
// lacks.
function specifierNodesOf(sourceFile: ts.SourceFile): ts.Node[] {
  const specifierNodes: ts.Node[] = [];
  const collectFrom = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      specifierNodes.push(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      specifierNodes.push(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifierNodes.push(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      specifierNodes.push(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
    } else if (isImportOrRequireCall(node)) {
      const argument = node.arguments.at(0);
      specifierNodes.push(argument === undefined ? node : withoutParentheses(argument));
    }
    ts.forEachChild(node, collectFrom);
  };
  collectFrom(sourceFile);
  return specifierNodes;
}

// An import that the walk cannot follow would let a file go unseen, so it is an error that names
// the file: here a specifier that is computed, below one that does not resolve.
function importSpecifiersOf(directory: string, file: string): string[] {
  const sourceFile = ts.createSourceFile(file, readFileSync(join(directory, file), "utf8"), ts.ScriptTarget.Latest);
  return specifierNodesOf(sourceFile).map((specifierNode) => {
    if (!ts.isStringLiteral(specifierNode)) {
      throw new Error(`${file} has an import whose specifier is no string literal: ${specifierNode.getText(sourceFile)}`);
    }
    return specifierNode.text;
  });
}

// The file that an import leads to. A package is not followed, so it leads to none.
function fileOfImport(directory: string, importer: string, specifier: string): string | undefined {
  const resolved = ts.resolveModuleName(specifier, join(directory, importer), COMPILER_OPTIONS, ts.sys).resolvedModule;
  if (resolved === undefined) {
    throw new Error(`${importer} imports ${specifier}, which does not resolve`);
  }
  return resolved.isExternalLibraryImport === true ? undefined : relative(directory, resolved.resolvedFileName).split(sep).join("/");
}

// Files are named by their path from the directory of the walk, with forward slashes.
type Walk = { files: string[]; builtinImports: string[] };

// The walk follows every import to the file that it resolves to, whatever kind of source that file
// is. A Node built-in is what the walk looks for: a bundle for the browser cannot hold one. Node
// gives its built-in for a name before a package of that name, so the name is tested before it is
// resolved.
function walkFrom(directory: string, root: string): Walk {
  const files = [root];
  const builtinImports: string[] = [];
  // The list grows while it is walked, so every file that is reached is read once.
  for (const file of files) {
    for (const specifier of importSpecifiersOf(directory, file)) {
      if (isBuiltin(specifier)) {
        builtinImports.push(`${file} imports ${specifier}`);
      } else {
        const imported = fileOfImport(directory, file, specifier);
        if (imported !== undefined && !files.includes(imported)) {
          files.push(imported);
        }
      }
    }
  }
  return { files: [...files].sort(), builtinImports: [...builtinImports].sort() };
}

// relate.ts imports nothing but types, so the walk reaches types.ts only when it follows a type
// import. types.ts imports zod, and no file of that package is in the list.
test("the walk follows an import of types", () => {
  expect(walkFrom(REPOSITORY_ROOT, "src/engine/relate.ts").files).toEqual([
    "src/engine/canonical-json.ts",
    "src/engine/relate.ts",
    "src/engine/types.ts",
  ]);
});

// constraint.ts reaches node:crypto through canonical.ts and through registry.ts, which imports
// canonical.ts as well.
test("the walk finds a Node built-in behind a chain of imports", () => {
  expect(walkFrom(REPOSITORY_ROOT, "src/engine/constraint.ts").builtinImports).toEqual(["src/engine/canonical.ts imports node:crypto"]);
});

// The walk reads real files, so a test writes its sources to a directory of its own. The walk
// starts at entry.ts.
function walkOfSources(sources: Record<string, string>): Walk {
  const directory = mkdtempSync(join(tmpdir(), "import-graph-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true });
  });
  for (const [file, text] of Object.entries(sources)) {
    writeFileSync(join(directory, file), text);
  }
  return walkFrom(directory, "entry.ts");
}

const IMPORTS_NODE_CRYPTO = 'import "node:crypto";';

// Every form that names another module counts, also the forms that a scan of the tokens does not
// list (the first three rows).
test.each([
  { form: "a namespace re-export", entry: 'export * as hashing from "./hashing";' },
  { form: "a namespace re-export of types", entry: 'export type * as hashing from "./hashing";' },
  { form: "a dynamic import with its specifier in parentheses", entry: 'export const hashing = import(("./hashing"));' },
  { form: "an import in a type position", entry: 'export type Hashing = typeof import("./hashing");' },
  { form: "an import assignment", entry: 'import hashing = require("./hashing");' },
  { form: "a require call", entry: 'const hashing = require("./hashing");' },
])("the walk follows $form", ({ entry }) => {
  const walk = walkOfSources({ "entry.ts": entry, "hashing.ts": IMPORTS_NODE_CRYPTO });
  expect(walk.builtinImports).toEqual(["hashing.ts imports node:crypto"]);
});

// The frontend reaches no Node built-in through any file that the bundler reads, not for TypeScript
// sources alone.
test.each([
  { file: "plain.js", text: IMPORTS_NODE_CRYPTO },
  { file: "plain.mjs", text: IMPORTS_NODE_CRYPTO },
  { file: "plain.cjs", text: 'require("node:crypto");' },
  { file: "plain.jsx", text: IMPORTS_NODE_CRYPTO },
])("the walk reads $file", ({ file, text }) => {
  const walk = walkOfSources({ "entry.ts": `import "./${file}";`, [file]: text });
  expect(walk.builtinImports).toEqual([`${file} imports node:crypto`]);
});

// TypeScript sources may name each other with the .js ending that the emitted file would have.
test("the walk follows a .js specifier to the TypeScript source that it stands for", () => {
  const walk = walkOfSources({ "entry.ts": 'import { safe } from "./safe.js";', "safe.ts": "export const safe = 1;" });
  expect(walk).toEqual({ files: ["entry.ts", "safe.ts"], builtinImports: [] });
});

// tsconfig.json has resolveJsonModule, so a JSON module is a file that the walk reaches. With the
// compiler's defaults in place of tsconfig.json it would not resolve.
test("the walk reaches a JSON module", () => {
  const walk = walkOfSources({ "entry.ts": 'import data from "./data.json";', "data.json": "{}" });
  expect(walk).toEqual({ files: ["data.json", "entry.ts"], builtinImports: [] });
});

test("the walk finds a Node built-in that is named without the node: prefix", () => {
  const walk = walkOfSources({ "entry.ts": 'import { createHash } from "crypto";' });
  expect(walk.builtinImports).toEqual(["entry.ts imports crypto"]);
});

// An import that the walk cannot follow would let a file go unseen, so the walk stops and names
// the file.
test("the walk stops at a specifier that is no string literal", () => {
  const sources = { "entry.ts": "export const load = (name: string) => import(name);" };
  expect(() => walkOfSources(sources)).toThrow("entry.ts has an import whose specifier is no string literal: name");
});

test("the walk stops at an import that does not resolve", () => {
  expect(() => walkOfSources({ "entry.ts": 'import "./missing";' })).toThrow("entry.ts imports ./missing, which does not resolve");
});

// The browser bundle is built from the frontend entry. The frontend takes the shapes of the
// responses from src/resolvers/views.ts, so that file is the second root. The panel of an issue is
// a resource of its own, so its entry is a root too.
const ROOTS = ["src/frontend/index.tsx", "src/frontend/issue-panel.tsx", "src/resolvers/views.ts"];

test.each(ROOTS)("%s reaches no file that imports a Node built-in", (root) => {
  expect(walkFrom(REPOSITORY_ROOT, root).builtinImports).toEqual([]);
});

// The frontend takes the verdict labels, the groups and their labels from two modules of the
// engine, and the views of the resolvers take the types of the app from types.ts. They are checked
// here before any file of the frontend or of the views imports them. The views take the label of a
// work item from remediation-label.ts, which is apart from remediation.ts because that module
// reaches node:crypto through InputError. Settings reads the registry and the versions from their
// own modules. The import modal previews pasted resources with resource-intake.ts.
test.each([
  "src/engine/explain.ts",
  "src/engine/group.ts",
  "src/app/types.ts",
  "src/app/remediation-label.ts",
  "src/engine/registry-data.ts",
  "src/engine/versions.ts",
  "src/app/resource-intake.ts",
])("%s reaches no file that imports a Node built-in", (file) => {
  expect(walkFrom(REPOSITORY_ROOT, file).builtinImports).toEqual([]);
});

// The walk follows the compiler, so for a JavaScript file with a declaration file beside it it
// would read the declarations, and it sees no import that a JSDoc comment writes. Neither case can
// come up while src/ holds no JavaScript.
test("src holds no JavaScript file", () => {
  const javaScriptFiles = readdirSync(join(REPOSITORY_ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((file) =>
    /\.(js|mjs|cjs|jsx)$/.test(file),
  );
  expect(javaScriptFiles).toEqual([]);
});
