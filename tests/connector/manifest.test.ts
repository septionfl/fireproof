import { readdirSync, readFileSync } from "node:fs";

import { expect, test } from "vitest";

import * as entry from "../../src/connector/index";

// The manifest is read as text, as tests/rovo/manifest.test.ts reads it.
const manifest = readFileSync(new URL("../../manifest.yml", import.meta.url), "utf8");
const lines = manifest.split("\n");

// Decided 18 Dec: the icons are files of the repository, named by their raw URL on GitHub.
const RAW = "https://raw.githubusercontent.com/septionfl/contextguard/master/";
const ICONS = ["assets/icons/contextguard-light.png", "assets/icons/contextguard-dark.png"] as const;

// A module of the manifest without its comments: the lines from its name to the next line that
// is not deeper than the name.
function linesOfTheModule(name: string): string[] {
  const start = lines.indexOf(`  ${name}:`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  return start < 0 ? [] : lines.slice(start + 1, end).filter((line) => !line.trimStart().startsWith("#"));
}

// Spec "Manifest": these fields and no other, so no form and no validation of a connection.
test("the connector is the module of the spec, without a form and without a validation of the connection", () => {
  expect(linesOfTheModule("graph:connector")).toEqual([
    "    - key: contextguard-connector",
    "      name: ContextGuard",
    "      objectTypes:",
    "        - atlassian:document",
    "      capabilities:",
    "        replicatesPermissions: false",
    "        syncFidelity: upsert",
    "        supportsIncrementalSync: false",
    "      icons:",
    `        light: ${RAW}${ICONS[0]}`,
    `        dark: ${RAW}${ICONS[1]}`,
    "      datasource:",
    "        onConnectionChange:",
    "          function: connector-change",
    "      orchestration:",
    "        taskRunner:",
    "          function: connector-task",
  ]);
  expect(lines.filter((line) => line === "  graph:connector:")).toHaveLength(1);
});

// The task runner has the long budget of the orchestration (taskRunner reference, "Optional:
// long-running tasks"); the default is tens of seconds, and a sync reads every project.
test("the two functions of the connector are the two exports of its entry", () => {
  expect(manifest).toContain("    - key: connector-change\n      handler: connector/index.onConnectionChange\n");
  expect(manifest).toContain("    - key: connector-task\n      handler: connector/index.taskRunner\n      timeoutSeconds: 900\n");
  expect(Object.keys(entry).sort()).toEqual(["onConnectionChange", "taskRunner"]);
});

// Spec "Manifest": three scopes of Teamwork Graph. The previous manifest left out the scope to delete,
// because the connector deletes no document. On a tenant Teamwork Graph then refused
// scheduleOrUpdateTask with HTTP 401, and the manifest reference of Atlassian lists the three
// scopes as required, so the scope to delete is asked for again. No egress. The whole list of
// scopes is held by tests/resolvers/issue-panel.test.ts.
test("the manifest has the three scopes of Teamwork Graph, and no egress", () => {
  expect(lines.filter((line) => line.startsWith("    - ") && line.includes(":object:"))).toEqual(["    - read:object:jira", "    - write:object:jira", "    - delete:object:jira"]);
  expect(lines.filter((line) => line.trim() === "external:")).toEqual([]);
});

// The scope to delete is there because the platform requires it, and the connector
// stays an upsert. Its port has no call that deletes (src/connector/ports.ts); this holds the
// same for a call that would go past the port.
test("no file of the connector names a call of Teamwork Graph that deletes", () => {
  const folder = new URL("../../src/connector/", import.meta.url);
  const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));

  expect(files).toContain("sync.ts");
  expect(files.filter((name) => /\.delete[A-Z]|deleteObjects|deleteUsers|deleteGroups/.test(readFileSync(new URL(name, folder), "utf8")))).toEqual([]);
});

// The URL of an icon shows a file only if the repository holds it at that path.
test.each(ICONS)("the icon %s is a PNG file of the repository", (path) => {
  const file = readFileSync(new URL(`../../${path}`, import.meta.url));

  expect([...file.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
});
