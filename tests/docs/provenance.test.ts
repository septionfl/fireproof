import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const PROVENANCE = readFileSync(new URL("docs/PROVENANCE.md", ROOT), "utf8");

// One section per copied file: its path as the heading, and its hash and size in one line.
const LISTED = [...PROVENANCE.matchAll(/^## `([^`]+)`\n[\s\S]*?^- SHA-256: `([0-9a-f]{64})` \(([0-9,]+) bytes\)$/gm)].map(([, path = "", sha256 = "", bytes = ""]) => ({
  path,
  sha256,
  bytes: Number(bytes.replaceAll(",", "")),
}));

test("the provenance lists the two US Core profiles and the two US Core examples", () => {
  expect(LISTED.map(({ path }) => path)).toEqual([
    "src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json",
    "src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json",
    "src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json",
    "src/sample/examples/us-core/MedicationRequest-self-tylenol.json",
  ]);
});

test.each(LISTED)("$path has the SHA-256 and the size that the provenance gives", ({ path, sha256, bytes }) => {
  const file = readFileSync(new URL(path, ROOT));
  expect(createHash("sha256").update(file).digest("hex")).toBe(sha256);
  expect(file.length).toBe(bytes);
});
