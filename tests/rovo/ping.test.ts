import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { pingAction } from "../../src/rovo/actions";
import { rovoPing } from "../../src/rovo/index";

// The spike of the Rovo agent has one action, which answers with a fixed text.
test("the ping action answers that ContextGuard is connected", async () => {
  expect(await pingAction()).toEqual({ message: "ContextGuard is connected." });
});

// The manifest names the function of the action by its file and its export. A name that matches
// nothing is found at deploy only, which the human runs.
test("the handler that the manifest names for the ping action is the export of src/rovo/index.ts", async () => {
  const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");

  expect(manifest).toContain("handler: rovo/index.rovoPing");
  expect(await rovoPing()).toEqual({ message: "ContextGuard is connected." });
});
