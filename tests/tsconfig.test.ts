import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, test } from "vitest";

// skipLibCheck hides TS18028, the typecheck error that used to report a missing "target". Without
// "target" TypeScript emits ES5, where `error instanceof KeyExistsError` is false.

test("tsconfig.json targets ES2022 or newer", () => {
  const tsconfigPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const tsconfigFile = ts.readJsonConfigFile(tsconfigPath, (path) => ts.sys.readFile(path));
  const { options } = ts.parseJsonSourceFileConfigFileContent(tsconfigFile, ts.sys, dirname(tsconfigPath));

  expect(options.target, "tsconfig.json has no valid compilerOptions.target").toBeTypeOf("number");
  expect(options.target, "compilerOptions.target as ts.ScriptTarget, where ES2022 is 9").toBeGreaterThanOrEqual(
    ts.ScriptTarget.ES2022,
  );
});
