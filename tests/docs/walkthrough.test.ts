import { readFileSync } from "node:fs";

import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { BUNDLE_NODES_BASE, BUNDLE_NODES_PER_RESOURCE, MAX_RESOURCES_PER_IMPORT } from "../../src/app/resource-intake";
import { DEFAULT_COMPLEXITY_LIMITS } from "../../src/engine/complexity-limits";
import { VERDICT_LABELS } from "../../src/engine/explain";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import { ciDeps } from "../helpers/ci-deps";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

const WALKTHROUGH = readFileSync("docs/DEMO_WALKTHROUGH.md", "utf8");

function request(payload: unknown): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

function deps(): HandlerDeps {
  const kv = fakeKv();
  const newGeneration = seqGen();
  return {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: () => Promise.resolve(),
    jira: fakeJira({ permissions: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] }).client,
    now: () => "2026-12-21T03:00:00.000Z",
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
}

const ImportedSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ assessmentId: z.string() }) });
const PageSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ findings: z.array(z.looseObject({ verdict: z.string(), explanation: z.string() })) }) });

// The table of "Check your own data": the intent and the requester of the Axid order, each as a JSON
// value in backticks or "absent", and the verdict that the import gives the order against 6.1.0.
type Row = { intent: unknown; requester: unknown; verdict: string };

const ABSENT = Symbol("absent");

function cellValue(cell: string): unknown {
  return cell === "absent" ? ABSENT : JSON.parse(cell.replace(/^`|`$/g, ""));
}

function rowsOfTheTable(): Row[] {
  const lines = WALKTHROUGH.split(/\r?\n/);
  const header = lines.findIndex((line) => line.startsWith("| `intent` | `requester` |"));
  const rows: Row[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) {
      break;
    }
    const [intent = "", requester = "", verdict = ""] = line
      .split(" | ")
      .map((cell) => cell.replace(/^\| ?| ?\|$/g, "").trim());
    rows.push({ intent: cellValue(intent), requester: cellValue(requester), verdict });
  }
  return rows;
}

function orderWith({ intent, requester }: Row): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ ...axid, intent, requester }).filter(([, value]) => value !== ABSENT));
}

function shown(value: unknown): string {
  return value === ABSENT ? "absent" : JSON.stringify(value);
}

async function findingOfTheImport(resource: Record<string, unknown>, against: "SOURCE" | "TARGET" = "TARGET"): Promise<{ verdict: string | undefined; explanation: string | undefined }> {
  const judge = deps();
  const { assessmentId } = ImportedSchema.parse(await HANDLERS.importResources(judge, request({ resourcesText: JSON.stringify(resource), against }))).data;
  const finding = PageSchema.parse(await HANDLERS.getAssessment(judge, request({ assessmentId }))).data.findings.at(0);
  return { verdict: new Map(Object.entries(VERDICT_LABELS)).get(finding?.verdict ?? ""), explanation: finding?.explanation };
}

test("the walkthrough's table of requesters has a passed check, a conflict, and each form that gets insufficient context", () => {
  expect(rowsOfTheTable().map(({ verdict }) => verdict)).toEqual([
    "Selected check passed",
    "Selected check passed",
    "Confirmed conflict",
    "Insufficient context",
    "Insufficient context",
    "Insufficient context",
    "Insufficient context",
    "Insufficient context",
  ]);
});

// Each row goes through the handler of "Import and check", against 6.1.0.
test.each(rowsOfTheTable().map((row): [string, Row] => [`${shown(row.intent)} ${shown(row.requester)}`, row]))(
  "an order with the intent and the requester %s gets the verdict that the walkthrough gives it",
  async (_, row) => {
    expect((await findingOfTheImport(orderWith(row))).verdict).toBe(row.verdict);
  },
);

// The rows of insufficient context get one of two explanations, the one of a requester in another
// form and the one of an intent that can't be read, and the walkthrough quotes both.
test("the walkthrough quotes the explanations that the import gives the rows of insufficient context", async () => {
  const insufficient = rowsOfTheTable().filter(({ verdict }) => verdict === "Insufficient context");
  const explanations = new Set((await Promise.all(insufficient.map((row) => findingOfTheImport(orderWith(row))))).map(({ explanation }) => explanation ?? ""));

  expect([...explanations]).toEqual([
    "The artifact's value for this element does not have a shape ContextGuard can evaluate, so it is not counted.",
    "The evidence does not record a valid request intent, which the target rule depends on.",
  ]);
  expect([...explanations].filter((explanation) => !WALKTHROUGH.includes(`"${explanation}"`))).toEqual([]);
});

// The walkthrough says that these rows get insufficient context against either version, so the
// check against 3.1.1 is asked too.
test("the rows of insufficient context get it also when the import checks against 3.1.1, as the walkthrough says", async () => {
  const insufficient = rowsOfTheTable().filter(({ verdict }) => verdict === "Insufficient context");
  const verdicts = await Promise.all(insufficient.map(async (row) => (await findingOfTheImport(orderWith(row), "SOURCE")).verdict));

  expect(WALKTHROUGH).toContain('the finding is "Insufficient context", against either version.');
  expect(verdicts).toEqual(insufficient.map(() => "Insufficient context"));
});

// The resolver measures the payload that carries the text, as JSON, so every character that JSON
// escapes counts twice. A text of 200,000 quotation marks is half the limit, and its payload is over it.
test("the 400 KB of an import are those of the JSON payload that carries the text, escapes included", async () => {
  expect(WALKTHROUGH).toContain("400 KB for the JSON payload that carries the whole text, in which each character that JSON escapes, such as a quotation mark or a backslash, takes two bytes or more");
  const resourcesText = '"'.repeat(200_000);

  expect(await HANDLERS.importResources(deps(), request({ resourcesText, against: "TARGET" }))).toEqual({
    ok: false,
    error: { code: "INPUT_INVALID", message: "Too large to import. The limit is 400 KB." },
  });
});

test("the walkthrough counts the values of an import as the server does, in the bundle that it builds", () => {
  const values = (count: number): string => count.toLocaleString("en-US");

  expect(WALKTHROUGH).toContain(
    `at most ${values(DEFAULT_COMPLEXITY_LIMITS.maxNodes)} JSON values in the bundle that the import builds: the values of the resources, ${values(BUNDLE_NODES_BASE)} for the two US Core definitions and the rest of the bundle, and ${String(BUNDLE_NODES_PER_RESOURCE)} more for each resource`,
  );
  expect(WALKTHROUGH).toContain(`at most ${String(MAX_RESOURCES_PER_IMPORT)} MedicationRequest resources`);
});
