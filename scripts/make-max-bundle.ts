import { writeFileSync } from "node:fs";

import { buildMaxBundle } from "../tests/helpers/max-bundle";

// D-42, R13: the bundle at the limits of an import, as a file for the import on the tenant.
export function writeMaxBundle(outputPath: string): void {
  writeFileSync(outputPath, JSON.stringify(buildMaxBundle()), "utf8");
}

if (process.argv.at(1)?.endsWith("make-max-bundle.ts") === true) {
  const outputPath = process.argv.at(2);
  if (outputPath === undefined) {
    process.stderr.write("usage: npx tsx scripts/make-max-bundle.ts <output file>\n");
    process.exitCode = 2;
  } else {
    writeMaxBundle(outputPath);
  }
}
