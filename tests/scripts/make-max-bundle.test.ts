import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, onTestFinished, test } from "vitest";

import { writeMaxBundle } from "../../scripts/make-max-bundle";
import { buildMaxBundle } from "../../src/sample/max-bundle";

// The script makes the file that is imported on the tenant. It writes the file itself,
// because a redirect in Windows PowerShell 5.1 would store the text as UTF-16.
test("the script writes the maximum bundle as JSON text in ASCII bytes", () => {
  const folder = mkdtempSync(join(tmpdir(), "max-bundle-"));
  onTestFinished(() => {
    rmSync(folder, { recursive: true });
  });
  const file = join(folder, "max-bundle.json");

  writeMaxBundle(file);

  const bytes = readFileSync(file);
  expect(bytes.every((byte) => byte >= 0x20 && byte <= 0x7e)).toBe(true);
  expect(JSON.parse(bytes.toString("utf8"))).toEqual(buildMaxBundle());
});
