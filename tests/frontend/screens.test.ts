import { NeedsAuthenticationError } from "@forge/api";
import { invoke, rovo } from "@forge/bridge";
import ForgeReconciler, { Button, Stack } from "@forge/react";
import { createElement, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import type { KvLike } from "../../src/adapters/kv-types";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle as importAssessmentBundle } from "../../src/app/assessment";
import { CI_ACTOR_ID } from "../../src/app/ci-actor";
import { KEYS } from "../../src/app/repository";
import { runCheck } from "../../src/app/revalidate";
import { answerGate } from "../../src/ci/gate";
import { createToken } from "../../src/ci/tokens";
import { hashJson } from "../../src/engine/canonical";
import { App } from "../../src/frontend/App";
import { GATE_WORKFLOW } from "../../src/frontend/ci-workflow";
import { FindingDetail } from "../../src/frontend/screens/FindingDetail";
import { useWrites } from "../../src/frontend/writes";
import { HANDLERS, type HandlerDeps } from "../../src/resolvers/handlers";
import { CASE_T } from "../../src/sample/case-t";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { SYNTHETIC_GATE_URL, ciDeps } from "../helpers/ci-deps";
import { DEEPLY_NESTED_RESOURCE_TEXT, NESTED_TOO_DEEPLY } from "../helpers/deep-resource";
import { buildMaxBundle } from "../helpers/max-bundle";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import { DOSAGE, SYNTHETIC, checkSeed, mapping, medicationRequest } from "../helpers/bundles";
import { fakeJira, type FakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook } from "../helpers/observed-kv";
import { PIPELINE_DEMO, RELEASE_ORDER_FIXED, STABLE_ORDER_IN_CONFLICT, demoWith, kvThatWritesBetweenTheEvidenceReads } from "../helpers/pipeline-demo";

// The screens run as they do in Jira, on the reconciler of @forge/react, and talk to the page that
// hosts them over globalThis.__bridge. Here the host is this file: it keeps the document that the
// reconciler sends, and answers invoke with the handlers of the resolver over a KVS in memory and
// the fake Jira. @forge/bridge looks for the bridge when it is loaded, so the bridge is there
// before any import runs.
const host = vi.hoisted(() => {
  const answering: { command: (name: string, data: unknown) => unknown } = { command: () => undefined };
  Object.assign(globalThis, { self: globalThis, __bridge: { callBridge: (name: string, data: unknown) => answering.command(name, data) } });
  return answering;
});

type ForgeDoc = { type: string; props: Record<string, unknown>; children: ForgeDoc[] };

const ForgeDocSchema: z.ZodType<ForgeDoc> = z.looseObject({
  type: z.string(),
  props: z.record(z.string(), z.unknown()),
  children: z.array(z.lazy(() => ForgeDocSchema)),
});

const InvokeSchema = z.looseObject({ functionKey: z.string(), payload: z.unknown() });

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];

type Page = {
  doc: () => ForgeDoc;
  invoked: string[];
  // The storage of the site, for what another writer than the page stores, such as the CI gate.
  kv: KvLike;
  // What the storage holds, by key, for a test that takes a record out of it.
  store: Map<string, unknown>;
  jira: FakeJira;
  setNow: (now: string) => void;
  // The next write to a key that isKey picks fails, as a crash between two steps of the repository does.
  failNextSet: (isKey: (key: string) => boolean) => void;
  // From now on the handlers read the storage through what kvOf makes of it, as when another
  // request writes while they read. kvOf gets the storage itself, for the writes of that request.
  readsThrough: (kvOf: (storage: KvLike) => KvLike) => void;
  // The calls of the bridge that are neither a document nor an invoke, by their names, and what
  // each openRovo was given.
  asked: string[];
  rovoChats: unknown[];
};

// What the page of Jira answers to the calls of the bridge about Rovo and about the Forge context.
// A value is what the call is answered with, and rejectingWith(reason) rejects it. A test may
// change opens while its app is open.
type HostOfRovo = { isEnabled: unknown; context?: unknown; opens?: unknown };

// A site without Rovo, which is what a test has that says nothing else.
const WITHOUT_ROVO: HostOfRovo = { isEnabled: false };

// The reconciler keeps the app of an earlier test, and a timer of that app can still send its
// document. Every app has one root, so the documents of the roots of earlier tests are left out.
const rootsOfEarlierApps = new Set<unknown>();
let rootOfThisApp: unknown = undefined;

// @forge/bridge 7.5.0 takes 500 calls in 25 seconds and rejects the rest (out/utils/index.js), and
// the tests of this file make more than 500 (535 on 14 Dec). The bridge begins its count anew at a
// call that comes more than 25 seconds after the count began, by Date.now(). The file passed
// because it runs for longer than that, which a faster computer would end. So every test begins
// with a call of its own, at a time that is an hour after the one of the test before: the count
// of a test is its own, and the times of a test, which are earlier, begin none.
let testsBegun = 0;
beforeEach(async () => {
  testsBegun += 1;
  host.command = () => undefined;
  vi.setSystemTime(new Date(Date.parse("2030-01-01T00:00:00.000Z") + testsBegun * 3_600_000));
  await invoke("beginsTheCountOfTheBridge");
  vi.useRealTimers();
});

// A test may set the clock of the screen, and may listen to the console.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// What invoke awaits when the host rejects a call. It is a thenable and no promise of its own
// making, because what the host rejects with need not be an Error.
function rejectingWith(reason: unknown): { then: (resolved: unknown, rejected: (reason: unknown) => void) => void } {
  return {
    then: (_resolved, rejected) => {
      rejected(reason);
    },
  };
}

// One user who opens the app in project 10000. invoke is what the resolver would answer, or the
// rejection with the reason that is given.
function openApp(permissions: Permission[], rejection?: { reason: unknown }, rovoOfHost: HostOfRovo = WITHOUT_ROVO): Page {
  rootsOfEarlierApps.add(rootOfThisApp);
  let failsNext: (key: string) => boolean = () => false;
  const store = new Map<string, unknown>();
  const storage = kvWithSetHook(fakeKv(store), (key) => {
    if (!failsNext(key)) {
      return Promise.resolve();
    }
    failsNext = () => false;
    return Promise.reject(new Error("synthetic crash"));
  });
  let reading: KvLike = storage;
  const kv: KvLike = {
    get: (key) => reading.get(key),
    set: (key, value, opts) => storage.set(key, value, opts),
    delete: (key) => storage.delete(key),
  };
  const newGeneration = seqGen();
  let now = "2026-12-12T03:00:00.000Z";
  const jira = fakeJira({ permissions });
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
    jira: jira.client,
    now: () => now,
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
  let sent: unknown = undefined;
  const invoked: string[] = [];
  const asked: string[] = [];
  const rovoChats: unknown[] = [];
  host.command = (name, data) => {
    if (name === "reconcile") {
      const { forgeDoc } = z.looseObject({ forgeDoc: z.unknown() }).parse(data);
      if (!rootsOfEarlierApps.has(forgeDoc)) {
        rootOfThisApp = forgeDoc;
        sent = forgeDoc;
      }
      return undefined;
    }
    if (name === "isRovoEnabled" || name === "getContext") {
      asked.push(name);
      return name === "isRovoEnabled" ? rovoOfHost.isEnabled : rovoOfHost.context;
    }
    if (name === "openRovo") {
      asked.push(name);
      rovoChats.push(data);
      return rovoOfHost.opens;
    }
    if (name !== "invoke") {
      throw new Error(`the host has no answer to ${name}`);
    }
    const { functionKey, payload } = InvokeSchema.parse(data);
    invoked.push(functionKey);
    if (rejection !== undefined) {
      return rejectingWith(rejection.reason);
    }
    const handler = Object.entries(HANDLERS).find(([handlerName]) => handlerName === functionKey)?.[1];
    if (handler === undefined) {
      throw new Error(`there is no handler ${functionKey}`);
    }
    // A call without a payload reaches the resolver with an empty object, as on the tenant:
    // listAssessments and loadSample are called without one, and their strict schemas take it.
    return handler(deps, { payload: payload ?? {}, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } });
  };
  ForgeReconciler.render(createElement(App));
  return {
    doc: () => ForgeDocSchema.parse(sent),
    invoked,
    kv,
    store,
    asked,
    rovoChats,
    jira,
    setNow: (next) => {
      now = next;
    },
    failNextSet: (isKey) => {
      failsNext = isKey;
    },
    readsThrough: (kvOf) => {
      reading = kvOf(storage);
    },
  };
}

function elementsOf(doc: ForgeDoc, type?: string): ForgeDoc[] {
  return [...(type === undefined || doc.type === type ? [doc] : []), ...doc.children.flatMap((child) => elementsOf(child, type))];
}

// The text that an element holds itself, as the reconciler gives it: one String child for every
// piece of text.
function ownText(element: ForgeDoc): string | undefined {
  const pieces = element.children.filter((child) => child.type === "String").map((child) => String(child.props.text));
  return pieces.length === 0 ? undefined : pieces.join("");
}

function textsOf(doc: ForgeDoc, type?: string): string[] {
  return elementsOf(doc, type).flatMap((element) => ownText(element) ?? []);
}

function everyText(element: ForgeDoc): string {
  return textsOf(element).join(" | ");
}

type Callback = (...given: unknown[]) => unknown;

function isCallback(value: unknown): value is Callback {
  return typeof value === "function";
}

function propFunctionOf(element: ForgeDoc, name: string): Callback {
  const prop = element.props[name];
  if (!isCallback(prop)) {
    throw new Error(`${element.type} has no ${name}`);
  }
  return prop;
}

function buttonOf(page: Page, text: string): ForgeDoc {
  const button = elementsOf(page.doc(), "Button").find((candidate) => ownText(candidate) === text);
  if (button === undefined) {
    throw new Error(`there is no button "${text}"`);
  }
  return button;
}

function press(page: Page, text: string): void {
  const button = buttonOf(page, text);
  expect(button.props.isDisabled).not.toBe(true);
  propFunctionOf(button, "onClick")();
}

function selectOf(page: Page, inputId: string): ForgeDoc {
  // The reconciler puts a prefix of its own before every id.
  const select = elementsOf(page.doc(), "Select").find((candidate) => String(candidate.props.inputId).endsWith(`-${inputId}`));
  if (select === undefined) {
    throw new Error(`there is no Select ${inputId}`);
  }
  return select;
}

const OptionsSchema = z.array(z.strictObject({ label: z.string(), value: z.string() }));

// The host gives onChange a copy of the option, never the object that the app gave it.
function choose(page: Page, inputId: string, label: string): void {
  const select = selectOf(page, inputId);
  const option = OptionsSchema.parse(select.props.options).find((candidate) => candidate.label === label);
  if (option === undefined) {
    throw new Error(`the Select ${inputId} has no option "${label}"`);
  }
  propFunctionOf(select, "onChange")({ ...option });
}

// The rows of the body. The cells of the head are in the table itself, before the rows.
function rowsOf(page: Page): string[][] {
  return elementsOf(page.doc(), "Row").map((row) => elementsOf(row, "Cell").map((cell) => everyText(cell)));
}

function headCellsOf(page: Page): ForgeDoc[] {
  // One reading of the document: every reading gives new objects.
  const doc = page.doc();
  const cellsInRows = elementsOf(doc, "Row").flatMap((row) => elementsOf(row, "Cell"));
  return elementsOf(doc, "Cell").filter((cell) => !cellsInRows.includes(cell));
}

function headOf(page: Page): string[] {
  return headCellsOf(page).map((cell) => everyText(cell));
}

async function shows(page: Page, text: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc())).toContain(text);
    },
    { timeout: 10_000 },
  );
}

// The CI gate comes first, in the three steps of its setup.
const SETTINGS_HEADINGS = ["Settings", "CI gate", "1. Create a token", "2. Add two secrets", "3. Add the workflow", "What ContextGuard checks", "Versions"];

// The UI pass: Onboarding has no heading with the name of the app, which the page of Jira has above
// it.
const ONBOARDING_HEADING = "See which evidence still holds after a FHIR upgrade";
const ONBOARDING_HEADINGS = [ONBOARDING_HEADING, "Get started in three steps", "1. Try the sample", "2. Check your own MedicationRequest", "3. Gate your releases", "Terms used"];

// The summary is four cards, each with its number and then its label. The hint below them has a
// test of its own.
const SAMPLE_SUMMARY = ["3 Evidence still valid", "3 Needs action", "1 Needs context", "0 Excluded by approved scope"];

function summaryOf(page: Page): string[] {
  return elementsOf(page.doc(), "Box").map((card) => textsOf(card, "Text").slice(0, 2).join(" "));
}

async function showsSummary(page: Page, summary: string[]): Promise<void> {
  await vi.waitFor(
    () => {
      expect(summaryOf(page)).toEqual(summary);
    },
    { timeout: 10_000 },
  );
}

// A time as a screen shows it, which is the date and the time of the reader.
function shownTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

// The time of an assessment whose label would be the one of another, with its second.
function shownTimeWithSeconds(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(new Date(iso));
}

// The cell of a claim has a zero-width space after every dot. The two claims of the sample have a
// name, which stands above the path in the cell, and everyText joins the two.
const DOSAGE_CELL = "Dosage instructions | MedicationRequest.\u200BdosageInstruction";
const REQUESTER_CELL = "Who requested the medication | MedicationRequest.\u200Brequester";
const LOAD_SAMPLE = "Load sample migration (US Core 3.1.1 → 6.1.0)";

test("a project without an assessment shows Onboarding, and the sample opens with its numbers", async () => {
  const page = openApp(ADMIN);

  await shows(page, ONBOARDING_HEADING);
  expect(textsOf(page.doc(), "Heading")).toEqual(ONBOARDING_HEADINGS);
  expect(textsOf(page.doc())).toContain(
    "The sample is synthetic. Specifications are published HL7 US Core profiles, plus one synthetic specification that is marked as such.",
  );
  expect(page.invoked).toEqual(["listAssessments"]);

  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);

  const texts = textsOf(page.doc());
  expect(textsOf(page.doc(), "Heading")).toEqual(["Meridian sample migration", "What changed in the specification"]);
  expect(texts).toContain("US Core 3.1.1 → 6.1.0");
  expect(textsOf(page.doc(), "Lozenge")).toContain("Published HL7 US Core");
  expect(texts).toContain("Done in Jira, not verified: 0");
  expect(page.invoked).toEqual(["listAssessments", "loadSample", "listAssessments", "getAssessment"]);

  // Every class is one line, "<label>: <n> change events", and no line has a percentage.
  const classLines = texts.filter((text) => text.endsWith(" change events"));
  expect(classLines.map((line) => line.replace(/: \d+ change events$/, ""))).toEqual([
    "Supported changes on mapped claims",
    "On mapped claims that need context",
    "Supported, but no claim is mapped",
    "Not evaluated by ContextGuard",
  ]);
  expect(texts.filter((text) => text.includes("%"))).toEqual([]);

  // The lists are folded until their line is pressed.
  expect(texts).not.toContain("MedicationRequest.requester: 1..1 → 0..1 (relaxed)");
  for (const line of textsOf(page.doc(), "Button").filter((text) => text.endsWith(" change events"))) {
    press(page, line);
  }
  await shows(page, "MedicationRequest.requester: 1..1 → 0..1 (relaxed)");
  expect(textsOf(page.doc()).filter((text) => text.includes("us-core-21"))).not.toEqual([]);

  expect(headOf(page)).toEqual(["Artifact", "Claim", "Verdict", "Why", "Next step", "Work item", ""]);
  // The conflict, then what is to revalidate, then what needs context, then the rest, each by the
  // name of its artifact. The verdicts are the ones of the sample.
  expect(rowsOf(page).map((cells) => cells.slice(0, 3))).toEqual([
    ["order-d", REQUESTER_CELL, "Confirmed conflict"],
    ["case-t", DOSAGE_CELL, "Revalidation required"],
    ["order-e", REQUESTER_CELL, "Revalidation required"],
    ["integration-f", REQUESTER_CELL, "Insufficient context"],
    ["order-b", REQUESTER_CELL, "Evidence retained"],
    ["plan-a", REQUESTER_CELL, "Evidence retained"],
    ["plan-c", REQUESTER_CELL, "Selected check passed"],
  ]);
  expect(rowsOf(page).find((cells) => cells.at(0) === "plan-a")).toEqual([
    "plan-a",
    REQUESTER_CELL,
    "Evidence retained",
    "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required.",
    "No action needed.",
    "—",
    "Inspect",
  ]);

  choose(page, "finding-filter", "Needs action");
  await vi.waitFor(() => {
    expect(rowsOf(page)).toHaveLength(3);
  });
  const verdictsShown = rowsOf(page).map((cells) => cells[2]);
  expect(verdictsShown.every((verdict) => verdict === "Revalidation required" || verdict === "Confirmed conflict")).toBe(true);

  choose(page, "finding-filter", "Needs context");
  await vi.waitFor(() => {
    expect(rowsOf(page)).toHaveLength(1);
  });
  expect(rowsOf(page)[0]?.[2]).toBe("Insufficient context");
  expect(rowsOf(page)[0]?.[4]).toBe("ContextGuard cannot decide this claim. Confirm with the integration owner whether it applies.");

  choose(page, "finding-filter", "All findings");
  await vi.waitFor(() => {
    expect(rowsOf(page)).toHaveLength(7);
  });
});

function textAreaOf(page: Page): ForgeDoc {
  const textArea = elementsOf(page.doc(), "TextArea").at(0);
  if (textArea === undefined) {
    throw new Error("there is no TextArea");
  }
  return textArea;
}

// The reconciler puts a prefix of its own before every id.
function textAreaWithId(page: Page, id: string): ForgeDoc {
  const textArea = elementsOf(page.doc(), "TextArea").find((candidate) => String(candidate.props.id).endsWith(`-${id}`));
  if (textArea === undefined) {
    throw new Error(`there is no TextArea ${id}`);
  }
  return textArea;
}

function bundleFieldOf(page: Page): ForgeDoc {
  return textAreaWithId(page, "assessment-bundle");
}

function resourcesFieldOf(page: Page): ForgeDoc {
  return textAreaWithId(page, "medication-requests");
}

function tabsOf(page: Page): ForgeDoc {
  const tabs = elementsOf(modalOf(page), "Tabs").at(0);
  if (tabs === undefined) {
    throw new Error("the modal has no Tabs");
  }
  return tabs;
}

// The import modal opens on the tab of resources. A bundle is pasted on the second tab, whose
// button is Import.
async function opensTheBundleTab(page: Page): Promise<void> {
  press(page, "Import your data");
  await shows(page, IMPORT_WARNING);
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(textsOf(modalOf(page), "Button")).toContain("Import");
  });
}

// A bundle above the limit is not sent. What the resolver refuses is shown as it answers.
test("Import refuses a bundle above the limit without a call, and shows what the resolver refuses", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");

  await opensTheBundleTab(page);
  expect(textsOf(page.doc(), "Label")).toContain("Assessment bundle (JSON)");

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "x".repeat(399_984) } });
  press(page, "Import");
  await shows(page, "Too large to import. The limit is 400 KB.");
  expect(page.invoked).toEqual(["listAssessments"]);

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  press(page, "Import");
  await shows(page, "The input failed validation.");
  expect(textsOf(page.doc())).not.toContain("Too large to import. The limit is 400 KB.");
  expect(page.invoked).toEqual(["listAssessments", "importBundle"]);
});

// Home opens the assessment that was created last, and the Select changes to another one.
test("Home opens the newest assessment, and the Select opens another one", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  // With one assessment there is nothing to change to.
  expect(elementsOf(page.doc(), "Select").map((select) => String(select.props.inputId).replace(/^.*-finding-filter$/, "finding-filter"))).toEqual(["finding-filter"]);

  // The maximum bundle is imported a minute later, from the page of the sample, and the page then
  // has it. The sample is chosen again, so that Home has an assessment to leave.
  page.setNow("2026-12-12T03:01:00.000Z");
  const { name } = buildMaxBundle();
  await importFromThePage(page, JSON.stringify(buildMaxBundle()));
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Heading")[0]).toBe(name);
    },
    { timeout: 20_000 },
  );
  // The time of an assessment is the one of the reader.
  const sample = `Meridian sample migration · ${shownTime("2026-12-12T03:00:00.000Z")}`;
  choose(page, "assessment-shown", sample);
  await showsSummary(page, SAMPLE_SUMMARY);
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });

  // Home reads the list when it is opened, and opens the assessment that was created last.
  press(page, "Assessments");
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Heading")[0]).toBe(name);
    },
    { timeout: 10_000 },
  );

  const options = OptionsSchema.parse(selectOf(page, "assessment-shown").props.options);
  expect(options.map((option) => option.label)).toEqual([`${name} · ${shownTime("2026-12-12T03:01:00.000Z")}`, sample]);
  expect(textsOf(page.doc(), "Label")).toEqual(["Assessments", "Show"]);

  choose(page, "assessment-shown", sample);
  await showsSummary(page, SAMPLE_SUMMARY);
  expect(textsOf(page.doc(), "Heading")[0]).toBe("Meridian sample migration");
}, 60_000);

// "Try it in five minutes" of the README, in its order: the sample, Inspect and back with
// Assessments, the Axid order with and without its requester, then the sample again from the list of
// assessments to close case-t.
test("the five-minute path of the README goes from the sample to the two imports of the Axid order and back to case-t, which its fixed artifact closes", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  pressInspect(page, "order-d");
  await showsVerdict(page, "Confirmed conflict");
  press(page, "Assessments");
  await showsSummary(page, SAMPLE_SUMMARY);

  press(page, "Import your data");
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  press(page, IMPORT_AND_CHECK);
  await opensItsAssessmentWith(page, "Selected check passed");
  press(page, "Import your data");
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  typesResources(page, JSON.stringify(Object.fromEntries(Object.entries(axid).filter(([key]) => key !== "requester")), null, 2));
  press(page, IMPORT_AND_CHECK);
  await opensItsAssessmentWith(page, "Confirmed conflict");

  expect(textsOf(page.doc(), "Label")).toContain("Assessments");
  choose(page, "assessment-shown", `Meridian sample migration · ${shownTime("2026-12-12T03:00:00.000Z")}`);
  await showsSummary(page, SAMPLE_SUMMARY);
  pressInspect(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  press(page, "Run check");
  await showsVerdict(page, "Confirmed conflict");
  await revalidatesWithTheFixedArtifact(page);
  await showsVerdict(page, "Selected check passed");
}, 60_000);

// An answer with ok: false is shown as an error, with the text of the resolver. Loading the sample
// needs ADMINISTER_PROJECTS.
test("what the resolver refuses is shown as an error", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await shows(page, "Import your data");

  press(page, LOAD_SAMPLE);

  await shows(page, "You need the ADMINISTER_PROJECTS permission in this project.");
  const messages = elementsOf(page.doc(), "SectionMessage").filter((candidate) => candidate.props.appearance === "error");
  expect(messages.map((message) => everyText(message))).toEqual(["You need the ADMINISTER_PROJECTS permission in this project."]);
});

const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";

// A resolver that throws makes invoke reject, and the runtime can reject a call too. What invoke
// rejects with is no text for a user. The page shows the text of COULD_NOT_COMPLETE for a request
// that could not be completed, and no screen of the app; the reason is given to the console of the
// browser, with the name of the call.
test.each([
  { kind: "an error", reason: new Error("synthetic-rejection-marker") },
  { kind: "an object that is no error", reason: { marker: "synthetic-rejection-marker" } },
])("a call that the host rejects with $kind is shown as a request that could not be completed, and its reason goes to the console", async ({ reason }) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = openApp(ADMIN, { reason });

  await vi.waitFor(() => {
    expect(errorsOf(page)).toHaveLength(1);
  });
  expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  expect(textsOf(page.doc(), "Heading")).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-rejection-marker");
  expect(JSON.stringify(page.doc())).not.toContain("[object Object]");
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("listAssessments"), reason);
});

const SYNTHETIC_SPEC_PAIR = { synthetic: true, source: { structureDefinition: syntheticV1, sourceUrl: "synthetic" }, target: { structureDefinition: syntheticV2, sourceUrl: "synthetic" } };

// A small custom bundle, synthetic like every other: one artifact with one claim.
function tighteningBundle(name: string, artifactName = "x"): string {
  return JSON.stringify({
    name,
    specPairs: [SYNTHETIC_SPEC_PAIR],
    artifacts: [{ name: artifactName, revisions: [medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] })] }],
    evidence: [checkSeed(artifactName, "SOURCE", SYNTHETIC, DOSAGE)],
    mappings: [mapping(artifactName, SYNTHETIC, DOSAGE)],
  });
}

const IMPORT_WARNING = "Use synthetic test data only. Do not paste patient data.";

// Presses "Import your data" on the screen that is shown, picks the tab of the bundle, gives the
// text and presses Import.
async function importFromThePage(page: Page, bundleJson: string): Promise<void> {
  await opensTheBundleTab(page);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: bundleJson } });
  press(page, "Import");
}

async function opens(page: Page, name: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Heading")[0]).toBe(name);
    },
    { timeout: 10_000 },
  );
}

// The page of an assessment has the button and the modal of Onboarding, so that a second assessment
// is made without a reset.
test("the page of an assessment imports another bundle, and opens it", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);

  page.setNow("2026-12-12T03:01:00.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));

  await opens(page, "Synthetic tightening");
  // The modal is closed, and the page has the assessment that was imported.
  expect(textsOf(page.doc())).not.toContain(IMPORT_WARNING);
  expect(textsOf(page.doc())).toContain("Specification 1.0.0 → 2.0.0");
  expect(rowsOf(page).map((cells) => cells.slice(0, 2))).toEqual([["x", DOSAGE_CELL]]);
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
  await vi.waitFor(() => {
    expect(OptionsSchema.parse(selectOf(page, "assessment-shown").props.options).map((option) => option.label)).toEqual([
      `Synthetic tightening · ${shownTime("2026-12-12T03:01:00.000Z")}`,
      `Meridian sample migration · ${shownTime("2026-12-12T03:00:00.000Z")}`,
    ]);
  });
  // The page of the second assessment can import a third.
  expect(textsOf(page.doc(), "Button")).toContain("Import your data");
});

// A project holds 10 assessments, and the text of the limit is the resolver's.
test("the eleventh import is refused in the modal with the text of the limit", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  for (let count = 1; count <= 10; count += 1) {
    page.setNow(`2026-12-12T03:${String(count).padStart(2, "0")}:00.000Z`);
    await importFromThePage(page, tighteningBundle(`Synthetic tightening ${String(count)}`));
    await opens(page, `Synthetic tightening ${String(count)}`);
    await vi.waitFor(() => {
      expect(textsOf(page.doc())).not.toContain(IMPORT_WARNING);
    });
  }

  await importFromThePage(page, tighteningBundle("Synthetic tightening 11"));

  await shows(page, "Limit reached. Reset demo data to continue.");
  expect(textsOf(page.doc())).toContain(IMPORT_WARNING);
  expect(textsOf(page.doc(), "Heading")[0]).toBe("Synthetic tightening 10");
  expect(OptionsSchema.parse(selectOf(page, "assessment-shown").props.options)).toHaveLength(10);
}, 60_000);

// A modal that closes on Esc only cannot be closed with a mouse. "Cancel" stands beside "Import"
// and closes the modal without an import.
test("Cancel closes the import modal without an import", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await opensTheBundleTab(page);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", "Import"]]);

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: tighteningBundle("Synthetic tightening") } });
  press(page, "Cancel");

  await vi.waitFor(() => {
    expect(textsOf(page.doc())).not.toContain(IMPORT_WARNING);
  });
  expect(page.invoked).toEqual(["listAssessments"]);
  // Onboarding is still the screen: nothing was imported.
  expect(textsOf(page.doc(), "Heading")[0]).toBe(ONBOARDING_HEADING);
});

const RESOURCES_WARNING = "Use synthetic or test data only. Don't paste patient data. ContextGuard doesn't detect patient data.";
const AXID_EXAMPLE = "Use example: Axid order";
const TYLENOL_EXAMPLE = "Use example: Tylenol (self-prescribed)";
const IMPORT_AND_CHECK = "Import and check";
const AGAINST_TARGET = "US Core 6.1.0 — does each resource pass the new rule now?";
const AGAINST_SOURCE = "US Core 3.1.1 — record a check against the old version, then see what still holds in 6.1.0";
const NOT_JSON = "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line.";

const RadioOptionsSchema = z.array(z.looseObject({ name: z.string(), value: z.string(), label: z.string() }));

function radioGroupOf(page: Page): ForgeDoc {
  const group = elementsOf(modalOf(page), "RadioGroup").at(0);
  if (group === undefined) {
    throw new Error("the modal has no RadioGroup");
  }
  return group;
}

async function opensTheResourcesTab(page: Page): Promise<void> {
  await shows(page, "Import your data");
  press(page, "Import your data");
  await shows(page, RESOURCES_WARNING);
}

function typesResources(page: Page, resourcesText: string): void {
  propFunctionOf(resourcesFieldOf(page), "onChange")({ target: { value: resourcesText } });
}

async function opensItsAssessmentWith(page: Page, verdict: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Lozenge")).toEqual(["Published HL7 US Core", verdict]);
    },
    { timeout: 10_000 },
  );
  expect(textsOf(page.doc(), "Heading")[0]).toMatch(/^MedicationRequest import [0-9a-f]{8}$/);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
}

test("Import your data opens on the tab of MedicationRequest resources, whose Import and check waits for resources", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  const modal = modalOf(page);
  expect(textsOf(modal, "ModalTitle")).toEqual(["Import data"]);
  expect(textsOf(modal, "Tab")).toEqual(["MedicationRequest resources", "Assessment bundle (JSON)"]);
  expect(tabsOf(page).props.selected).toBe(0);
  const texts = textsOf(modal);
  for (const shown of [
    "Paste FHIR R4 MedicationRequest resources. ContextGuard turns them into an assessment for US Core 3.1.1 → 6.1.0 and checks them right away.",
    "Examples are official HL7 US Core 6.1.0 examples.",
    "ContextGuard checks one rule here: who requested the medication (MedicationRequest.requester, with us-core-21). It doesn't check the other changes in US Core 6.1.0.",
    RESOURCES_WARNING,
    IMPORT_WARNING,
  ]) {
    expect(texts).toContain(shown);
  }
  expect(textsOf(modal, "Label")).toEqual(["MedicationRequest resources (JSON)", "Check against", "Assessment bundle (JSON)"]);
  expect(resourcesFieldOf(page).props).toMatchObject({
    isMonospaced: true,
    minimumRows: 12,
    placeholder: "One resource, a JSON array, a FHIR Bundle, or one resource per line (NDJSON). Up to 8 MedicationRequest resources.",
  });
  expect(RadioOptionsSchema.parse(radioGroupOf(page).props.options).map(({ value, label }) => [value, label])).toEqual([
    ["TARGET", AGAINST_TARGET],
    ["SOURCE", AGAINST_SOURCE],
  ]);
  expect(radioGroupOf(page).props.value).toBe("TARGET");
  expect(textsOf(modal, "Button")).toEqual([AXID_EXAMPLE, TYLENOL_EXAMPLE, "Cancel", IMPORT_AND_CHECK]);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", IMPORT_AND_CHECK]]);
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
  expect(elementsOf(modal, "ListItem")).toEqual([]);
  expect(elementsOf(modal, "ErrorMessage")).toEqual([]);
  expect(page.invoked).toEqual(["listAssessments"]);
});

test("the Axid example fills the field and previews one MedicationRequest with its intent and its requester", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  expect(textsOf(modalOf(page), "ListItem")).toEqual(["1. Intent order, requester present"]);
  expect(resourcesFieldOf(page).props.defaultValue).toBe(JSON.stringify(axid, null, 2));
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).not.toBe(true);

  press(page, TYLENOL_EXAMPLE);
  await vi.waitFor(() => {
    expect(textsOf(modalOf(page), "ListItem")).toEqual(["1. Intent plan, requester present"]);
  });
  expect(page.invoked).toEqual(["listAssessments"]);
});

test("the preview counts the resources that are skipped, and names an intent that is no FHIR code and a missing requester", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  typesResources(page, JSON.stringify([axid, { resourceType: "Patient", id: "synthetic-patient-1" }, { ...axid, intent: "synthetic-intent", requester: undefined }]));

  await shows(page, "Ready to import 2 MedicationRequest resources. 1 other resource will be skipped.");
  expect(textsOf(modalOf(page), "ListItem")).toEqual(["1. Intent order, requester present", "2. Intent missing or not a FHIR code, requester missing"]);
});

test("Import and check of the Axid example opens its assessment, where the selected check passed on the published US Core pair", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const sent = sentFromNowOn();

  press(page, IMPORT_AND_CHECK);

  await opensItsAssessmentWith(page, "Selected check passed");
  expect(InvokeSchema.parse(sent.at(0))).toMatchObject({ functionKey: "importResources", payload: { resourcesText: JSON.stringify(axid, null, 2), against: "TARGET" } });
  expect(handlersOf(sent)).toEqual(["importResources", "listAssessments", "getAssessment"]);
});

test("the Axid example checked against US Core 3.1.1 keeps its evidence in 6.1.0", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");

  propFunctionOf(radioGroupOf(page), "onChange")({ target: { value: "SOURCE" } });
  await vi.waitFor(() => {
    expect(radioGroupOf(page).props.value).toBe("SOURCE");
  });
  press(page, IMPORT_AND_CHECK);

  await opensItsAssessmentWith(page, "Evidence retained");
});

// An imported intent can be any text, and every reader of the finding sees its evidence. So only a code
// of the FHIR binding is shown as it is.
test("an imported intent that is no FHIR code shows as missing in the evidence of its finding, and on no screen", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  const documents = documentsFromNowOn();

  typesResources(page, JSON.stringify({ resourceType: "MedicationRequest", intent: "synthetic-unlisted-code" }));
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  press(page, IMPORT_AND_CHECK);
  await opensItsAssessmentWith(page, "Insufficient context");
  pressInspect(page, "medicationrequest-1");
  await showsVerdict(page, "Insufficient context");

  expect(textRowsOf(tableWithHead(page, "Source")).map((row) => row.slice(0, 2))).toEqual([["Server check", "Observed count 0, intent missing or not a FHIR code"]]);
  expect(documents.filter((document) => document.includes("Observed count 0, intent missing or not a FHIR code"))).not.toEqual([]);
  expect(documents.filter((document) => document.includes("synthetic-unlisted-code"))).toEqual([]);
});

// A click that the host hands over while the button is disabled sends nothing either.
test("text that is no JSON shows its error, and Import and check stays disabled and sends nothing", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  typesResources(page, '{ "resourceType": ');
  await vi.waitFor(() => {
    expect(textsOf(modalOf(page), "ErrorMessage")).toEqual([NOT_JSON]);
  });
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
  propFunctionOf(buttonOf(page, IMPORT_AND_CHECK), "onClick")();
  await callsOfThisTurnAreSent();
  expect(page.invoked).toEqual(["listAssessments"]);

  typesResources(page, "");
  await vi.waitFor(() => {
    expect(elementsOf(modalOf(page), "ErrorMessage")).toEqual([]);
  });
  expect(elementsOf(modalOf(page), "ListItem")).toEqual([]);
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
});

// JSON.parse reads this text, and a recursive walk of what it reads would end the call stack inside
// the field's onChange.
test("text nested deeper than the call stack shows the limit of depth, and Import and check stays disabled", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  typesResources(page, DEEPLY_NESTED_RESOURCE_TEXT);
  await vi.waitFor(() => {
    expect(textsOf(modalOf(page), "ErrorMessage")).toEqual([NESTED_TOO_DEEPLY]);
  });
  expect(elementsOf(modalOf(page), "ListItem")).toEqual([]);
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
});

// JSON.parse reads 1e999 as Infinity, which the server refuses. The preview refuses it first, with the
// message that the server gives.
test("a number that JSON.parse reads as Infinity shows its message, and Import and check stays disabled", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);

  typesResources(page, '{"resourceType":"MedicationRequest","intent":"order","x":1e999}');
  await vi.waitFor(() => {
    expect(textsOf(modalOf(page), "ErrorMessage")).toEqual(["MedicationRequest 1 has a number that is too large."]);
  });
  expect(elementsOf(modalOf(page), "ListItem")).toEqual([]);
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
});

// Five resources of 90,000 bytes each pass the preview, and their payload is above the limit.
test("resources above the limit of an import are refused in the modal without a call", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  const large = { resourceType: "MedicationRequest", intent: "order", note: [{ text: "a".repeat(90_000) }] };

  typesResources(page, JSON.stringify(Array.from({ length: 5 }, () => large)));
  await shows(page, "Ready to import 5 MedicationRequest resources.");
  press(page, IMPORT_AND_CHECK);

  await shows(page, "Too large to import. The limit is 400 KB.");
  expect(page.invoked).toEqual(["listAssessments"]);
});

// A field that an example replaced can still hand over a change. It shows nothing any more, so the
// change is not what Import and check sends, whether it comes before the example is drawn or after.
test.each([
  { when: "in the turn of the example", drawn: (): Promise<void> => Promise.resolve() },
  {
    when: "after the example is drawn",
    drawn: async (page: Page): Promise<void> => {
      await shows(page, "Ready to import 1 MedicationRequest resource.");
    },
  },
])("a change of the field that an example replaced, handed over $when, is ignored, and Import and check sends the example", async ({ drawn }) => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  const replacedField = propFunctionOf(resourcesFieldOf(page), "onChange");

  press(page, AXID_EXAMPLE);
  await drawn(page);
  replacedField({ target: { value: JSON.stringify(tylenol) } });
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  await callsOfThisTurnAreSent();
  expect(textsOf(modalOf(page), "ListItem")).toEqual(["1. Intent order, requester present"]);
  const sent = sentFromNowOn();
  press(page, IMPORT_AND_CHECK);

  await opensItsAssessmentWith(page, "Selected check passed");
  expect(InvokeSchema.parse(sent.at(0))).toMatchObject({ functionKey: "importResources", payload: { resourcesText: JSON.stringify(axid, null, 2), against: "TARGET" } });
});

// Each tab has its own button. A click of a document of the other tab sends nothing.
test("Import and check of the tab of resources, handed over after the bundle tab is shown, sends nothing", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const importAndCheck = propFunctionOf(buttonOf(page, IMPORT_AND_CHECK), "onClick");

  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(1);
  });
  importAndCheck();
  await callsOfThisTurnAreSent();

  expect(page.invoked).toEqual(["listAssessments"]);
  expect(textsOf(modalOf(page), "ModalTitle")).toEqual(["Import data"]);
});

test("Import of the bundle tab, handed over after the tab of resources is shown, sends nothing", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await opensTheBundleTab(page);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  const importBundle = propFunctionOf(buttonOf(page, "Import"), "onClick");

  propFunctionOf(tabsOf(page), "onChange")(0);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(0);
  });
  importBundle();
  await callsOfThisTurnAreSent();

  expect(page.invoked).toEqual(["listAssessments"]);
  expect(textsOf(modalOf(page), "ModalTitle")).toEqual(["Import data"]);
});

const TOO_LARGE_TO_IMPORT = "Too large to import. The limit is 400 KB.";

// Five resources of 90,000 bytes each pass the preview, and their payload is above the limit.
async function refusesResourcesAboveTheLimit(page: Page): Promise<void> {
  await opensTheResourcesTab(page);
  const large = { resourceType: "MedicationRequest", intent: "order", note: [{ text: "a".repeat(90_000) }] };
  typesResources(page, JSON.stringify(Array.from({ length: 5 }, () => large)));
  await shows(page, "Ready to import 5 MedicationRequest resources.");
  press(page, IMPORT_AND_CHECK);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([TOO_LARGE_TO_IMPORT]);
  });
}

// A refusal is about what the modal showed when it was refused. Another tab, an example or an edit of
// that text shows something else, so the refusal goes with it.
test.each([
  {
    change: "a change to the bundle tab",
    makes: (page: Page): void => {
      propFunctionOf(tabsOf(page), "onChange")(1);
    },
  },
  {
    change: "an example",
    makes: (page: Page): void => {
      press(page, AXID_EXAMPLE);
    },
  },
  {
    change: "an edit of the resources",
    makes: (page: Page): void => {
      typesResources(page, JSON.stringify(axid));
    },
  },
])("the refusal of resources above the limit goes with $change", async ({ makes }) => {
  const page = openApp(ADMIN);
  await refusesResourcesAboveTheLimit(page);

  makes(page);

  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([]);
  });
  expect(page.invoked).toEqual(["listAssessments"]);
});

test("the refusal of a bundle goes with a change to the tab of resources", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await opensTheBundleTab(page);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "x".repeat(399_984) } });
  press(page, "Import");
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([TOO_LARGE_TO_IMPORT]);
  });

  propFunctionOf(tabsOf(page), "onChange")(0);

  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([]);
  });
});

// A refusal is about the tab that sent the import. One that comes after the user changed tabs
// waits on that tab, and an edit there takes it away.
test("a refusal that comes after a change of tab shows only on the tab that sent the import", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const importing = holdNext("importResources");
  press(page, IMPORT_AND_CHECK);
  await vi.waitFor(() => {
    expect(importing.hasItsCall()).toBe(true);
  });

  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(1);
  });
  importing.release();
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).not.toBe(true);
  });
  await callsOfThisTurnAreSent();
  expect(errorsIn(modalOf(page))).toEqual([]);

  propFunctionOf(tabsOf(page), "onChange")(0);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual(["You need the ADMINISTER_PROJECTS permission in this project."]);
  });

  typesResources(page, JSON.stringify(tylenol));
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([]);
  });
});

// A bundle that is no JSON, sent and refused while its answer is held. The handler has answered
// when this returns, and the app has not seen the answer yet.
async function sendsABundleThatIsNoJson(page: Page): Promise<{ release: () => void }> {
  await shows(page, "Import your data");
  await opensTheBundleTab(page);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  const importing = holdNextAnswer("importBundle");
  press(page, "Import");
  await vi.waitFor(() => {
    expect(importing.isAnswered()).toBe(true);
  });
  return importing;
}

async function receivesTheHeldAnswer(page: Page, importing: { release: () => void }): Promise<void> {
  importing.release();
  // Cancel is on both tabs and waits while an import is under way.
  await vi.waitFor(() => {
    expect(buttonIn(modalOf(page), "Cancel").props.isDisabled).not.toBe(true);
  });
  await callsOfThisTurnAreSent();
}

const BUNDLE_REFUSED = "The input failed validation.";

// A refusal is about the text that was sent. It arrives after the user changed that text, or picked
// the other tab and an example there, and then it is about no text that the modal holds.
test("a refusal that arrives after an example on the other tab does not show beside that example", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsABundleThatIsNoJson(page);

  propFunctionOf(tabsOf(page), "onChange")(0);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  await receivesTheHeldAnswer(page, importing);

  expect(errorsIn(modalOf(page))).toEqual([]);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
});

test("a refusal that arrives after the sent bundle was replaced does not show", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsABundleThatIsNoJson(page);

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: '{"name":"Synthetic bundle"}' } });
  await receivesTheHeldAnswer(page, importing);

  expect(errorsIn(modalOf(page))).toEqual([]);
});

test("a refusal that arrives while the sent bundle is unchanged shows", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsABundleThatIsNoJson(page);

  await receivesTheHeldAnswer(page, importing);

  expect(errorsIn(modalOf(page))).toEqual([BUNDLE_REFUSED]);
});

// A change of tab alone leaves the sent text as it was, so the refusal waits on its tab.
test("a refusal that arrives on the other tab shows when the user goes back to the unchanged bundle", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsABundleThatIsNoJson(page);

  propFunctionOf(tabsOf(page), "onChange")(0);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(0);
  });
  await receivesTheHeldAnswer(page, importing);
  expect(errorsIn(modalOf(page))).toEqual([]);

  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([BUNDLE_REFUSED]);
  });
});

// The tab that is shown picked again, and the text of the tab that is not shown, change nothing that
// was refused.
test("the refusal stays while the modal shows what was refused", async () => {
  const page = openApp(ADMIN);
  await refusesResourcesAboveTheLimit(page);

  propFunctionOf(tabsOf(page), "onChange")(0);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{}" } });
  await callsOfThisTurnAreSent();

  expect(errorsIn(modalOf(page))).toEqual([TOO_LARGE_TO_IMPORT]);
  expect(tabsOf(page).props.selected).toBe(0);
});

// A text can be hundreds of kilobytes, and each document crosses the bridge. Typing draws a document
// only when it takes a refusal away.
test("typing while nothing is refused draws no new document, and the first edit after a refusal draws one", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await opensTheBundleTab(page);
  const typing = documentsFromNowOn();

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{}" } });
  await callsOfThisTurnAreSent();
  expect(typing).toEqual([]);

  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "x".repeat(399_984) } });
  press(page, "Import");
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([TOO_LARGE_TO_IMPORT]);
  });
  const editing = documentsFromNowOn();
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([]);
  });
  const drawnByTheFirstEdit = editing.length;
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{}" } });
  await callsOfThisTurnAreSent();

  expect(drawnByTheFirstEdit).toBe(1);
  expect(editing).toHaveLength(1);
});

test("while resources are imported, Load sample and Import your data are disabled, and the import then opens its assessment", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const importing = holdNext("importResources");
  press(page, IMPORT_AND_CHECK);
  await vi.waitFor(() => {
    expect(importing.hasItsCall()).toBe(true);
  });
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
  expect(buttonOf(page, "Cancel").props.isDisabled).toBe(true);

  propFunctionOf(modalOf(page), "onClose")();
  await hasNoModal(page);
  expect(screenButtonOf(page, LOAD_SAMPLE).props.isDisabled).toBe(true);
  const opener = screenButtonOf(page, "Import your data");
  expect(opener.props.isDisabled).toBe(true);
  propFunctionOf(opener, "onClick")();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  importing.release();
  await opensItsAssessmentWith(page, "Selected check passed");
  expect(page.invoked.filter((handler) => handler === "importResources" || handler === "loadSample")).toEqual(["importResources"]);
});

// Every modal starts again: on the tab of resources, with an empty field and the new version.
test("an import modal that is opened again starts on the tab of resources, without text, checking against 6.1.0", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  propFunctionOf(radioGroupOf(page), "onChange")({ target: { value: "SOURCE" } });
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(1);
  });
  press(page, "Cancel");
  await hasNoModal(page);

  await opensTheResourcesTab(page);
  expect(tabsOf(page).props.selected).toBe(0);
  expect(radioGroupOf(page).props.value).toBe("TARGET");
  expect(resourcesFieldOf(page).props.defaultValue).toBe("");
  expect(elementsOf(modalOf(page), "ListItem")).toEqual([]);
  expect(buttonOf(page, IMPORT_AND_CHECK).props.isDisabled).toBe(true);
});

const LIMIT_REACHED = "Limit reached. Reset demo data to continue.";

// The project then holds as many assessments as it may, so the import of new resources is refused.
async function fillsTheProject(page: Page): Promise<void> {
  const repo = await openKvsRepository(page.kv, "10000", seqGen());
  for (let count = 1; count <= 10; count += 1) {
    const bundle: unknown = JSON.parse(tighteningBundle(`Synthetic tightening ${String(count)}`));
    await importAssessmentBundle({ repo, now: () => "2026-12-12T02:00:00.000Z" }, bundle, { accountId: "synthetic-account-1" }, "CUSTOM");
  }
}

function picksAgainst(page: Page, value: "SOURCE" | "TARGET"): void {
  propFunctionOf(radioGroupOf(page), "onChange")({ target: { value } });
}

// The Axid order sent against 3.1.1, into a project that is full, and refused while its answer is
// held. The handler has answered when this returns, and the app has not seen the answer yet.
async function sendsTheAxidOrderAgainstTheOldVersion(page: Page): Promise<{ release: () => void }> {
  await fillsTheProject(page);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  picksAgainst(page, "SOURCE");
  await vi.waitFor(() => {
    expect(radioGroupOf(page).props.value).toBe("SOURCE");
  });
  const importing = holdNextAnswer("importResources");
  press(page, IMPORT_AND_CHECK);
  await vi.waitFor(() => {
    expect(importing.isAnswered()).toBe(true);
  });
  return importing;
}

// The choice is sent with the resources, so a refusal of the other choice is about nothing that the
// modal shows.
test("a refusal that arrives after Check against was changed does not show", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsTheAxidOrderAgainstTheOldVersion(page);

  picksAgainst(page, "TARGET");
  await vi.waitFor(() => {
    expect(radioGroupOf(page).props.value).toBe("TARGET");
  });
  await receivesTheHeldAnswer(page, importing);

  expect(errorsIn(modalOf(page))).toEqual([]);
});

// Only a change of the choice changes what would be sent.
test("a refusal stays while the choice that was sent is picked again, and goes when the other one is picked", async () => {
  const page = openApp(ADMIN);
  const importing = await sendsTheAxidOrderAgainstTheOldVersion(page);

  picksAgainst(page, "SOURCE");
  await receivesTheHeldAnswer(page, importing);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([LIMIT_REACHED]);
  });
  picksAgainst(page, "SOURCE");
  await callsOfThisTurnAreSent();
  expect(errorsIn(modalOf(page))).toEqual([LIMIT_REACHED]);

  picksAgainst(page, "TARGET");
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([]);
  });
});

// A button of an earlier document can be handed over while the write of the other tab is under way.
// The write lock turns it away, so the refusal of that write stays with the tab that sent it.
test("Import and check of an earlier document, handed over while a bundle is imported, leaves the bundle's refusal on its tab", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const importAndCheckOfThen = propFunctionOf(buttonOf(page, IMPORT_AND_CHECK), "onClick");
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(1);
  });
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  const importing = holdNextAnswer("importBundle");
  press(page, "Import");
  await vi.waitFor(() => {
    expect(importing.isAnswered()).toBe(true);
  });
  propFunctionOf(tabsOf(page), "onChange")(0);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(0);
  });

  importAndCheckOfThen();
  await receivesTheHeldAnswer(page, importing);

  expect(page.invoked.filter((handler) => handler === "importResources" || handler === "importBundle")).toEqual(["importBundle"]);
  expect(errorsIn(modalOf(page))).toEqual([]);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([BUNDLE_REFUSED]);
  });
});

// A click that sends nothing, here one on a text that is no JSON, is no sender either, so a refusal
// that waits on the other tab still waits there.
test("Import and check of an earlier document on a text that is no JSON leaves a waiting refusal on its tab", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  const importAndCheckOfThen = propFunctionOf(buttonOf(page, IMPORT_AND_CHECK), "onClick");
  typesResources(page, '{ "resourceType": ');
  await shows(page, NOT_JSON);
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(1);
  });
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: "{" } });
  const importing = holdNextAnswer("importBundle");
  press(page, "Import");
  await vi.waitFor(() => {
    expect(importing.isAnswered()).toBe(true);
  });
  propFunctionOf(tabsOf(page), "onChange")(0);
  await vi.waitFor(() => {
    expect(tabsOf(page).props.selected).toBe(0);
  });
  await receivesTheHeldAnswer(page, importing);
  expect(errorsIn(modalOf(page))).toEqual([]);

  importAndCheckOfThen();
  await callsOfThisTurnAreSent();

  expect(errorsIn(modalOf(page))).toEqual([]);
  propFunctionOf(tabsOf(page), "onChange")(1);
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([BUNDLE_REFUSED]);
  });
});

// Every document that the app sends from now on, as JSON when it is sent. The reconciler changes a
// document after it is sent, so each is kept as text.
function documentsFromNowOn(): string[] {
  const documents: string[] = [];
  const answer = host.command;
  host.command = (name, data) => {
    if (name === "reconcile") {
      documents.push(JSON.stringify(data));
    }
    return answer(name, data);
  };
  return documents;
}

// What the app sends from now on, each call with its payload.
function sentFromNowOn(): unknown[] {
  const sent: unknown[] = [];
  const answer = host.command;
  host.command = (name, data) => {
    if (name === "invoke") {
      sent.push(data);
    }
    return answer(name, data);
  };
  return sent;
}

// Keeps the answer to the next call of the handler until release is called. hasItsCall says
// whether that call was sent.
function holdNext(functionKey: string): { release: () => void; hasItsCall: () => boolean } {
  const answer = host.command;
  let isSent = false;
  const held = {
    release: (): void => {
      throw new Error(`no ${functionKey} is held`);
    },
    hasItsCall: (): boolean => isSent,
  };
  host.command = (name, data) => {
    if (name !== "invoke" || InvokeSchema.parse(data).functionKey !== functionKey) {
      return answer(name, data);
    }
    // The next one only: a call after it is answered at once, or held by a hold of its own.
    host.command = answer;
    isSent = true;
    return new Promise((resolve) => {
      held.release = () => {
        resolve(answer(name, data));
      };
    });
  };
  return held;
}

// Lets the handler answer the next call at once, and keeps that answer from the app until release
// is called: the store has what the call wrote, and only the way back of the answer is slow.
// isAnswered says whether the handler has answered.
function holdNextAnswer(functionKey: string): { release: () => void; isAnswered: () => boolean } {
  const answer = host.command;
  let isAnswered = false;
  const held = {
    release: (): void => {
      throw new Error(`no answer to ${functionKey} is held`);
    },
    isAnswered: (): boolean => isAnswered,
  };
  host.command = (name, data) => {
    if (name !== "invoke" || InvokeSchema.parse(data).functionKey !== functionKey) {
      return answer(name, data);
    }
    // The next one only, as for holdNext.
    host.command = answer;
    const answered = Promise.resolve(answer(name, data)).then((value: unknown) => {
      isAnswered = true;
      return value;
    });
    return new Promise((resolve) => {
      held.release = () => {
        resolve(answered);
      };
    });
  };
  return held;
}

// Lets what the app began in this turn reach the host: a call is sent some promises after the
// click that asks for it.
async function callsOfThisTurnAreSent(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

// An import that is under way cannot be called back, so Cancel waits for its answer as Import
// does.
test("Cancel is disabled while an import is under way", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const held = holdNext("importBundle");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));

  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  expect(buttonOf(page, "Cancel").props.isDisabled).toBe(true);

  held.release();
  await opens(page, "Synthetic tightening");
});

// A table that gives the room to the long reasons wraps "integration-f" onto two lines. Every
// column but the one of Inspect has a width of its own, as a percentage of the table, and no column
// cuts its text.
test("every column but the one of Inspect has a width of its own, and no column cuts its text", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);

  const head = headCellsOf(page);
  expect(head.map((cell) => everyText(cell)).at(0)).toBe("Artifact");
  expect(head.map((cell) => cell.props.width)).toEqual([12, 18, 12, 28, 20, 8, undefined]);
  expect(head.filter((cell) => cell.props.shouldTruncate === true)).toEqual([]);
  expect(rowsOf(page).map((cells) => cells.at(0))).toContain("integration-f");
});

function modalOf(page: Page): ForgeDoc {
  const modal = elementsOf(page.doc(), "Modal").at(0);
  if (modal === undefined) {
    throw new Error("there is no Modal");
  }
  return modal;
}

function errorsIn(element: ForgeDoc): string[] {
  return elementsOf(element, "SectionMessage")
    .filter((candidate) => candidate.props.appearance === "error")
    .map((message) => textsOf(message, "Text").join(" | "));
}

function errorsOf(page: Page): string[] {
  return errorsIn(page.doc());
}

// Two bundles with one name that are imported in one minute need labels that differ in the Select,
// or the reader cannot tell which is which.
test("two assessments with one name that were imported in one minute have labels that differ, and each opens its own", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  page.setNow("2026-12-12T03:01:00.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));
  await opens(page, "Synthetic tightening");
  expect(rowsOf(page).map((cells) => cells.at(0))).toEqual(["x"]);
  page.setNow("2026-12-12T03:01:25.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening", "y"));
  await vi.waitFor(() => {
    expect(rowsOf(page).map((cells) => cells.at(0))).toEqual(["y"]);
  });

  const first = `Synthetic tightening · ${shownTimeWithSeconds("2026-12-12T03:01:00.000Z")}`;
  const second = `Synthetic tightening · ${shownTimeWithSeconds("2026-12-12T03:01:25.000Z")}`;
  await vi.waitFor(() => {
    expect(OptionsSchema.parse(selectOf(page, "assessment-shown").props.options).map((option) => option.label)).toEqual([second, first]);
  });

  choose(page, "assessment-shown", first);
  await vi.waitFor(() => {
    expect(rowsOf(page).map((cells) => cells.at(0))).toEqual(["x"]);
  });
  choose(page, "assessment-shown", second);
  await vi.waitFor(() => {
    expect(rowsOf(page).map((cells) => cells.at(0))).toEqual(["y"]);
  });
});

// In this order: the sample, an import whose answer is slow, Esc, Settings and back, and then the
// answer. The page that is there then read the list before the import was stored, and the page that
// counted the import is gone; the Select must still have the import, and Home must open it.
test("an import that is answered after the user went to Settings and back is in the Select, and Home opens it", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  page.setNow("2026-12-12T03:01:00.000Z");
  const held = holdNext("importBundle");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  press(page, "Assessments");
  await showsSummary(page, SAMPLE_SUMMARY);

  held.release();

  await opens(page, "Synthetic tightening");
  const imported = `Synthetic tightening · ${shownTime("2026-12-12T03:01:00.000Z")}`;
  const sample = `Meridian sample migration · ${shownTime("2026-12-12T03:00:00.000Z")}`;
  await vi.waitFor(() => {
    expect(OptionsSchema.parse(selectOf(page, "assessment-shown").props.options).map((option) => option.label)).toEqual([imported, sample]);
  });
  // Home is left for the sample first, so that the press on Assessments has an assessment to open.
  choose(page, "assessment-shown", sample);
  await opens(page, "Meridian sample migration");
  press(page, "Assessments");
  await opens(page, "Synthetic tightening");
});

// Esc closes the modal while an import is under way. When the resolver then refuses the import, the
// modal is no place for its text any more, so the page shows it, until it is dismissed.
test("an import that fails after its modal was closed shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const held = holdNext("importBundle");
  await importFromThePage(page, '{ "synthetic-marker": ');
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(errorsOf(page)).toEqual([]);
  // The user has gone to another view when the answer comes, and the text is there all the same.
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });

  held.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-marker");
  press(page, "Assessments");
  await shows(page, "Import your data");
  expect(errorsOf(page)).toEqual(["The input failed validation."]);

  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The text stays until the next import: it goes when that import is sent, not when it is answered.
test("the text of an import that failed after its modal was closed goes when the next import is sent", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const first = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  first.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });

  const second = holdNext("importBundle");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);

  second.release();
  await opens(page, "Synthetic tightening");
});

// The button that opens the modal waits for the import too. A modal that was opened again would
// take the answer to the first import for its own, and the text of a refusal that the page shows
// would go into it.
test("while an import is under way the button that opens its modal is disabled, and its failure stays out of a modal that is opened later", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const held = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });

  expect(buttonOf(page, "Import your data").props.isDisabled).toBe(true);

  held.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  // The answer is there, so the modal opens again. What the first import was refused with is on
  // the page, with its button, and not in the new modal.
  await opensTheBundleTab(page);
  expect(errorsIn(modalOf(page))).toEqual([]);
  expect(errorsOf(page)).toEqual(["The input failed validation."]);
  expect(textsOf(page.doc(), "Button")).toContain("Dismiss");
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
});


type Table = { head: string[]; rows: ForgeDoc[][] };

// The tables of the screen, each with the texts of its head and the cells of its rows.
function tablesOf(page: Page): Table[] {
  return elementsOf(page.doc(), "DynamicTable").map((table) => {
    const rows = elementsOf(table, "Row").map((row) => elementsOf(row, "Cell"));
    const cellsInRows = rows.flat();
    return { head: elementsOf(table, "Cell").filter((cell) => !cellsInRows.includes(cell)).map((cell) => everyText(cell)), rows };
  });
}

function tableWithHead(page: Page, firstHeadCell: string): Table {
  const table = tablesOf(page).find((candidate) => candidate.head.at(0) === firstHeadCell);
  if (table === undefined) {
    throw new Error(`there is no table whose head begins with "${firstHeadCell}"`);
  }
  return table;
}

function textRowsOf(table: Table): string[][] {
  return table.rows.map((cells) => cells.map((cell) => everyText(cell)));
}

function pressIn(element: ForgeDoc, text: string): void {
  const button = elementsOf(element, "Button").find((candidate) => ownText(candidate) === text);
  if (button === undefined) {
    throw new Error(`there is no button "${text}" in the ${element.type}`);
  }
  expect(button.props.isDisabled).not.toBe(true);
  propFunctionOf(button, "onClick")();
}

// "<elementId> in <artifactName>". A claim that has a name is named with it, "<name> in
// <artifactName>".
const CASE_T_HEADING = "Dosage instructions in case-t";
const ORDER_D_HEADING = "Who requested the medication in order-d";
const MISSING_12 = hashJson(CASE_T.artifactMissing).slice(0, 12);
const FIXED_12 = hashJson(CASE_T.artifactFixed).slice(0, 12);
const LOADED_AT = "2026-12-12T03:00:00.000Z";

// Presses Inspect in the row of the artifact, on the assessment that is shown.
function pressInspect(page: Page, artifactName: string): void {
  const row = elementsOf(page.doc(), "Row").find((candidate) => everyText(elementsOf(candidate, "Cell")[0] ?? candidate) === artifactName);
  if (row === undefined) {
    throw new Error(`there is no row of ${artifactName}`);
  }
  pressIn(row, "Inspect");
}

// Loads the sample and presses Inspect in the row of the artifact.
async function inspects(page: Page, artifactName: string): Promise<void> {
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  pressInspect(page, artifactName);
}

async function showsVerdict(page: Page, label: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Lozenge")).toEqual([label]);
    },
    { timeout: 10_000 },
  );
}

// For case-t as the sample has it: REVALIDATE on the simulated run of a partner, against the
// synthetic pair.
test("the finding of case-t shows its claim, both rules, its evidence, the scope and its history", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await shows(page, CASE_T_HEADING);

  // The finding case-t needs action, so its section "Work item" is there for a user who can create issues.
  expect(textsOf(page.doc(), "Heading")).toEqual([CASE_T_HEADING, "Claim", "Rule", "Evidence", "Scope and limitations", "Work item", "History"]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
  expect(elementsOf(page.doc(), "Lozenge").map((lozenge) => lozenge.props.appearance)).toEqual(["moved"]);
  const texts = textsOf(page.doc());
  expect(texts).toContain(
    "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened. " +
      "Based on simulated evidence included with the demo data.",
  );
  expect(texts).toContain(`MedicationRequest.dosageInstruction on artifact revision ${MISSING_12}`);
  // What the cardinality means.
  expect(texts).toContain("Specification 1.0.0: 0..* (optional, any number)");
  expect(texts).toContain("Specification 2.0.0: 1..* (required, one or more)");
  expect(texts).toContain("Single resource revision; selected constraint only.");
  expect(textsOf(page.doc(), "ListItem")).toEqual([
    "Checks cardinality and selected invariants only.",
    "Does not establish full US Core or FHIR conformance.",
    "Evidence applies to this artifact revision only.",
  ]);
  // The verdict is the stored one, so nothing says that it was recalculated.
  expect(elementsOf(page.doc(), "SectionMessage")).toEqual([]);

  const evidence = tableWithHead(page, "Source");
  expect(evidence.head).toEqual(["Source", "Observation", "Artifact revision", "Rule version", "Evaluator", "Recorded"]);
  expect(textRowsOf(evidence)).toEqual([["Simulated external evidence", "Proven range 0..*", MISSING_12, "source", "partner-test-harness 2.3", shownTime(LOADED_AT)]]);

  const history = tableWithHead(page, "When");
  expect(history.head).toEqual(["When", "Who", "Change", "Basis", "Artifact revision"]);
  expect(textRowsOf(history)).toEqual([[shownTime(LOADED_AT), "", "Revalidation required", "Simulated", MISSING_12]]);
  expect(elementsOf(page.doc(), "User").map((user) => user.props.accountId)).toEqual(["synthetic-account-1"]);

  expect(textsOf(page.doc(), "Button")).toEqual(expect.arrayContaining(["Run check", "Update artifact and revalidate"]));
  expect(page.invoked).toEqual(["listAssessments", "loadSample", "listAssessments", "getAssessment", "getFinding"]);
});

const REVALIDATE_LABEL = "Artifact revision (JSON)";

test("Run check on case-t is a confirmed conflict, and the fixed artifact passes with three rows of history", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");

  page.setNow("2026-12-12T03:01:00.000Z");
  press(page, "Run check");
  await showsVerdict(page, "Confirmed conflict");
  expect(textsOf(page.doc())).toContain("ContextGuard ran the selected check against the target specification on this artifact revision, and it failed.");
  expect(textRowsOf(tableWithHead(page, "Source"))).toEqual([
    ["Simulated external evidence", "Proven range 0..*", MISSING_12, "source", "partner-test-harness 2.3", shownTime(LOADED_AT)],
    // The check records the intent of the artifact with the count; both fixtures of case-t have "order".
    ["Server check", "Observed count 0, intent order", MISSING_12, "target", "contextguard-targeted-check 1.0.0", shownTime("2026-12-12T03:01:00.000Z")],
  ]);
  expect(textRowsOf(tableWithHead(page, "When"))).toEqual([
    [shownTime("2026-12-12T03:01:00.000Z"), "", "Revalidation required → Confirmed conflict", "Server check", MISSING_12],
    [shownTime(LOADED_AT), "", "Revalidation required", "Simulated", MISSING_12],
  ]);

  press(page, "Update artifact and revalidate");
  await shows(page, REVALIDATE_LABEL);
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Update artifact and revalidate"]);
  expect(textsOf(modalOf(page))).toContain(IMPORT_WARNING);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", "Revalidate"]]);
  // The field starts with the artifact as it is stored.
  expect(textAreaOf(page).props.defaultValue).toBe(JSON.stringify(CASE_T.artifactMissing, null, 2));

  page.setNow("2026-12-12T03:02:00.000Z");
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  press(page, "Revalidate");
  await showsVerdict(page, "Selected check passed");

  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
  expect(textRowsOf(tableWithHead(page, "When"))).toEqual([
    [shownTime("2026-12-12T03:02:00.000Z"), "", "Confirmed conflict → Selected check passed", "Server check", FIXED_12],
    [shownTime("2026-12-12T03:01:00.000Z"), "", "Revalidation required → Confirmed conflict", "Server check", MISSING_12],
    [shownTime(LOADED_AT), "", "Revalidation required", "Simulated", MISSING_12],
  ]);
  expect(textRowsOf(tableWithHead(page, "Source")).at(2)).toEqual([
    "Server check",
    "Observed count 1, intent order",
    FIXED_12,
    "target",
    "contextguard-targeted-check 1.0.0",
    shownTime("2026-12-12T03:02:00.000Z"),
  ]);
  expect(page.invoked.slice(4)).toEqual(["getFinding", "runCheck", "getFinding", "runCheck", "getFinding"]);
});

// The limit is on the envelope { findingId, revisionJson, expectedArtifactHash }, 110,000 bytes, and
// a revision above it is not sent. The id of a finding has 34 characters and the hash of an artifact
// 64, so the envelope adds 158 bytes.
test("Revalidate refuses a revision above the limit without a call, and shows what the resolver refuses", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  press(page, "Update artifact and revalidate");
  await shows(page, REVALIDATE_LABEL);

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "x".repeat(109_843) } });
  press(page, "Revalidate");
  await shows(page, "Too large. The limit is 100 KB.");
  expect(page.invoked).not.toContain("runCheck");

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "x".repeat(109_842) } });
  press(page, "Revalidate");
  await shows(page, "The input failed validation.");
  expect(textsOf(page.doc())).not.toContain("Too large. The limit is 100 KB.");
  expect(page.invoked.filter((handler) => handler === "runCheck")).toHaveLength(1);
  // Nothing changed: the modal is open, and the verdict is the one from before.
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Update artifact and revalidate"]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
});

// "Run check" and "Update artifact and revalidate" are for a user who can edit
// (ADMINISTER_PROJECTS).
test("a user who cannot administer the project sees the finding without the two buttons", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  // The fake Jira reads the list at every call.
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS");

  const row = elementsOf(page.doc(), "Row").find((candidate) => everyText(candidate).startsWith("case-t"));
  if (row === undefined) {
    throw new Error("there is no row of case-t");
  }
  pressIn(row, "Inspect");
  await shows(page, CASE_T_HEADING);

  expect(textsOf(page.doc(), "Button")).not.toContain("Run check");
  expect(textsOf(page.doc(), "Button")).not.toContain("Update artifact and revalidate");
  expect(tableWithHead(page, "Source").rows).toHaveLength(1);
});

// A check never claims a success for a project that was reset meanwhile. The finding of this view
// is gone with the reset of another tab, and the page says what the resolver answers. The finding
// is read again after a check that was refused. Here that reading is refused as well, and then its
// text is the screen, as for every reading that fails.
test("what the resolver refuses of Run check is shown on the page, and then what it refuses of the reading after it", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  expect(await host.command("invoke", { functionKey: "resetDemo", payload: { confirm: true } })).toEqual({ ok: true, data: { reset: true } });
  const reading = holdNextAnswer("getFinding");

  press(page, "Run check");

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["This item could not be found."]);
  });
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });
  reading.release();
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Lozenge")).toEqual([]);
  });
  expect(errorsOf(page)).toEqual(["This item could not be found."]);
});

// For the second modal that sends a document: Esc closes it while the check is under way, and what
// the resolver then refuses is shown by the page, as for an import.
test("a revalidation that fails after its modal was closed shows what the resolver refuses on the page", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  press(page, "Update artifact and revalidate");
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: '{ "synthetic-marker": ' } });
  const held = holdNext("runCheck");
  press(page, "Revalidate");
  // The check is under way: its button waits.
  await vi.waitFor(() => {
    expect(buttonOf(page, "Revalidate").props.isDisabled).toBe(true);
  });

  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(errorsOf(page)).toEqual([]);
  // The user has left the finding when the answer comes.
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });

  held.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-marker");
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

const REVALIDATE_OPENER = "Update artifact and revalidate";

// The bridge sends more than the two, as for InvokeSchema; the payload is the app's alone.
const RevalidationSchema = z.looseObject({
  functionKey: z.literal("runCheck"),
  payload: z.strictObject({ findingId: z.string(), revisionJson: z.string(), expectedArtifactHash: z.string() }),
});

// The modal starts from the artifact that the screen has. Until the finding is read again after a
// revalidation that is the artifact of before, and a second revalidation without a change would
// send it and take the claim back to the old revision. So the button that opens the modal waits for
// the check and for the reading after it, and what is sent without a change is what the field
// shows. A revalidation names the artifact of the view that opened its modal.
test("the button that opens the revalidation modal is disabled until the finding is read again, and a revalidation without a change sends the artifact that is stored", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  // The hold that is set last takes its call first: the check, then the reading after it.
  const reading = holdNext("getFinding");
  const checking = holdNext("runCheck");
  const sentFirst = sentFromNowOn();
  page.setNow("2026-12-12T03:01:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Revalidate").props.isDisabled).toBe(true);
  });
  expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).toBe(true);

  checking.release();
  // The check passed, so its modal is closed, and the screen still has the finding of before.
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
  expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).toBe(true);

  reading.release();
  await showsVerdict(page, "Selected check passed");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  const shown = textAreaOf(page).props.defaultValue;
  expect(shown).toBe(JSON.stringify(CASE_T.artifactFixed, null, 2));

  const sent = sentFromNowOn();
  page.setNow("2026-12-12T03:02:00.000Z");
  press(page, "Revalidate");
  // The check and the reading after it are answered when the button can be pressed again.
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });

  expect(RevalidationSchema.parse(sentFirst.at(0)).payload.expectedArtifactHash).toBe(hashJson(CASE_T.artifactMissing));
  expect(RevalidationSchema.parse(sent.at(0)).payload.revisionJson).toBe(shown);
  expect(RevalidationSchema.parse(sent.at(0)).payload.expectedArtifactHash).toBe(hashJson(CASE_T.artifactFixed));
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// MedicationRequest.intent is in the synthetic profile and not in the registry, so its rule is not
// evaluated. The bundle brings no evidence for it.
function unsupportedClaimBundle(): string {
  return JSON.stringify({
    name: "Synthetic unsupported claim",
    specPairs: [SYNTHETIC_SPEC_PAIR],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [],
    mappings: [mapping("x", SYNTHETIC, "MedicationRequest.intent")],
  });
}

async function inspectsTheUnsupportedClaim(page: Page): Promise<void> {
  await shows(page, "Import your data");
  await importFromThePage(page, unsupportedClaimBundle());
  await opens(page, "Synthetic unsupported claim");
  pressInspect(page, "x");
  await shows(page, "MedicationRequest.intent in x");
}

// What the CI gate records has no user, and the history says who made it.
test("an entry of the history that the CI pipeline made says CI pipeline in place of a user", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  const repo = await openKvsRepository(page.kv, "10000", seqGen());
  const caseT = (await repo.listAssessments()).at(0)?.mappings.find((candidate) => candidate.artifactName === "case-t");
  if (caseT === undefined) {
    throw new Error("the sample has no finding of case-t");
  }
  await runCheck({ repo, now: () => "2026-12-12T04:00:00.000Z" }, caseT.findingId, { accountId: CI_ACTOR_ID });
  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);

  const history = tableWithHead(page, "When");
  expect(textRowsOf(history).map((row) => row[1])).toEqual(["CI pipeline", ""]);
  expect(elementsOf(page.doc(), "User").map((user) => user.props.accountId)).toEqual(["synthetic-account-1"]);
});

// A finding without evidence says so, in place of a table with its head and no row.
test("a finding without evidence says that none is recorded, in place of the table", async () => {
  const page = openApp(ADMIN);
  await inspectsTheUnsupportedClaim(page);

  const texts = textsOf(page.doc());
  expect(texts.slice(texts.indexOf("Evidence"), texts.indexOf("Scope and limitations") + 1)).toEqual(["Evidence", "No evidence recorded.", "Scope and limitations"]);
  // The table that is left is the one of the history.
  expect(tablesOf(page).map((table) => table.head.at(0))).toEqual(["When"]);
});

// "Run check" is there when the target rule is one that the engine evaluates. A new revision can be
// given all the same.
test("a finding on a rule that is not evaluated has no Run check", async () => {
  const page = openApp(ADMIN);
  await inspectsTheUnsupportedClaim(page);

  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Insufficient context"]);
  expect(textsOf(page.doc())).toContain("Specification 2.0.0: Not evaluated: NOT_IN_REGISTRY");
  expect(textsOf(page.doc(), "Button")).toContain(REVALIDATE_OPENER);
  expect(textsOf(page.doc(), "Button")).not.toContain("Run check");
});

function informationOf(page: Page): string[] {
  return elementsOf(page.doc(), "SectionMessage")
    .filter((candidate) => candidate.props.appearance === "information")
    .map((message) => textsOf(message, "Text").join(" | "));
}

// As the screen has it: the write of the finding is the last one of a check. When it fails, the
// assessment has the new revision and the finding has the verdict of before, so the verdict that is
// shown is computed, and the screen says so.
test("a finding whose stored verdict is behind says that the verdict was recalculated", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  expect(informationOf(page)).toEqual([]);
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  page.setNow("2026-12-12T03:01:00.000Z");
  page.failNextSet((key) => key.includes(":finding:f_"));
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual(["ContextGuard could not complete this request. Try again."]);
  });
  // Cancel waits for the reading that follows the check that failed.
  await vi.waitFor(() => {
    expect(elementsOf(modalOf(page), "Button").filter((button) => button.props.isDisabled === true)).toEqual([]);
  });
  pressIn(modalOf(page), "Cancel");

  // The finding is read again when it is opened again.
  press(page, "Assessments");
  await opens(page, "Meridian sample migration");
  pressInspect(page, "case-t");

  await showsVerdict(page, "Selected check passed");
  expect(informationOf(page)).toEqual(["This verdict was recalculated from stored evidence. History updates on the next check."]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
  // The history is the stored one, which has the import and nothing else.
  expect(textRowsOf(tableWithHead(page, "When"))).toEqual([[shownTime(LOADED_AT), "", "Revalidation required", "Simulated", MISSING_12]]);
});

// There is no button that goes back. "Assessments" opens the assessment of the finding that is
// shown, which need not be the newest one.
test("Assessments goes back from a finding to the assessment of that finding", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  page.setNow("2026-12-12T03:01:00.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));
  await opens(page, "Synthetic tightening");
  choose(page, "assessment-shown", `Meridian sample migration · ${shownTime(LOADED_AT)}`);
  await showsSummary(page, SAMPLE_SUMMARY);

  const row = elementsOf(page.doc(), "Row").find((candidate) => everyText(candidate).startsWith("case-t"));
  if (row === undefined) {
    throw new Error("there is no row of case-t");
  }
  pressIn(row, "Inspect");
  await shows(page, CASE_T_HEADING);

  press(page, "Assessments");

  await showsSummary(page, SAMPLE_SUMMARY);
  expect(textsOf(page.doc(), "Heading")[0]).toBe("Meridian sample migration");
});

// The work item of a finding, and the number of the assessment.

const CREATE = "Create work item";
const CHECK_AGAIN = "Check again";
const CREATE_ANYWAY = "Create anyway";
const STATUS_UNKNOWN = "Work item status unknown";
const LABEL = "cg-000000000000";
const CREATE_ANYWAY_QUESTION = `Create a new work item? Do this only if Jira has no work item with label ${LABEL}.`;
// The answer of the resolver has the time as it is stored, and the screen has it as the local
// time: 03:02 UTC is 10:02 in the zone of the tests, which vitest.config.mts sets.
const COULD_NOT_CONFIRM = "We could not confirm whether a work item was created. Check again after 2026-12-12T03:02:00.000Z.";
const LOCAL_0302 = new Date("2026-12-12T03:02:00.000Z").toLocaleTimeString(undefined, { timeZone: "Asia/Jakarta" });
const CREATED_NOT_SAVED = `A work item with label ${LABEL} was created, but ContextGuard could not save the link yet. Choose Check again after 2026-12-12T03:02:00.000Z.`;
const GATEWAY_TIMEOUT = new JiraError(504, "synthetic gateway timeout");

function screenElementsOf(page: Page): ForgeDoc[] {
  return elementsOf(page.doc());
}

function screenButtonsOf(page: Page): string[] {
  return screenElementsOf(page).flatMap((element) => (element.type === "Button" ? (ownText(element) ?? []) : []));
}

function screenButtonOf(page: Page, text: string): ForgeDoc {
  const button = screenElementsOf(page).find((candidate) => candidate.type === "Button" && ownText(candidate) === text);
  if (button === undefined) {
    throw new Error(`the screen has no button "${text}"`);
  }
  return button;
}

function pressOnScreen(page: Page, text: string): void {
  const button = screenButtonOf(page, text);
  expect(button.props.isDisabled).not.toBe(true);
  propFunctionOf(button, "onClick")();
}

async function isEnabledOnScreen(page: Page, text: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(screenButtonOf(page, text).props.isDisabled).not.toBe(true);
    },
    { timeout: 5_000 },
  );
}

// Every text of the section "Work item", which stands before the history.
function workItemTextsOf(page: Page): string[] {
  const texts = textsOf(page.doc());
  expect(texts).toContain("Work item");
  return texts.slice(texts.indexOf("Work item") + 1, texts.indexOf("History"));
}

// The status of the release gate has tests of its own, so the warnings here are the other ones.
function warningsOf(page: Page): { title: unknown; texts: string[] }[] {
  return elementsOf(page.doc(), "SectionMessage")
    .filter((candidate) => candidate.props.appearance === "warning" && candidate.props.title !== "Release gate: blocked")
    .map((message) => ({ title: message.props.title, texts: textsOf(message, "Text") }));
}

async function showsLozenges(page: Page, labels: string[]): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Lozenge")).toEqual(labels);
    },
    { timeout: 10_000 },
  );
}

function handlersOf(sent: unknown[]): string[] {
  return sent.map((call) => InvokeSchema.parse(call).functionKey);
}

// What the screen sent to createRemediation, each payload as it is.
function workItemPayloadsOf(sent: unknown[]): unknown[] {
  return sent.flatMap((call) => {
    const { functionKey, payload } = InvokeSchema.parse(call);
    return functionKey === "createRemediation" ? [payload] : [];
  });
}

const A_FINDING_ID: unknown = expect.stringMatching(/^f_/);

// Both clocks: the one of the resolver, and the one of the screen, which the browser has.
function setBothClocks(page: Page, instant: string): void {
  page.setNow(instant);
  vi.setSystemTime(new Date(instant));
}

// The check of case-t fails at 03:01.
async function confirmsTheConflictOfCaseT(page: Page): Promise<void> {
  setBothClocks(page, LOADED_AT);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  setBothClocks(page, "2026-12-12T03:01:00.000Z");
  press(page, "Run check");
  await showsVerdict(page, "Confirmed conflict");
}

async function revalidatesWithTheFixedArtifact(page: Page): Promise<void> {
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  press(page, "Revalidate");
}

// The button is there for a finding that needs action, for a user who can create issues, while
// there is no work item. Its call has the finding and nothing else. The work item is then a link to
// /browse/<key> with the status that Jira gives.
test("Create work item on a confirmed conflict creates one issue, and the finding shows its link and its Jira status", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  expect(workItemTextsOf(page)).toEqual(["No work item."]);
  expect(elementsOf(page.doc(), "Link")).toEqual([]);

  const sent = sentFromNowOn();
  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  expect(workItemPayloadsOf(sent)).toStrictEqual([{ findingId: A_FINDING_ID }]);
  // The finding is read again after the write.
  expect(handlersOf(sent)).toEqual(["createRemediation", "getFinding"]);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(elementsOf(page.doc(), "Link").map((link) => [link.props.href, ownText(link), link.props.openNewTab])).toEqual([["/browse/MHI-1", "MHI-1", true]]);
  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: To Do"]);
  expect(warningsOf(page)).toEqual([]);
  expect(errorsOf(page)).toEqual([]);
});

test("a finding that needs no action, and a user who cannot create issues, have no Create work item", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await inspects(page, "plan-a");
  await showsVerdict(page, "Evidence retained");
  expect(workItemTextsOf(page)).toEqual(["No work item."]);
  expect(screenButtonsOf(page)).not.toContain(CREATE);

  press(page, "Assessments");
  await showsSummary(page, SAMPLE_SUMMARY);
  // The fake Jira reads the list at every call.
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS", "ADMINISTER_PROJECTS");
  pressInspect(page, "case-t");
  await showsVerdict(page, "Revalidation required");

  expect(workItemTextsOf(page)).toEqual(["No work item."]);
  expect(screenButtonsOf(page)).not.toContain(CREATE);
  expect(screenButtonsOf(page)).toContain("Run check");
});

// The button waits for its call and for the reading of the finding after it.
test("Create work item is disabled while its call is under way and until the finding is read again", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  // The hold that is set last takes its call first: the create, then the reading after it.
  const reading = holdNext("getFinding");
  const creating = holdNext("createRemediation");

  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(screenButtonOf(page, CREATE).props.isDisabled).toBe(true);
  });
  expect(page.jira.created).toEqual([]);

  creating.release();
  await vi.waitFor(() => {
    expect(reading.hasItsCall()).toBe(true);
  });
  // The issue is there, and the screen still has the finding of before.
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(screenButtonOf(page, CREATE).props.isDisabled).toBe(true);

  reading.release();
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);
  expect(screenButtonsOf(page)).not.toContain(CREATE);
});

// Two quick clicks reach the button before the screen has drawn it as disabled.
test("two clicks on Create work item before the screen is drawn again send one call", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const click = propFunctionOf(screenButtonOf(page, CREATE), "onClick");

  click();
  click();

  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);
  expect(page.invoked.filter((handler) => handler === "createRemediation")).toHaveLength(1);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(errorsOf(page)).toEqual([]);
});

const DONE_NOT_VERIFIED_1 = { title: "Done in Jira, not verified: 1", texts: ["These work items are Done, but no passing check proves the fix yet."] };

// The finding is resolved, and no status in Jira is changed.
function resolvedBy(checkedAt: string): string {
  return `Finding resolved by a check run on ${shownTime(checkedAt)}. ContextGuard doesn’t change the work item’s status in Jira.`;
}

const DONE_STILL_OPEN = {
  title: "Work item is Done, finding still open",
  texts: ["No passing check has been recorded for the current artifact revision. Moving the work item to Done does not resolve this finding."],
};

// Done in Jira resolves nothing, and the check that passes on the fixed artifact does. The text
// says that the finding is resolved, and that the status of the work item in Jira is not changed.
test("a work item that is Done in Jira leaves the finding open, and a passing check on the fixed artifact resolves it", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  setBothClocks(page, "2026-12-12T03:02:00.000Z");
  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  page.jira.setStatus("10000", "done");
  press(page, "Assessments");
  await vi.waitFor(() => {
    expect(warningsOf(page)).toEqual([DONE_NOT_VERIFIED_1]);
  });
  expect(textsOf(page.doc()).filter((text) => text.startsWith("Done in Jira"))).toEqual([]);
  expect(rowsOf(page).find((cells) => cells.at(0) === "case-t")?.at(5)).toBe("MHI-1");
  pressInspect(page, "case-t");

  await showsLozenges(page, ["Confirmed conflict", "Jira: Done"]);
  expect(warningsOf(page)).toEqual([DONE_STILL_OPEN]);
  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: Done", ...DONE_STILL_OPEN.texts]);

  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  await revalidatesWithTheFixedArtifact(page);
  await showsLozenges(page, ["Selected check passed", "Jira: Done"]);

  expect(warningsOf(page)).toEqual([]);
  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: Done", "Created for an earlier artifact revision.", resolvedBy("2026-12-12T03:03:00.000Z")]);
  expect(page.jira.created.map((issue) => issue.status)).toEqual([{ statusName: "Done", category: "done" }]);
  expect(textRowsOf(tableWithHead(page, "When"))).toHaveLength(3);
  press(page, "Assessments");
  await shows(page, "Done in Jira, not verified: 0");
});

// A check closes a work item when it ran after the work item was created. Here the check has the
// time of the creation itself, so it is none that ran since.
test("a finding that is valid again says that no check has run since its work item was created", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  await revalidatesWithTheFixedArtifact(page);
  await showsLozenges(page, ["Selected check passed", "Jira: To Do"]);

  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: To Do", "Created for an earlier artifact revision.", "No check has run since this work item was created."]);
});

// The check that passes resolves the finding on the artifact as it is, without a new revision.
// ContextGuard changes no status in Jira: the work item is To Do before the check and after it.
test("a passing check resolves the finding of order-e without a new revision, and its work item stays To Do in Jira", async () => {
  const page = openApp(ADMIN);
  setBothClocks(page, LOADED_AT);
  await inspects(page, "order-e");
  await showsVerdict(page, "Revalidation required");
  setBothClocks(page, "2026-12-12T03:02:00.000Z");
  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Revalidation required", "Jira: To Do"]);

  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Run check");
  await showsLozenges(page, ["Selected check passed", "Jira: To Do"]);

  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: To Do", resolvedBy("2026-12-12T03:03:00.000Z")]);
  expect(page.jira.created.map((issue) => issue.status)).toEqual([{ statusName: "To Do", category: "new" }]);
});

// When Jira does not answer, the assessment says "Jira status unavailable" in the place of the
// number, and the finding "Work item unavailable". The key of the issue is in neither.
test("when Jira gives no status the assessment and the finding say so, without the key of the issue", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  page.jira.failNext("listRemediationIssues", new JiraError(503, "synthetic outage"));
  press(page, "Assessments");
  await shows(page, "Jira status unavailable");
  expect(textsOf(page.doc()).filter((text) => text.startsWith("Done in Jira"))).toEqual([]);
  expect(rowsOf(page).find((cells) => cells.at(0) === "case-t")?.at(5)).toBe("Unavailable");

  page.jira.failNext("getIssueStatus", new JiraError(503, "synthetic outage"));
  pressInspect(page, "case-t");
  await showsVerdict(page, "Confirmed conflict");

  expect(workItemTextsOf(page)).toEqual(["Work item unavailable"]);
  expect(elementsOf(page.doc(), "Link")).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("MHI-1");
});

// The create stored its issue and was answered with 504, so the outcome is open. The screen shows
// what the resolver answered, the label, and the time from which the search can be tried, as the
// local time. Its buttons become active when that time has come, without a call, and "Check again"
// asks for a recovery only.
test("an uncertain create shows its recovery with the local time, the buttons become active by themselves, and Check again links the issue", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNextCreateAfterItStored(GATEWAY_TIMEOUT);

  pressOnScreen(page, CREATE);

  await vi.waitFor(() => {
    expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [COULD_NOT_CONFIRM, LABEL, `You can check again after ${LOCAL_0302}`] }]);
  });
  expect(LOCAL_0302).toContain("10");
  expect(errorsOf(page)).toEqual([]);
  expect(screenButtonsOf(page)).not.toContain(CREATE);
  expect(screenButtonOf(page, CHECK_AGAIN).props.isDisabled).toBe(true);
  expect(screenButtonOf(page, CREATE_ANYWAY).props.isDisabled).toBe(true);
  await vi.waitFor(() => {
    expect(page.invoked.at(-1)).toBe("getFinding");
  });
  const callsBefore = page.invoked.length;

  setBothClocks(page, "2026-12-12T03:02:00.000Z");
  await isEnabledOnScreen(page, CHECK_AGAIN);
  await isEnabledOnScreen(page, CREATE_ANYWAY);
  expect(page.invoked).toHaveLength(callsBefore);
  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [COULD_NOT_CONFIRM, LABEL] }]);

  const sent = sentFromNowOn();
  pressOnScreen(page, CHECK_AGAIN);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  expect(workItemPayloadsOf(sent)).toStrictEqual([{ findingId: A_FINDING_ID, recoverOnly: true }]);
  expect(page.jira.calls.filter((call) => call.startsWith("createIssue "))).toHaveLength(1);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(warningsOf(page)).toEqual([]);
  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: To Do"]);
});

const NOT_FOUND_BY_LABEL = `No work item with label ${LABEL} was found. If you are sure none was created, choose Create anyway.`;

// "Check again" never creates, and "Create anyway" sends confirmCreateAnyway without recoverOnly,
// from the button in its confirmation and from nowhere else. As extended: both buttons of the
// recovery wait for a call and for the reading after it.
test("Check again that finds no issue says so, and Create anyway creates one only from its confirmation", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNext("createIssue", GATEWAY_TIMEOUT);
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });
  expect(page.jira.created).toEqual([]);
  setBothClocks(page, "2026-12-12T03:02:01.000Z");
  await isEnabledOnScreen(page, CHECK_AGAIN);

  // What is sent is noted when its hold lets it go.
  const sent = sentFromNowOn();
  const reading = holdNext("getFinding");
  const checking = holdNext("createRemediation");
  pressOnScreen(page, CHECK_AGAIN);
  await vi.waitFor(() => {
    expect(screenButtonOf(page, CHECK_AGAIN).props.isDisabled).toBe(true);
  });
  expect(screenButtonOf(page, CREATE_ANYWAY).props.isDisabled).toBe(true);
  checking.release();
  await vi.waitFor(() => {
    expect(reading.hasItsCall()).toBe(true);
  });
  expect(screenButtonOf(page, CHECK_AGAIN).props.isDisabled).toBe(true);
  expect(screenButtonOf(page, CREATE_ANYWAY).props.isDisabled).toBe(true);
  reading.release();

  await isEnabledOnScreen(page, CREATE_ANYWAY);
  await isEnabledOnScreen(page, CHECK_AGAIN);
  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [NOT_FOUND_BY_LABEL, LABEL] }]);
  expect(errorsOf(page)).toEqual([]);
  expect(workItemPayloadsOf(sent)).toStrictEqual([{ findingId: A_FINDING_ID, recoverOnly: true }]);
  expect(page.jira.created).toEqual([]);

  pressOnScreen(page, CREATE_ANYWAY);
  await shows(page, CREATE_ANYWAY_QUESTION);
  expect(textsOf(page.doc(), "ModalTitle")).toEqual([CREATE_ANYWAY]);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", CREATE_ANYWAY]]);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(workItemPayloadsOf(sent)).toHaveLength(1);

  pressOnScreen(page, CREATE_ANYWAY);
  await shows(page, CREATE_ANYWAY_QUESTION);
  expect(workItemPayloadsOf(sent)).toHaveLength(1);
  pressIn(modalOf(page), CREATE_ANYWAY);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);

  expect(workItemPayloadsOf(sent).at(1)).toStrictEqual({ findingId: A_FINDING_ID, confirmCreateAnyway: true });
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(page.jira.created.map((issue) => [issue.key, issue.labels.includes(LABEL)])).toEqual([["MHI-1", true]]);
  expect(warningsOf(page)).toEqual([]);
});

// More than one issue with the label is an error with the text of the resolver. The outcome stays
// open, so its recovery is still there.
test("Check again that finds two issues shows what the resolver answers as an error", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNextCreateAfterItStored(GATEWAY_TIMEOUT);
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });
  // A second issue with the label and the binding of the first.
  const first = page.jira.created.at(0);
  if (first === undefined) {
    throw new Error("the create stored no issue");
  }
  page.jira.created.push({ ...first, id: "10001", key: "MHI-2" });
  setBothClocks(page, "2026-12-12T03:02:01.000Z");
  await isEnabledOnScreen(page, CHECK_AGAIN);

  pressOnScreen(page, CHECK_AGAIN);

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([`More than one work item has label ${LABEL}. Delete the duplicates in Jira, then choose Check again.`]);
  });
  // The recovery stays where it was, and so does what "Check again" answers.
  expect(errorsIn(panelOf(page))).toEqual([]);
  await isEnabledOnScreen(page, CHECK_AGAIN);
  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [LABEL] }]);
  expect(elementsOf(page.doc(), "Link")).toEqual([]);
  expect(page.jira.calls.filter((call) => call.startsWith("createIssue "))).toHaveLength(1);
});

// The issue was created and the write that says so failed, so the work item is stored as one that
// is being created, and the resolver answers with the text for it. Its recovery has the text
// "Creating…" until a minute after the create began, and from then on "Check again" finds the issue
// by its label.
test("a create whose issue could not be saved is shown as being created, and Check again links the issue when the time has come", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  // A finding is written as its revision and its head: twice for the create that begins, and the
  // third write is the revision that has the issue.
  let writesOfTheFinding = 0;
  page.failNextSet((key) => {
    writesOfTheFinding += key.includes(":finding:f_") ? 1 : 0;
    return key.includes(":finding:f_") && writesOfTheFinding === 3;
  });

  pressOnScreen(page, CREATE);

  await vi.waitFor(() => {
    expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [CREATED_NOT_SAVED, LABEL, `Creating… You can check again after ${LOCAL_0302}`] }]);
  });
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(screenButtonOf(page, CHECK_AGAIN).props.isDisabled).toBe(true);
  expect(screenButtonOf(page, CREATE_ANYWAY).props.isDisabled).toBe(true);

  setBothClocks(page, "2026-12-12T03:02:01.000Z");
  await isEnabledOnScreen(page, CHECK_AGAIN);
  pressOnScreen(page, CHECK_AGAIN);

  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(workItemTextsOf(page)).toEqual(["MHI-1", "Jira: To Do"]);
});

// A recovery is for whoever can create issues, and "Create anyway" for a finding that needs
// action: the resolver refuses a create for any other.
test("a recovery of a finding that is valid again has Check again alone, and a user who cannot create issues has no button", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNext("createIssue", GATEWAY_TIMEOUT);
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });
  expect(screenButtonsOf(page)).toContain(CREATE_ANYWAY);

  await revalidatesWithTheFixedArtifact(page);
  await showsVerdict(page, "Selected check passed");

  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [COULD_NOT_CONFIRM, LABEL, `You can check again after ${LOCAL_0302}`] }]);
  expect(screenButtonsOf(page)).toContain(CHECK_AGAIN);
  expect(screenButtonsOf(page)).not.toContain(CREATE_ANYWAY);
  // Its two texts are for a work item that is known.
  expect(workItemTextsOf(page).filter((text) => text.includes("check run") || text.includes("No check has run"))).toEqual([]);

  press(page, "Assessments");
  await shows(page, "Done in Jira, not verified: 0");
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS");
  pressInspect(page, "case-t");
  await showsVerdict(page, "Selected check passed");

  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [LABEL] }]);
  expect(screenButtonsOf(page)).not.toContain(CHECK_AGAIN);
  expect(screenButtonsOf(page)).not.toContain(CREATE_ANYWAY);
});

// An answer that the screen of the finding can no longer show is shown by the page until it is
// dismissed. The finding of this call is gone with the reset of another tab.
test("a call for a work item that fails after the finding was left shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const held = holdNext("createRemediation");
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(screenButtonOf(page, CREATE).props.isDisabled).toBe(true);
  });
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  expect(await host.command("invoke", { functionKey: "resetDemo", payload: { confirm: true } })).toEqual({ ok: true, data: { reset: true } });

  held.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["This item could not be found."]);
  });
  expect(page.jira.created).toEqual([]);
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});


// Every reading of the finding has a number, and only the answer to the reading that began last is
// taken. I2 leaves the screen of the app one reading at a time: the button that opens the modal of
// a revalidation waits for every call of the screen, which the test of every trigger below holds,
// so that modal cannot be opened while a call for a work item is under way. The rule stays, and is
// held here where the screen is given another finding while the reading of the first is under way.
// On the app it is held where a finding is opened again while a check is under way, further down.
function TwoFindings({ first, second }: { first: string; second: string }) {
  const [findingId, setFindingId] = useState(first);
  const { writes: operations } = useWrites();
  return createElement(
    Stack,
    null,
    createElement(Button, {
      onClick: () => {
        setFindingId(second);
      },
      children: "Show the other finding",
    }),
    createElement(FindingDetail, { findingId, operations }),
  );
}

const ListedSchema = z.looseObject({ ok: z.literal(true), data: z.array(z.looseObject({ id: z.string() })).min(1) });
const FindingsSchema = z.looseObject({ ok: z.literal(true), data: z.looseObject({ findings: z.array(z.looseObject({ id: z.string(), artifactName: z.string() })) }) });

test("an answer to an earlier reading of the finding that arrives last is dropped", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  const listed = ListedSchema.parse(await host.command("invoke", { functionKey: "listAssessments", payload: {} }));
  const assessment = FindingsSchema.parse(await host.command("invoke", { functionKey: "getAssessment", payload: { assessmentId: listed.data.at(0)?.id } }));
  const findingIdOf = (artifactName: string): string => String(assessment.data.findings.find((finding) => finding.artifactName === artifactName)?.id);
  const firstReading = holdNextAnswer("getFinding");

  // The screen of a finding alone, in the place of the app.
  rootsOfEarlierApps.add(rootOfThisApp);
  ForgeReconciler.render(createElement(TwoFindings, { first: findingIdOf("case-t"), second: findingIdOf("order-d") }));
  await vi.waitFor(() => {
    expect(firstReading.isAnswered()).toBe(true);
  });
  press(page, "Show the other finding");
  await shows(page, ORDER_D_HEADING);

  firstReading.release();
  await callsOfThisTurnAreSent();

  expect(textsOf(page.doc(), "Heading")).toContain(ORDER_D_HEADING);
  expect(textsOf(page.doc(), "Heading")).not.toContain(CASE_T_HEADING);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Confirmed conflict"]);
});

// A second click was made on the button while it was enabled, and the host hands it over when the
// first call is answered and the reading after it is on its way. What is given back: the calls that
// the app sent from the first click on, and that reading, whose answer is held.
async function aSecondClickArrivesWhileTheFindingIsReadAgain(page: Page): Promise<{ sent: unknown[]; reading: { release: () => void } }> {
  const click = propFunctionOf(screenButtonOf(page, CREATE), "onClick");
  const sent = sentFromNowOn();
  const reading = holdNextAnswer("getFinding");
  click();
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });
  // The document of now has the button as disabled; the click is of the document before.
  expect(screenButtonOf(page, CREATE).props.isDisabled).toBe(true);
  click();
  await callsOfThisTurnAreSent();
  return { sent, reading };
}

// A click is refused for as long as the button waits, which is until the finding was read again,
// and not only until its call was answered.
test("a second click on Create work item that arrives while the finding is read again sends no second call", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);

  const { sent, reading } = await aSecondClickArrivesWhileTheFindingIsReadAgain(page);

  expect(handlersOf(sent)).toEqual(["createRemediation", "getFinding"]);
  reading.release();
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);
  expect(handlersOf(sent)).toEqual(["createRemediation", "getFinding"]);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(errorsOf(page)).toEqual([]);
});

// The same when Jira refused the first create for good (400): the work item is gone again, and
// the click that arrives late would ask Jira a second time.
test("a second click on Create work item that arrives while the finding is read again asks Jira for nothing, when the first create was refused", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNext("createIssue", new JiraError(400, "synthetic rejection"));

  const { sent, reading } = await aSecondClickArrivesWhileTheFindingIsReadAgain(page);

  expect(handlersOf(sent)).toEqual(["createRemediation", "getFinding"]);
  expect(page.jira.calls.filter((call) => call.startsWith("createIssue "))).toHaveLength(1);
  reading.release();
  // The first click was refused, so the button is there again, for a click of the user.
  await isEnabledOnScreen(page, CREATE);
  expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  expect(handlersOf(sent)).toEqual(["createRemediation", "getFinding"]);
  expect(page.jira.created).toEqual([]);
});

function confirmationOfCreateAnyway(page: Page): ForgeDoc {
  const confirmation = elementsOf(modalOf(page), "Button").find((button) => ownText(button) === CREATE_ANYWAY);
  if (confirmation === undefined) {
    throw new Error("the modal has no button that confirms");
  }
  return confirmation;
}

// The outcome of a create is open and its time has come. The question of "Create anyway" is asked
// and cancelled. What is given back is the click on its button that confirms, which the host hands
// over later.
async function cancelsTheQuestionOfCreateAnyway(page: Page): Promise<Callback> {
  await hasAnOpenOutcomeWhoseTimeHasCome(page, "none");
  pressOnScreen(page, CREATE_ANYWAY);
  await shows(page, CREATE_ANYWAY_QUESTION);
  const lateConfirmation = propFunctionOf(confirmationOfCreateAnyway(page), "onClick");
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  return lateConfirmation;
}

// I3: a confirmation belongs to the question that drew it. Taken whenever no call is under way, it
// would send confirmCreateAnyway also after the question was closed and the finding had changed.
// The button of an open question is disabled for a view that no longer offers the create, and
// nothing is read while a question is open, so the view of a question is the one that it was asked
// of.
test("a confirmation of Create anyway that arrives after its question was cancelled sends nothing, when the finding no longer needs action", async () => {
  const page = openApp(ADMIN);
  const lateConfirmation = await cancelsTheQuestionOfCreateAnyway(page);
  await revalidatesWithTheFixedArtifact(page);
  await showsVerdict(page, "Selected check passed");
  // The finding is read again: the recovery has "Check again" alone.
  await isEnabledOnScreen(page, CHECK_AGAIN);
  expect(screenButtonsOf(page)).not.toContain(CREATE_ANYWAY);
  const callsBefore = page.invoked.length;

  lateConfirmation();
  await callsOfThisTurnAreSent();

  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(page.jira.created).toEqual([]);
});

// The same when the user can no longer create issues, which the screen learns from the reading
// after a "Check again" that the resolver refuses.
test("a confirmation of Create anyway that arrives after its question was cancelled sends nothing, when the user can no longer create issues", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  const lateConfirmation = await cancelsTheQuestionOfCreateAnyway(page);
  // The fake Jira reads the list at every call.
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS", "ADMINISTER_PROJECTS");
  pressOnScreen(page, CHECK_AGAIN);
  // The finding is read again: this user has no button of the recovery.
  await vi.waitFor(() => {
    expect(screenButtonsOf(page)).not.toContain(CHECK_AGAIN);
  });
  expect(page.invoked.filter((handler) => handler === "createRemediation")).toHaveLength(2);
  const callsBefore = page.invoked.length;

  lateConfirmation();
  await callsOfThisTurnAreSent();

  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Confirmed conflict"]);
  expect(page.jira.created).toEqual([]);
});

// The error with which Forge asks for access leaves the resolver as it is, so invoke rejects with
// it. Its own text is not shown. The outcome of the create is stored as open, so the text of
// COULD_NOT_COMPLETE is in the warning of the recovery.
test("the error of Forge that asks for access is shown as a request that could not be completed, and not with its own text", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const needsAccess = new NeedsAuthenticationError("Authentication Required", "atlassian-token-service-key");
  page.jira.failNext("createIssue", needsAccess);

  pressOnScreen(page, CREATE);

  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });
  expect(warningsOf(page)).toEqual([{ title: STATUS_UNKNOWN, texts: [COULD_NOT_COMPLETE, LABEL, `You can check again after ${LOCAL_0302}`] }]);
  expect(errorsOf(page)).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("NEEDS_AUTHENTICATION_ERR");
  expect(JSON.stringify(page.doc())).not.toContain("Authentication Required");
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("createRemediation"), needsAccess);
});

// One rule for every callback of the screen of a finding. The reading of the finding begins before
// a call is over for its buttons, so no document, not even one that is replaced at once, has a
// button that waits enabled while the call or the reading is under way.

// What the app gives the host from now on, in its order: every document of this app, and the name
// of every call. A document is kept as it was when it was given, because the reconciler changes the
// one that it has sent.
type Given = { document: ForgeDoc } | { call: string };

function givenFromNowOn(): Given[] {
  const given: Given[] = [];
  const answer = host.command;
  host.command = (name, data) => {
    if (name === "invoke") {
      given.push({ call: InvokeSchema.parse(data).functionKey });
    }
    if (name === "reconcile") {
      const { forgeDoc } = z.looseObject({ forgeDoc: z.unknown() }).parse(data);
      if (!rootsOfEarlierApps.has(forgeDoc)) {
        given.push({ document: ForgeDocSchema.parse(forgeDoc) });
      }
    }
    return answer(name, data);
  };
  return given;
}

function givenAfter(given: Given[], call: string): Given[] {
  const sentAt = given.findIndex((entry) => "call" in entry && entry.call === call);
  if (sentAt === -1) {
    throw new Error(`no ${call} was sent`);
  }
  return given.slice(sentAt + 1);
}

// Of the buttons with these texts, the ones that this document has as enabled.
function enabledIn(document: ForgeDoc, buttons: string[]): ForgeDoc[] {
  return elementsOf(document).filter((element) => element.type === "Button" && buttons.includes(ownText(element) ?? "") && element.props.isDisabled !== true);
}

// The documents that were given after this call was sent, each as the texts of the buttons of
// these that it has as enabled. A document that has none of them enabled is left out.
function enabledAfter(given: Given[], call: string, buttons: string[]): string[][] {
  return givenAfter(given, call).flatMap((entry) => {
    const enabled = "document" in entry ? enabledIn(entry.document, buttons).map((button) => String(ownText(button))) : [];
    return enabled.length === 0 ? [] : [enabled];
  });
}

async function opensCaseT(page: Page): Promise<void> {
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
}

async function opensTheRevalidationModalWithTheFixedArtifact(page: Page): Promise<void> {
  await confirmsTheConflictOfCaseT(page);
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
}

// The outcome of a create is open, and the time from which its buttons work has come. When the
// issue of that create is stored, "Check again" finds it.
async function hasAnOpenOutcomeWhoseTimeHasCome(page: Page, issueOfTheCreate: "stored" | "none"): Promise<void> {
  await confirmsTheConflictOfCaseT(page);
  if (issueOfTheCreate === "stored") {
    page.jira.failNextCreateAfterItStored(GATEWAY_TIMEOUT);
  } else {
    page.jira.failNext("createIssue", GATEWAY_TIMEOUT);
  }
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });
  setBothClocks(page, "2026-12-12T03:02:01.000Z");
  await isEnabledOnScreen(page, CHECK_AGAIN);
}

// I2: the screen has one operation at a time, so every button that begins a write, or opens the
// modal of one, waits for every call of the screen and for the reading after it. Before, a button
// waited only for the calls of its own part of the screen.
const BEGINS_A_WRITE = ["Run check", REVALIDATE_OPENER, "Revalidate", CREATE, CHECK_AGAIN, CREATE_ANYWAY];

type Trigger = {
  trigger: string;
  // Brings the finding of case-t to where the trigger can be pressed.
  prepare: (page: Page) => Promise<void>;
  pressIt: (page: Page) => void;
  call: string;
};

const TRIGGERS: Trigger[] = [
  {
    trigger: "Run check",
    prepare: opensCaseT,
    pressIt: (page) => {
      press(page, "Run check");
    },
    call: "runCheck",
  },
  {
    trigger: "a revalidation",
    prepare: opensTheRevalidationModalWithTheFixedArtifact,
    pressIt: (page) => {
      press(page, "Revalidate");
    },
    call: "runCheck",
  },
  {
    trigger: "Create work item",
    prepare: confirmsTheConflictOfCaseT,
    pressIt: (page) => {
      pressOnScreen(page, CREATE);
    },
    call: "createRemediation",
  },
  {
    trigger: "Check again",
    prepare: (page) => hasAnOpenOutcomeWhoseTimeHasCome(page, "stored"),
    pressIt: (page) => {
      pressOnScreen(page, CHECK_AGAIN);
    },
    call: "createRemediation",
  },
  {
    // An answer that is a refusal: the finding is read again after it too.
    trigger: "a Check again that finds no issue",
    prepare: (page) => hasAnOpenOutcomeWhoseTimeHasCome(page, "none"),
    pressIt: (page) => {
      pressOnScreen(page, CHECK_AGAIN);
    },
    call: "createRemediation",
  },
  {
    trigger: "Create anyway",
    prepare: async (page) => {
      await hasAnOpenOutcomeWhoseTimeHasCome(page, "none");
      pressOnScreen(page, CREATE_ANYWAY);
      await shows(page, CREATE_ANYWAY_QUESTION);
    },
    pressIt: (page) => {
      pressIn(modalOf(page), CREATE_ANYWAY);
    },
    call: "createRemediation",
  },
];

// Every document from the moment the call is sent until the reading after it is answered. The
// answer to that reading is held, so all of them are given while the call or the reading is under
// way. "Cancel" is the one of the modal of a revalidation, which waits for its check (Esc closes
// the modal at any time).
test.each(TRIGGERS)("from the call of $trigger to the answer of the reading after it, no document has a button that begins a write enabled", async ({ prepare, pressIt, call }) => {
  const page = openApp(ADMIN);
  await prepare(page);
  const given = givenFromNowOn();
  const reading = holdNextAnswer("getFinding");

  pressIt(page);
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });

  expect(enabledAfter(given, call, [...BEGINS_A_WRITE, "Cancel"])).toEqual([]);
  expect(enabledAfter(given, "getFinding", BEGINS_A_WRITE)).toEqual([]);
  reading.release();
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
});

// A path that the rules of a reading leave open to a revalidation that takes the claim back.
// Between the answer to a revalidation and the reading after it, one document has the modal closed
// and the button that opens it enabled, on the artifact of before. A click on that document that
// the host hands over while the finding is read again must not open the modal on that artifact, as
// a revalidation without a change would then send it. Here every such click that a document offers
// is made.
test("a click that a document offers after a revalidation was sent opens no modal while the finding is read again", async () => {
  const page = openApp(ADMIN);
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  const given = givenFromNowOn();
  const reading = holdNextAnswer("getFinding");
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });

  // A modal that is open covers the button, so only a document without one offers the click.
  const offered = givenAfter(given, "runCheck").flatMap((entry) => ("document" in entry && elementsOf(entry.document, "Modal").length === 0 ? enabledIn(entry.document, [REVALIDATE_OPENER]) : []));
  for (const opener of offered) {
    propFunctionOf(opener, "onClick")();
  }
  expect(textsOf(page.doc(), "ModalTitle")).toEqual([]);

  reading.release();
  await showsVerdict(page, "Selected check passed");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  const sent = sentFromNowOn();
  setBothClocks(page, "2026-12-12T03:04:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  expect(RevalidationSchema.parse(sent.at(0)).payload.revisionJson).toBe(JSON.stringify(CASE_T.artifactFixed, null, 2));
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// The same rule for the answer to a reading: the view is set before the buttons are let go, so the
// button that opens the modal is enabled again on the artifact that was read, and on no other.
test("when the reading after a revalidation is answered, the button that opens the modal is enabled on the new artifact only", async () => {
  const page = openApp(ADMIN);
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  const reading = holdNextAnswer("getFinding");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });
  const given = givenFromNowOn();

  reading.release();
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });

  const claimsWhereEnabled = given.flatMap((entry) =>
    "document" in entry && enabledIn(entry.document, [REVALIDATE_OPENER]).length > 0 ? textsOf(entry.document).filter((text) => text.includes(" on artifact revision ")) : [],
  );
  expect([...new Set(claimsWhereEnabled)]).toEqual([`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`]);
});

// A call counts as one: its buttons wait from when it is sent until the finding was read again. Two
// clicks that both reach the handler before the button is drawn as disabled (as for "Create work
// item") sent two checks, and the answer to the first let the buttons go while the second was under
// way.
test("two clicks on Run check before the screen is drawn again send one check", async () => {
  const page = openApp(ADMIN);
  await opensCaseT(page);
  const click = propFunctionOf(buttonOf(page, "Run check"), "onClick");
  const sent = sentFromNowOn();

  click();
  click();

  await showsVerdict(page, "Confirmed conflict");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  await callsOfThisTurnAreSent();
  expect(handlersOf(sent)).toEqual(["runCheck", "getFinding"]);
  expect(errorsOf(page)).toEqual([]);
  // The import and one check.
  expect(textRowsOf(tableWithHead(page, "When"))).toHaveLength(2);
});

test("two clicks on Revalidate before the modal is drawn again send one check", async () => {
  const page = openApp(ADMIN);
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  const click = propFunctionOf(buttonOf(page, "Revalidate"), "onClick");
  const sent = sentFromNowOn();

  click();
  click();

  await showsVerdict(page, "Selected check passed");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  await callsOfThisTurnAreSent();
  expect(handlersOf(sent)).toEqual(["runCheck", "getFinding"]);
  expect(errorsOf(page)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
});

// Another path to a revalidation that takes the claim back, which no document shows: a click on the
// button that opens the revalidation modal that reaches its handler late, as the second click of
// aSecondClickArrivesWhileTheFindingIsReadAgain does. It was made on a document that had the button
// enabled, before the revalidation. Handed over while the finding is read again, it opens no modal,
// because the document of now has the button as disabled.
test("a click on the button that opens the revalidation modal that arrives while the finding is read again opens no modal", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const lateClick = propFunctionOf(buttonOf(page, REVALIDATE_OPENER), "onClick");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  const reading = holdNextAnswer("getFinding");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });
  expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).toBe(true);

  lateClick();

  expect(textsOf(page.doc(), "ModalTitle")).toEqual([]);
  reading.release();
  await showsVerdict(page, "Selected check passed");
  expect(textsOf(page.doc(), "ModalTitle")).toEqual([]);
});

// The same click handed over after the finding was read again. A click belongs to the document that
// drew its button, and that document was replaced when the modal was opened; so it opens no modal.
// Before, it opened one on the artifact of now. The button of the document of now does that: what
// its modal would send without a change is what its field shows.
test("a click on the button that opens the revalidation modal that arrives after the finding was read again opens no modal, and the button of now starts from the artifact of now", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const lateClick = propFunctionOf(buttonOf(page, REVALIDATE_OPENER), "onClick");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await showsVerdict(page, "Selected check passed");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });

  lateClick();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  expect(textAreaOf(page).props.defaultValue).toBe(JSON.stringify(CASE_T.artifactFixed, null, 2));
  const sent = sentFromNowOn();
  setBothClocks(page, "2026-12-12T03:04:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });

  const revisionSent: unknown = JSON.parse(RevalidationSchema.parse(sent.at(0)).payload.revisionJson);
  expect(hashJson(revisionSent).slice(0, 12)).toBe(FIXED_12);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// What the modal sends is given its start when the modal is opened, and only then. The same click
// handed over while the modal is open, after the field was changed, started it again from the
// stored artifact, and the text of the field was not what was sent.
test("a click on the button that opens the revalidation modal that arrives while the modal is open leaves the text of its field to be sent", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const lateClick = propFunctionOf(buttonOf(page, REVALIDATE_OPENER), "onClick");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });

  lateClick();

  const sent = sentFromNowOn();
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  const revisionSent: unknown = JSON.parse(RevalidationSchema.parse(sent.at(0)).payload.revisionJson);
  expect(hashJson(revisionSent).slice(0, 12)).toBe(FIXED_12);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
});

// The screen of a finding has one guard for its operations.
// tests/frontend/finding-guard.property.test.ts holds its three rules for every order of clicks and
// answers; the tests here are single orders of clicks and answers, on the app.

// Of the buttons with these texts, the ones that the document has as enabled outside a modal.
function enabledOnThePage(page: Page, buttons: string[]): string[] {
  const document = page.doc();
  const inModals = new Set(elementsOf(document, "Modal").flatMap((modal) => elementsOf(modal)));
  return enabledIn(document, buttons)
    .filter((button) => !inModals.has(button))
    .map((button) => String(ownText(button)));
}

// I2: Esc closes the modal of a revalidation while its check is under way. With "Run check" and
// "Create work item" enabled then, and a late click on the button that opens the modal taken, two
// and three writes would be under way at once, and the second and the third would let the screen
// lose the first.
test("while a revalidation whose modal was closed is under way, no button begins a write, and a click that arrives late begins none", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const lateClicks = ["Run check", REVALIDATE_OPENER, CREATE].map((text) => propFunctionOf(screenButtonOf(page, text), "onClick"));
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  const callsBefore = page.invoked.length;
  // The call is noted when its hold lets it go.
  const revalidating = holdNext("runCheck");
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(revalidating.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });

  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  for (const lateClick of lateClicks) {
    lateClick();
  }
  await callsOfThisTurnAreSent();
  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  revalidating.release();
  await showsVerdict(page, "Selected check passed");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  expect(page.invoked.slice(callsBefore)).toEqual(["runCheck", "getFinding"]);
  expect(page.jira.created).toEqual([]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// I1: the button that opens the modal was pressed before the modal was opened, and that click
// arrives while the revalidation of the modal, which Esc has closed, is under way; it must not open
// the modal again with the artifact of before to send. The click on Revalidate of the modal that
// was closed arrives after the answer; it must not send that artifact, which would take the claim
// back to the revision of before.
test("the callbacks of a revalidation modal that was closed begin nothing: the button that opens it during the check, and its Revalidate after the answer", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const lateOpener = propFunctionOf(buttonOf(page, REVALIDATE_OPENER), "onClick");
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
  const lateRevalidate = propFunctionOf(buttonOf(page, "Revalidate"), "onClick");
  const revalidating = holdNextAnswer("runCheck");
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(revalidating.isAnswered()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });

  lateOpener();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  revalidating.release();
  await showsVerdict(page, "Selected check passed");
  await vi.waitFor(() => {
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  const callsBefore = page.invoked.length;

  lateRevalidate();
  await callsOfThisTurnAreSent();

  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// A modal covers the page, and a click on the page can still arrive late. While the modal of a
// revalidation or the question of "Create anyway" is open, the only write that can begin is the one
// of that modal.
test("while the modal of a revalidation or the question of Create anyway is open, no button of the page begins a write", async () => {
  const page = openApp(ADMIN);
  await hasAnOpenOutcomeWhoseTimeHasCome(page, "none");
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual(["Run check", REVALIDATE_OPENER, CHECK_AGAIN, CREATE_ANYWAY]);

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual(["Run check", REVALIDATE_OPENER, CHECK_AGAIN, CREATE_ANYWAY]);

  pressOnScreen(page, CREATE_ANYWAY);
  await shows(page, CREATE_ANYWAY_QUESTION);
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual(["Run check", REVALIDATE_OPENER, CHECK_AGAIN, CREATE_ANYWAY]);
  expect(page.invoked.filter((handler) => handler === "createRemediation")).toHaveLength(1);
});

// The guard holds its rules for one mounting of the screen, and the app mounts the screen anew
// every time the user comes back to a finding. So the write that is under way is kept by App, and a
// callback of a screen that was taken away begins nothing.

async function goesBackToTheAssessment(page: Page): Promise<void> {
  press(page, "Assessments");
  await showsSummary(page, SAMPLE_SUMMARY);
}

async function opensCaseTAgain(page: Page): Promise<void> {
  await goesBackToTheAssessment(page);
  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
}

// A revalidation with the fixed artifact is sent, and its call is kept before the handler runs.
// Esc closes its modal, and the user goes back to the assessment.
async function leavesCaseTWhileARevalidationIsUnderWay(page: Page): Promise<{ release: () => void }> {
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  const revalidating = holdNext("runCheck");
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(revalidating.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await goesBackToTheAssessment(page);
  return revalidating;
}

// A screen that is mounted anew must know of the check that the screen before it sent. With its
// buttons enabled, a second revalidation would be sent beside the first, and the one without a
// change would take the claim back to the artifact of before (474e96eeb9da, then 2227ca22933c, then
// 474e96eeb9da again).
test("a finding that is opened again while a revalidation is under way begins no write until the check and the reading after it are answered", async () => {
  const page = openApp(ADMIN);
  const revalidating = await leavesCaseTWhileARevalidationIsUnderWay(page);
  const given = givenFromNowOn();
  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
  const callsBefore = page.invoked.length;

  // The screen has the finding of before the check, and a click on a button of it begins nothing.
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Confirmed conflict"]);
  for (const text of ["Run check", REVALIDATE_OPENER, CREATE]) {
    propFunctionOf(screenButtonOf(page, text), "onClick")();
  }
  await callsOfThisTurnAreSent();
  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  const reading = holdNextAnswer("getFinding");
  revalidating.release();
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  reading.release();
  await showsVerdict(page, "Selected check passed");
  await isEnabledOnScreen(page, REVALIDATE_OPENER);

  // From when the finding was opened again, a button that begins a write was enabled on the
  // artifact of after the check, and on no other.
  const claimsWhereEnabled = given.flatMap((entry) =>
    "document" in entry && enabledIn(entry.document, BEGINS_A_WRITE).length > 0 ? textsOf(entry.document).filter((text) => text.includes(" on artifact revision ")) : [],
  );
  expect([...new Set(claimsWhereEnabled)]).toEqual([`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`]);
  // The call is noted when its hold lets it go.
  expect(page.invoked.slice(callsBefore)).toEqual(["runCheck", "getFinding"]);

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  const sent = sentFromNowOn();
  setBothClocks(page, "2026-12-12T03:04:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  const revisionSent: unknown = JSON.parse(RevalidationSchema.parse(sent.at(0)).payload.revisionJson);
  expect(hashJson(revisionSent).slice(0, 12)).toBe(FIXED_12);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
});

// On the app, the screen that was mounted anew has a reading of its own under way when the check of
// the screen before it is answered, and reads again. The answer to its first reading, which is of
// before the check, arrives last and is dropped.
test("the first reading of a finding that was opened again is dropped when it is answered after the reading that follows the check", async () => {
  const page = openApp(ADMIN);
  const revalidating = await leavesCaseTWhileARevalidationIsUnderWay(page);
  const firstReading = holdNextAnswer("getFinding");
  pressInspect(page, "case-t");
  await vi.waitFor(() => {
    expect(firstReading.isAnswered()).toBe(true);
  });

  revalidating.release();
  await showsVerdict(page, "Selected check passed");
  firstReading.release();
  await callsOfThisTurnAreSent();

  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
  await isEnabledOnScreen(page, REVALIDATE_OPENER);
});

type Kept = { what: string; handOver: () => void };

function clicksKeptOf(page: Page, buttons: string[]): Kept[] {
  return buttons.map((text) => {
    const button = screenButtonOf(page, text);
    expect(button.props.isDisabled, text).not.toBe(true);
    return { what: text, handOver: propFunctionOf(button, "onClick") };
  });
}

// Every kind of callback that begins a write, or the modal of one, each kept while its button is
// enabled.
const KEPT_CALLBACKS: { of: string; keep: (page: Page) => Promise<Kept[]> }[] = [
  {
    of: "the page of a confirmed conflict",
    keep: async (page) => {
      await confirmsTheConflictOfCaseT(page);
      return clicksKeptOf(page, ["Run check", REVALIDATE_OPENER, CREATE]);
    },
  },
  {
    of: "the modal of a revalidation",
    keep: async (page) => {
      await opensTheRevalidationModalWithTheFixedArtifact(page);
      const field = propFunctionOf(textAreaOf(page), "onChange");
      return [
        {
          what: "the field of the modal",
          handOver: () => {
            field({ target: { value: JSON.stringify(CASE_T.artifactFixed) } });
          },
        },
        ...clicksKeptOf(page, ["Revalidate"]),
      ];
    },
  },
  {
    of: "the page of an open outcome",
    keep: async (page) => {
      await hasAnOpenOutcomeWhoseTimeHasCome(page, "none");
      return clicksKeptOf(page, [CHECK_AGAIN, CREATE_ANYWAY]);
    },
  },
  {
    of: "the question of Create anyway",
    keep: async (page) => {
      await hasAnOpenOutcomeWhoseTimeHasCome(page, "none");
      pressOnScreen(page, CREATE_ANYWAY);
      await shows(page, CREATE_ANYWAY_QUESTION);
      return [{ what: "the confirmation of Create anyway", handOver: propFunctionOf(confirmationOfCreateAnyway(page), "onClick") }];
    },
  },
];

// Where the user is when a callback of the screen that was left is handed over.
const AFTER_THE_FINDING: { was: string; leave: (page: Page, permissions: Permission[]) => Promise<void> }[] = [
  {
    was: "left for Settings",
    leave: async (page) => {
      await showsSettings(page);
    },
  },
  {
    was: "opened again",
    leave: async (page) => {
      await opensCaseTAgain(page);
      await isEnabledOnScreen(page, REVALIDATE_OPENER);
    },
  },
  {
    // The fake Jira reads the list at every call.
    was: "opened again by a user who can no longer write",
    leave: async (page, permissions) => {
      await goesBackToTheAssessment(page);
      permissions.splice(0, permissions.length, "BROWSE_PROJECTS");
      pressInspect(page, "case-t");
      await shows(page, CASE_T_HEADING);
      expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
    },
  },
];

// A callback of a screen that was taken away is refused when it is handed over, and not only when
// its answer comes. The guard of that screen still has its finding, so otherwise "Create work item"
// would create MHI-1 while the user is in Settings, Revalidate would send its text, the
// confirmation would send confirmCreateAnyway, and a user who had lost CREATE_ISSUES since would
// send a create that the resolver then refuses.
test.each(KEPT_CALLBACKS.flatMap((kept) => AFTER_THE_FINDING.map((after) => ({ ...kept, ...after }))))(
  "the callbacks of $of begin nothing after the finding was $was",
  async ({ keep, leave }) => {
    const permissions = [...ADMIN];
    const page = openApp(permissions);
    const kept = await keep(page);
    await leave(page, permissions);
    const callsBefore = page.invoked.length;
    const issuesBefore = page.jira.created.length;

    for (const { what, handOver } of kept) {
      handOver();
      await callsOfThisTurnAreSent();
      expect(page.invoked.slice(callsBefore), what).toEqual([]);
    }

    expect(page.jira.created).toHaveLength(issuesBefore);
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
    // The finding is as it was: the conflict on the artifact of the sample.
    permissions.splice(0, permissions.length, ...ADMIN);
    await opensCaseTAgain(page);
    expect(textsOf(page.doc(), "Lozenge").at(0)).toBe("Confirmed conflict");
    expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${MISSING_12}`);
  },
);

// The call was sent before the user left, so what the resolver refuses of it is shown by App, also
// when a screen of the finding is there again. That screen waits for the call, and lets its buttons
// go when the call is answered.
test("a revalidation that is refused after its finding was opened again shows what the resolver refuses on the page, and the finding can be written again", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: '{ "synthetic-marker": ' } });
  const revalidating = holdNext("runCheck");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(revalidating.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await opensCaseTAgain(page);
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  expect(errorsOf(page)).toEqual([]);

  revalidating.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  await isEnabledOnScreen(page, REVALIDATE_OPENER);
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual(["Run check", REVALIDATE_OPENER, CREATE]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-marker");
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The same for a call for a work item, after which the finding is read again whatever the answer:
// the screen that is there reads it.
test("a create that is refused after its finding was opened again shows what the resolver refuses on the page, and the finding is read again", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNext("createIssue", new JiraError(400, "synthetic rejection"));
  const creating = holdNext("createRemediation");
  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(creating.hasItsCall()).toBe(true);
  });
  await opensCaseTAgain(page);
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  const sent = sentFromNowOn();

  creating.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  await isEnabledOnScreen(page, CREATE);
  // The create was sent before, and is answered now: what is sent from here on is the reading.
  expect(handlersOf(sent)).toEqual(["getFinding"]);
  expect(page.jira.created).toEqual([]);
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The same for "Run check", which has no modal. Until then, what the resolver refused of it was
// shown by the screen that sent it, and by nothing when that screen was gone. The finding of this
// check is gone with the reset of another tab.
test("a check that fails after the finding was left shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const checking = holdNext("runCheck");
  pressOnScreen(page, "Run check");
  await vi.waitFor(() => {
    expect(checking.hasItsCall()).toBe(true);
  });
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  expect(await host.command("invoke", { functionKey: "resetDemo", payload: { confirm: true } })).toEqual({ ok: true, data: { reset: true } });

  checking.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["This item could not be found."]);
  });
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The message stays until it is dismissed or the next such call is sent. For a check that is the
// next check of the screen of a finding, as it is for a revalidation.
test("what the page shows of a check that failed after the finding was left is taken away by the next check", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const checking = holdNext("runCheck");
  pressOnScreen(page, "Run check");
  await vi.waitFor(() => {
    expect(checking.hasItsCall()).toBe(true);
  });
  await goesBackToTheAssessment(page);
  // Jira fails when the handler of the check asks for the permissions of the user.
  page.jira.failNext("myPermissions", new JiraError(503, "synthetic outage"));
  checking.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
  await isEnabledOnScreen(page, "Run check");

  pressOnScreen(page, "Run check");

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
  await isEnabledOnScreen(page, "Run check");
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Confirmed conflict"]);
});

const RESET_QUESTION = "Starts a fresh dataset; previous demo records are no longer shown. Jira work items are not deleted.";
const NEEDS_ADMIN = "You need the ADMINISTER_PROJECTS permission in this project.";

// The versions are those of src/engine/versions.ts.
test("Settings has a danger button to reset, and reads the token of the CI gate and the assessments only", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");

  press(page, "Settings");

  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  // A project without an assessment has none to list. The texts of the screen are in the test of
  // its order.
  await shows(page, "No token.");
  expect(buttonOf(page, "Reset demo data").props.appearance).toBe("danger");
  // Settings reads the token of the CI gate and the assessments, and nothing else.
  expect([...page.invoked].sort()).toEqual(["getCiGate", "listAssessments", "listAssessments"]);
});

// The resolver resetDemo takes { confirm: true } and nothing else, and the screen sends it only
// after the user confirmed in the modal. Then the app is at Onboarding again.
test("Reset demo data asks first, and a confirmed reset goes back to Onboarding", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  press(page, "Settings");
  await shows(page, "Reset demo data");

  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Reset demo data"]);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", "Reset demo data"]]);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(page.invoked).not.toContain("resetDemo");

  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const sent = sentFromNowOn();
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Reset demo data");

  await shows(page, ONBOARDING_HEADING);
  expect(sent.at(0)).toEqual({ functionKey: "resetDemo", payload: { confirm: true } });
  expect(textsOf(page.doc(), "Heading")).toEqual(ONBOARDING_HEADINGS);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  // The list is read again after the reset, and it is empty.
  expect(page.invoked.slice(-2)).toEqual(["resetDemo", "listAssessments"]);
});

test("what the resolver refuses of a reset is shown in its modal", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await shows(page, "Import your data");
  press(page, "Settings");
  await shows(page, "Reset demo data");
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);

  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Reset demo data");

  // The text is in the modal that is open, and nowhere else.
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([NEEDS_ADMIN]);
  });
  expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  expect(textsOf(page.doc(), "Button")).not.toContain("Dismiss");
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Reset demo data"]);
  expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
});

// Sends a reset as a user who may not reset, holds its answer, and closes the modal with Esc.
async function closesTheModalOfAResetThatIsUnderWay(page: Page): Promise<{ release: () => void }> {
  await shows(page, "Import your data");
  press(page, "Settings");
  await shows(page, "Reset demo data");
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const held = holdNext("resetDemo");
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Reset demo data");
  // The reset is under way: Cancel waits.
  await vi.waitFor(() => {
    expect(buttonOf(page, "Cancel").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  return held;
}

// For the modal of the reset: Esc closes it while the reset is under way. The user has left
// Settings when the answer comes, and the text has the button that takes it away.
test("a reset that fails after its modal was closed shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  const held = await closesTheModalOfAResetThatIsUnderWay(page);
  press(page, "Assessments");
  await shows(page, ONBOARDING_HEADING);

  held.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  });
  expect(textsOf(page.doc(), "Heading")).toEqual(ONBOARDING_HEADINGS);
  expect(textsOf(page.doc(), "Button")).toContain("Dismiss");
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

test("while a reset is under way the button that opens its modal is disabled, and its failure stays out of a modal that is opened later", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  const held = await closesTheModalOfAResetThatIsUnderWay(page);

  expect(buttonOf(page, "Reset demo data").props.isDisabled).toBe(true);

  held.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  });
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  expect(errorsIn(modalOf(page))).toEqual([]);
  expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  expect(page.invoked.filter((handler) => handler === "resetDemo")).toHaveLength(1);
});

// The app has one write at a time. The writes of a finding, the sample, an import and a reset are
// kept by App, and while one of them is under way no screen begins another. The modals of an import
// and of a reset have a session each time they open, as the ones of a finding have, and a callback
// of a screen that was taken away begins nothing. Two tabs stay a limit.

function buttonIn(element: ForgeDoc, text: string): ForgeDoc {
  const button = elementsOf(element, "Button").find((candidate) => ownText(candidate) === text);
  if (button === undefined) {
    throw new Error(`there is no button "${text}" in the ${element.type}`);
  }
  return button;
}

async function hasNoModal(page: Page): Promise<void> {
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
}

// Settings reads the token of the CI gate and the assessments when it is opened. It is shown when
// the state of the token is there, so the calls that a test counts after it are none of its own.
async function showsSettings(page: Page): Promise<void> {
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
    expect(textsOf(page.doc(), "Text").filter((text) => text === "No token." || text.startsWith("Token active since") || text === NOT_STORED_COMPLETELY || text === NOT_READABLE)).toHaveLength(1);
  });
}

const READINGS_OF_SETTINGS = ["getCiGate", "listAssessments"];

async function loadsTheSample(page: Page): Promise<void> {
  await shows(page, "Import your data");
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
}

// Keeps the next answer of Jira about the permissions of the user. A handler asks for them before
// it opens the repository, so its call has begun and has written nothing.
function holdNextPermissions(page: Page): { release: () => void; isAsked: () => boolean } {
  let isAsked = false;
  const held = {
    release: (): void => {
      throw new Error("no question for the permissions is held");
    },
    isAsked: (): boolean => isAsked,
  };
  vi.spyOn(page.jira.client, "myPermissions").mockImplementationOnce(() => {
    isAsked = true;
    return new Promise((resolve) => {
      held.release = () => {
        resolve(new Set(ADMIN));
      };
    });
  });
  return held;
}

const WRITES_OF_A_FINDING: { write: string; send: (page: Page) => Promise<void> }[] = [
  {
    write: "a revalidation",
    send: async (page) => {
      await revalidatesWithTheFixedArtifact(page);
      propFunctionOf(modalOf(page), "onClose")();
    },
  },
  {
    write: "Create work item",
    send: (page) => {
      pressOnScreen(page, CREATE);
      return Promise.resolve();
    },
  },
];

// A write of a finding is under way, its handler waiting for Jira, when the user goes to reset the
// demo data and load the sample again. A handler that then opened the repository of the new
// dataset, where the sample has the same finding, would write there: the revision of the old
// revalidation (474e96eeb9da would become 2227ca22933c), or the work item of the old create. So the
// reset and the import wait for the write, as the buttons of the finding do.
test.each(WRITES_OF_A_FINDING)("while $write is under way, Settings begins no reset and the page of the assessment no import", async ({ send }) => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const permissions = holdNextPermissions(page);
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  await send(page);
  await vi.waitFor(() => {
    expect(permissions.isAsked()).toBe(true);
  });

  await showsSettings(page);
  const reset = screenButtonOf(page, "Reset demo data");
  expect(reset.props.isDisabled).toBe(true);
  propFunctionOf(reset, "onClick")();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  await goesBackToTheAssessment(page);
  const opener = screenButtonOf(page, "Import your data");
  expect(opener.props.isDisabled).toBe(true);
  propFunctionOf(opener, "onClick")();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  permissions.release();
  await isEnabledOnScreen(page, "Import your data");
  press(page, "Settings");
  await isEnabledOnScreen(page, "Reset demo data");
  expect(page.invoked).not.toContain("resetDemo");
  expect(page.invoked).not.toContain("importBundle");
});

// Conversely, the write of another screen is under way when a finding is opened. Esc has closed the
// modal of the import, whose text the resolver refuses. The finding waits for that answer and reads
// again, as it does for a write of its own screen.
test("a finding that is opened while an import is under way begins no write until the import is answered and the finding is read again", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  const importing = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(importing.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await hasNoModal(page);
  pressInspect(page, "case-t");
  await showsVerdict(page, "Revalidation required");

  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  const callsBefore = page.invoked.length;
  for (const text of ["Run check", REVALIDATE_OPENER]) {
    propFunctionOf(screenButtonOf(page, text), "onClick")();
  }
  await callsOfThisTurnAreSent();
  expect(page.invoked.slice(callsBefore)).toEqual([]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  const sent = sentFromNowOn();
  importing.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  await isEnabledOnScreen(page, "Run check");
  // The import was sent before, and is answered now: what is sent from here on is the reading.
  expect(handlersOf(sent)).toEqual(["getFinding"]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
});

test("while a reset is under way the page of the assessment begins no import, and the reset then goes back to Onboarding", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  await showsSettings(page);
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const resetting = holdNext("resetDemo");
  pressIn(modalOf(page), "Reset demo data");
  await vi.waitFor(() => {
    expect(resetting.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await hasNoModal(page);
  await goesBackToTheAssessment(page);

  const opener = screenButtonOf(page, "Import your data");
  expect(opener.props.isDisabled).toBe(true);
  propFunctionOf(opener, "onClick")();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  resetting.release();
  await shows(page, ONBOARDING_HEADING);
  await isEnabledOnScreen(page, LOAD_SAMPLE);
  expect(page.invoked).not.toContain("importBundle");
});

// Onboarding has two writes: the sample and an import. Each waits for the other.
test("while an import is under way Onboarding begins no sample, and while the sample is loaded no import", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const importing = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(importing.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await hasNoModal(page);

  const sample = screenButtonOf(page, LOAD_SAMPLE);
  expect(sample.props.isDisabled).toBe(true);
  propFunctionOf(sample, "onClick")();
  await callsOfThisTurnAreSent();
  expect(page.invoked).toEqual(["listAssessments"]);

  importing.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  await isEnabledOnScreen(page, LOAD_SAMPLE);

  const loading = holdNext("loadSample");
  press(page, LOAD_SAMPLE);
  await vi.waitFor(() => {
    expect(loading.hasItsCall()).toBe(true);
  });
  const opener = screenButtonOf(page, "Import your data");
  expect(opener.props.isDisabled).toBe(true);
  propFunctionOf(opener, "onClick")();
  await callsOfThisTurnAreSent();
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);

  loading.release();
  await showsSummary(page, SAMPLE_SUMMARY);
  expect(page.invoked.filter((handler) => handler === "importBundle" || handler === "loadSample")).toEqual(["importBundle", "loadSample"]);
});

// The confirmation of a modal, kept while its button is enabled, and the modal then cancelled.
const CANCELLED_CONFIRMATIONS: { modal: string; keep: (page: Page) => Promise<Callback> }[] = [
  {
    modal: "the reset",
    keep: async (page) => {
      await showsSettings(page);
      press(page, "Reset demo data");
      await shows(page, RESET_QUESTION);
      const confirmation = propFunctionOf(buttonIn(modalOf(page), "Reset demo data"), "onClick");
      pressIn(modalOf(page), "Cancel");
      await hasNoModal(page);
      return confirmation;
    },
  },
  {
    modal: "an import",
    keep: async (page) => {
      await opensTheBundleTab(page);
      propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: tighteningBundle("Synthetic tightening") } });
      const confirmation = propFunctionOf(buttonIn(modalOf(page), "Import"), "onClick");
      pressIn(modalOf(page), "Cancel");
      await hasNoModal(page);
      return confirmation;
    },
  },
];

// Where the user is when the confirmation is handed over, and what has to go on after it.
const AFTER_THE_CANCEL: { when: string; go: (page: Page) => Promise<{ goesOn: () => Promise<void> }> }[] = [
  { when: "on the screen of its modal", go: () => Promise.resolve({ goesOn: () => Promise.resolve() }) },
  {
    when: "after the user opened a finding",
    go: async (page) => {
      await opensCaseTAgain(page);
      await showsVerdict(page, "Revalidation required");
      return { goesOn: () => Promise.resolve() };
    },
  },
  {
    when: "while a check of a finding is under way",
    go: async (page) => {
      await opensCaseTAgain(page);
      await showsVerdict(page, "Revalidation required");
      const checking = holdNext("runCheck");
      setBothClocks(page, "2026-12-12T03:01:00.000Z");
      press(page, "Run check");
      await vi.waitFor(() => {
        expect(checking.hasItsCall()).toBe(true);
      });
      return {
        goesOn: async () => {
          checking.release();
          await showsVerdict(page, "Confirmed conflict");
        },
      };
    },
  },
];

// The confirmation of a modal that was cancelled sends no call: neither resetDemo and
// listAssessments, nor importBundle, listAssessments and getAssessment. Handed over while a check
// of a finding is under way, the reset would take the finding of that check away, and the import
// would take the user to another assessment.
test.each(CANCELLED_CONFIRMATIONS.flatMap((kept) => AFTER_THE_CANCEL.map((after) => ({ ...kept, ...after }))))(
  "the confirmation of $modal that was cancelled sends nothing $when",
  async ({ keep, go }) => {
    const page = openApp(ADMIN);
    await loadsTheSample(page);
    setBothClocks(page, LOADED_AT);
    const confirmation = await keep(page);
    const { goesOn } = await go(page);
    const callsBefore = page.invoked.length;
    const headingsBefore = textsOf(page.doc(), "Heading");

    confirmation();
    await callsOfThisTurnAreSent();

    expect(page.invoked.slice(callsBefore)).toEqual([]);
    expect(textsOf(page.doc(), "Heading")).toEqual(headingsBefore);
    await goesOn();
    expect(page.invoked).not.toContain("resetDemo");
    expect(page.invoked).not.toContain("importBundle");
  },
);

// A session for the modal of an import, as there is one for the modal of a revalidation. Cancel,
// Esc and the field of the modal that was cancelled, and a click on the button that opens the modal
// that arrives while it is open, change nothing of the modal that is open. Before, the first two
// closed it, and the last two took its text away, so Import sent another text than the field shows.
test("the callbacks of an import modal that was cancelled leave the modal that was opened after it, which sends its own text", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const opener = propFunctionOf(buttonOf(page, "Import your data"), "onClick");
  await opensTheBundleTab(page);
  const fieldOfTheFirst = propFunctionOf(bundleFieldOf(page), "onChange");
  const cancelOfTheFirst = propFunctionOf(buttonIn(modalOf(page), "Cancel"), "onClick");
  const escOfTheFirst = propFunctionOf(modalOf(page), "onClose");
  pressIn(modalOf(page), "Cancel");
  await hasNoModal(page);
  await opensTheBundleTab(page);
  propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: tighteningBundle("Synthetic tightening") } });

  cancelOfTheFirst();
  escOfTheFirst();
  await callsOfThisTurnAreSent();
  expect(textsOf(page.doc())).toContain(IMPORT_WARNING);
  fieldOfTheFirst({ target: { value: "{" } });
  opener();
  await callsOfThisTurnAreSent();

  press(page, "Import");
  await opens(page, "Synthetic tightening");
  expect(errorsOf(page)).toEqual([]);
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
});

test("Cancel and Esc of a reset modal that was cancelled leave the modal that was opened after it", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const cancelOfTheFirst = propFunctionOf(buttonIn(modalOf(page), "Cancel"), "onClick");
  const escOfTheFirst = propFunctionOf(modalOf(page), "onClose");
  pressIn(modalOf(page), "Cancel");
  await hasNoModal(page);
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);

  cancelOfTheFirst();
  escOfTheFirst();
  await callsOfThisTurnAreSent();

  expect(textsOf(page.doc())).toContain(RESET_QUESTION);
  expect(page.invoked).toEqual(["listAssessments", ...READINGS_OF_SETTINGS]);
});

// The second click is made on the document of the first, before the modal is drawn with its
// button disabled. Before, each click sent a call.
test.each([
  {
    modal: "an import",
    call: "importBundle",
    open: async (page: Page) => {
      await opensTheBundleTab(page);
      propFunctionOf(bundleFieldOf(page), "onChange")({ target: { value: tighteningBundle("Synthetic tightening") } });
      return propFunctionOf(buttonIn(modalOf(page), "Import"), "onClick");
    },
    isOver: (page: Page) => opens(page, "Synthetic tightening"),
  },
  {
    modal: "a reset",
    call: "resetDemo",
    open: async (page: Page) => {
      await showsSettings(page);
      press(page, "Reset demo data");
      await shows(page, RESET_QUESTION);
      return propFunctionOf(buttonIn(modalOf(page), "Reset demo data"), "onClick");
    },
    isOver: (page: Page) => shows(page, ONBOARDING_HEADING),
  },
])("two clicks on the confirmation of $modal before the modal is drawn again send one call", async ({ call, open, isOver }) => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  const click = await open(page);

  click();
  click();

  await isOver(page);
  await callsOfThisTurnAreSent();
  expect(page.invoked.filter((handler) => handler === call)).toHaveLength(1);
});

// The button of the sample belongs to the Onboarding that drew it, as a button of a finding belongs
// to its screen.
test("Load sample of an Onboarding that was left sends nothing", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const loadSample = propFunctionOf(buttonOf(page, LOAD_SAMPLE), "onClick");
  await showsSettings(page);

  loadSample();
  await callsOfThisTurnAreSent();

  expect(page.invoked).toEqual(["listAssessments", ...READINGS_OF_SETTINGS]);
  expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
});

// For the one write that has no modal outside a finding: the user has left Onboarding when the
// resolver refuses the sample, so App shows what it refused.
test("a sample that is refused after Onboarding was left shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await shows(page, "Import your data");
  const loading = holdNext("loadSample");
  press(page, LOAD_SAMPLE);
  await vi.waitFor(() => {
    expect(loading.hasItsCall()).toBe(true);
  });
  await showsSettings(page);

  loading.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  });
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// Keeps the next call of the handler. lose lets the handler answer, so that the store has what the
// call wrote, and then rejects the call, as a bridge does that loses the answer.
function holdNextAndLoseItsAnswer(functionKey: string): { lose: () => Promise<void>; hasItsCall: () => boolean } {
  const answer = host.command;
  let isSent = false;
  const held = {
    lose: (): Promise<void> => Promise.reject(new Error(`no ${functionKey} is held`)),
    hasItsCall: (): boolean => isSent,
  };
  host.command = (name, data) => {
    if (name !== "invoke" || InvokeSchema.parse(data).functionKey !== functionKey) {
      return answer(name, data);
    }
    host.command = answer;
    isSent = true;
    return new Promise((_resolve, reject) => {
      held.lose = async () => {
        await Promise.resolve(answer(name, data));
        reject(new Error("synthetic loss of an answer"));
      };
    });
  };
  return held;
}

// As in the test of a finding that is opened again while a revalidation is under way, up to the
// screen that is mounted anew. The handler then stores the fixed artifact, and the bridge rejects
// the call. If the screen let its buttons go on the artifact of before, a revalidation without a
// change would take the claim back to it (2227ca22933c would become 474e96eeb9da again). An answer
// that says nothing certain of what was written is followed by a reading, as an answer that says it
// was done is.
test("a revalidation whose answer is lost after the handler stored it is followed by a reading, on the screen that was opened meanwhile", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = openApp(ADMIN);
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  const revalidating = holdNextAndLoseItsAnswer("runCheck");
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(revalidating.hasItsCall()).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await opensCaseTAgain(page);
  await showsVerdict(page, "Confirmed conflict");
  const given = givenFromNowOn();

  await revalidating.lose();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  await isEnabledOnScreen(page, REVALIDATE_OPENER);
  // From the loss on, a button that begins a write was enabled on the artifact that the handler
  // stored, and on no other.
  const claimsWhereEnabled = given.flatMap((entry) =>
    "document" in entry && enabledIn(entry.document, BEGINS_A_WRITE).length > 0 ? textsOf(entry.document).filter((text) => text.includes(" on artifact revision ")) : [],
  );
  expect([...new Set(claimsWhereEnabled)]).toEqual([`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`]);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("runCheck"), expect.any(Error));

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  expect(textAreaOf(page).props.defaultValue).toBe(JSON.stringify(CASE_T.artifactFixed, null, 2));
  const sent = sentFromNowOn();
  setBothClocks(page, "2026-12-12T03:04:00.000Z");
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(sent).toHaveLength(2);
    expect(buttonOf(page, REVALIDATE_OPENER).props.isDisabled).not.toBe(true);
  });
  const revisionSent: unknown = JSON.parse(RevalidationSchema.parse(sent.at(0)).payload.revisionJson);
  expect(hashJson(revisionSent).slice(0, 12)).toBe(FIXED_12);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Selected check passed"]);
});

// A second order: the write of the finding fails after the assessment has the new revision, and the
// resolver answers that the request could not be completed. The modal is still open and shows that.
// The finding is read again all the same, and the modal that is opened next starts from the
// artifact that is stored.
test("a revalidation that fails after the assessment has its revision is followed by a reading, and the next modal starts from the artifact that is stored", async () => {
  const page = openApp(ADMIN);
  await opensTheRevalidationModalWithTheFixedArtifact(page);
  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  page.failNextSet((key) => key.includes(":finding:f_"));
  const sent = sentFromNowOn();
  press(page, "Revalidate");
  await vi.waitFor(() => {
    expect(errorsIn(modalOf(page))).toEqual([COULD_NOT_COMPLETE]);
  });

  // Cancel waits for the check and for the reading after it.
  await vi.waitFor(() => {
    expect(buttonIn(modalOf(page), "Cancel").props.isDisabled).not.toBe(true);
  });
  expect(handlersOf(sent)).toEqual(["runCheck", "getFinding"]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
  pressIn(modalOf(page), "Cancel");
  await hasNoModal(page);
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  expect(textAreaOf(page).props.defaultValue).toBe(JSON.stringify(CASE_T.artifactFixed, null, 2));
});

// The same for an answer that is a refusal. The answer to the reading after it is held, so every
// document from the call on is given while the call or the reading is under way.
const REFUSED_WRITES: { write: string; prepare: (page: Page) => Promise<void>; pressIt: (page: Page) => void; isOver: (page: Page) => Promise<void> }[] = [
  {
    // Jira fails when the handler of the check asks for the permissions of the user.
    write: "a Run check that the resolver could not complete",
    prepare: async (page) => {
      await opensCaseT(page);
      page.jira.failNext("myPermissions", new JiraError(503, "synthetic outage"));
    },
    pressIt: (page) => {
      press(page, "Run check");
    },
    isOver: async (page) => {
      await isEnabledOnScreen(page, "Run check");
      expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
      expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
    },
  },
  {
    write: "a revalidation that the resolver refuses in its modal",
    prepare: async (page) => {
      await opensCaseT(page);
      press(page, REVALIDATE_OPENER);
      await shows(page, REVALIDATE_LABEL);
      propFunctionOf(textAreaOf(page), "onChange")({ target: { value: '{ "resourceType": ' } });
    },
    pressIt: (page) => {
      press(page, "Revalidate");
    },
    isOver: async (page) => {
      await vi.waitFor(() => {
        expect(buttonIn(modalOf(page), "Revalidate").props.isDisabled).not.toBe(true);
      });
      expect(errorsIn(modalOf(page))).toEqual(["The input failed validation."]);
    },
  },
];

test.each(REFUSED_WRITES)("from the call of $write to the answer of the reading after it, no document has a button that begins a write enabled", async ({ prepare, pressIt, isOver }) => {
  const page = openApp(ADMIN);
  await prepare(page);
  const given = givenFromNowOn();
  const reading = holdNextAnswer("getFinding");

  pressIt(page);
  await vi.waitFor(() => {
    expect(reading.isAnswered()).toBe(true);
  });

  expect(enabledAfter(given, "runCheck", [...BEGINS_A_WRITE, "Cancel"])).toEqual([]);
  expect(given.filter((entry) => "call" in entry).map((entry) => ("call" in entry ? entry.call : ""))).toEqual(["runCheck", "getFinding"]);
  reading.release();
  await isOver(page);
});

// A Dismiss takes away its own message, not whatever message is shown. The first check fails after
// the user left the finding, and its message is taken away when the second check is sent. That one
// fails too, with the same text, and the Dismiss of the first message is handed over.
test("Dismiss of a message that is gone leaves the message that came after it, which has the same text", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  const first = holdNext("runCheck");
  pressOnScreen(page, "Run check");
  await vi.waitFor(() => {
    expect(first.hasItsCall()).toBe(true);
  });
  await goesBackToTheAssessment(page);
  page.jira.failNext("myPermissions", new JiraError(503, "synthetic outage"));
  first.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  const dismissOfTheFirst = propFunctionOf(buttonOf(page, "Dismiss"), "onClick");
  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
  await isEnabledOnScreen(page, "Run check");
  const second = holdNext("runCheck");
  pressOnScreen(page, "Run check");
  await vi.waitFor(() => {
    expect(second.hasItsCall()).toBe(true);
  });
  expect(errorsOf(page)).toEqual([]);
  await goesBackToTheAssessment(page);
  page.jira.failNext("myPermissions", new JiraError(503, "synthetic outage"));
  second.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });

  dismissOfTheFirst();
  await callsOfThisTurnAreSent();

  expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The finding is read again after a revalidation that was refused, while its modal is open. The
// view of that reading may no longer offer a revalidation: here the user has lost
// ADMINISTER_PROJECTS. The modal stays, with what the resolver refused, and its Revalidate waits,
// as for the confirmation of "Create anyway". A modal drawn by a part of the page that such a view
// does not have would go while its session stayed, and "Create work item" would wait for a modal
// that nobody could close.
test("a revalidation that is refused because the user can no longer edit keeps its modal, and Cancel gives the page back", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await confirmsTheConflictOfCaseT(page);
  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS", "CREATE_ISSUES");
  const sent = sentFromNowOn();

  press(page, "Revalidate");

  await vi.waitFor(() => {
    expect(handlersOf(sent)).toEqual(["runCheck", "getFinding"]);
    expect(buttonIn(modalOf(page), "Cancel").props.isDisabled).not.toBe(true);
  });
  expect(errorsIn(modalOf(page))).toEqual([NEEDS_ADMIN]);
  expect(buttonIn(modalOf(page), "Revalidate").props.isDisabled).toBe(true);
  // The view of that reading has neither button of a check.
  expect(enabledOnThePage(page, BEGINS_A_WRITE)).toEqual([]);
  expect(screenButtonsOf(page)).not.toContain("Run check");

  pressIn(modalOf(page), "Cancel");
  await hasNoModal(page);
  await isEnabledOnScreen(page, CREATE);
  expect(screenButtonsOf(page)).not.toContain(REVALIDATE_OPENER);
});

// The callbacks of a modal of the app that is open, kept, and the screen then left without a
// Cancel: the modal is gone with its screen, and its session was never closed.
const MODALS_LEFT_OPEN: { modal: string; open: (page: Page) => Promise<Kept[]>; leave: (page: Page) => Promise<void> }[] = [
  {
    modal: "the reset",
    open: async (page) => {
      await showsSettings(page);
      press(page, "Reset demo data");
      await shows(page, RESET_QUESTION);
      return [{ what: "the confirmation of the reset", handOver: propFunctionOf(buttonIn(modalOf(page), "Reset demo data"), "onClick") }];
    },
    leave: goesBackToTheAssessment,
  },
  {
    modal: "an import",
    open: async (page) => {
      await opensTheBundleTab(page);
      const field = propFunctionOf(bundleFieldOf(page), "onChange");
      field({ target: { value: tighteningBundle("Synthetic tightening") } });
      return [
        {
          what: "the field of the modal",
          handOver: () => {
            field({ target: { value: tighteningBundle("Synthetic tightening 2") } });
          },
        },
        { what: "Import", handOver: propFunctionOf(buttonIn(modalOf(page), "Import"), "onClick") },
      ];
    },
    leave: showsSettings,
  },
];

// "dibatalkan atau dilepas": the tests above cancel the modal first, so its token alone refuses the
// confirmation. Here the modal is open when its screen is taken away, as for the modals of a
// finding. Of 1000 runs of the property test, only one comes to this order, so it is held here.
test.each(MODALS_LEFT_OPEN)("the callbacks of $modal begin nothing after its screen was left with the modal open", async ({ open, leave }) => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);
  const kept = await open(page);
  await leave(page);
  await hasNoModal(page);
  const callsBefore = page.invoked.length;
  const headingsBefore = textsOf(page.doc(), "Heading");

  for (const { what, handOver } of kept) {
    handOver();
    await callsOfThisTurnAreSent();
    expect(page.invoked.slice(callsBefore), what).toEqual([]);
  }

  expect(textsOf(page.doc(), "Heading")).toEqual(headingsBefore);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
});


// The elements of these types, in the order in which the document has them.
function typesIn(element: ForgeDoc, types: string[]): string[] {
  return elementsOf(element).flatMap((candidate) => (types.includes(candidate.type) ? [candidate.type] : []));
}

// The sample is the one primary button, and the step of the CI gate adds a default one. The text
// of the steps is in the test of the steps.
test("Onboarding has one primary button, the one of the sample, and an information message", async () => {
  const page = openApp(ADMIN);
  await shows(page, ONBOARDING_HEADING);

  const doc = page.doc();
  expect(elementsOf(doc, "SectionMessage").map((message) => message.props.appearance)).toEqual(["information"]);
  expect(elementsOf(doc, "Button").map((button) => [ownText(button), button.props.appearance])).toEqual([
    ["Assessments", undefined],
    ["Settings", undefined],
    [LOAD_SAMPLE, "primary"],
    ["Import your data", undefined],
    ["Set up the CI gate", undefined],
  ]);
});

// Version 12.6.1 of @forge/react has no radius "border.radius.200", so the border has
// "radius.large".
const BORDER = { borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.large" };

test("the summary of an assessment is four cards that wrap, each with its number before its label and its hint below", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  const doc = page.doc();
  const cards = elementsOf(doc, "Box");
  const row = elementsOf(doc, "Inline").find((inline) => elementsOf(inline, "Box").length === 4);
  expect(row?.props).toMatchObject({ space: "space.150", shouldWrap: true });
  expect(cards.map((card) => card.props.xcss)).toEqual([1, 2, 3, 4].map(() => ({ ...BORDER, padding: "space.150" })));
  expect(cards.map((card) => elementsOf(card, "Text").map((text) => ({ text: ownText(text), size: text.props.size, weight: text.props.weight, color: text.props.color })))).toEqual([
    [
      { text: "3", size: "large", weight: "bold", color: undefined },
      { text: "Evidence still valid", size: undefined, weight: undefined, color: "color.text.subtle" },
      { text: "Earlier evidence or a new check proves the new rule.", size: "small", weight: undefined, color: "color.text.subtle" },
    ],
    [
      { text: "3", size: "large", weight: "bold", color: undefined },
      { text: "Needs action", size: undefined, weight: undefined, color: "color.text.subtle" },
      { text: "A check failed, or the evidence must be checked again.", size: "small", weight: undefined, color: "color.text.subtle" },
    ],
    [
      { text: "1", size: "large", weight: "bold", color: undefined },
      { text: "Needs context", size: undefined, weight: undefined, color: "color.text.subtle" },
      { text: "ContextGuard can't decide without more information.", size: "small", weight: undefined, color: "color.text.subtle" },
    ],
    [
      { text: "0", size: "large", weight: "bold", color: undefined },
      { text: "Excluded by approved scope", size: undefined, weight: undefined, color: "color.text.subtle" },
      { text: "An approved scope record leaves these out.", size: "small", weight: undefined, color: "color.text.subtle" },
    ],
  ]);
  // The line of before is gone.
  expect(textsOf(doc).filter((text) => text.startsWith("Evidence still valid "))).toEqual([]);
});

// Zero is a quiet line. The warning of a number above zero is in the test of the work item that is
// Done in Jira.
test("an assessment without a work item that is Done and not verified says so in a subtle text, and not as a warning", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  const line = elementsOf(page.doc(), "Text").find((text) => ownText(text) === "Done in Jira, not verified: 0");
  expect(line?.props.color).toBe("color.text.subtle");
  expect(warningsOf(page)).toEqual([]);
});

// The filter leaves rows out and keeps the order. The zero-width spaces are in the cell of the
// claim and nowhere else: the finding has its claim as it is stored.
test("the rows that a filter leaves keep their order, and the claim breaks after its dots in the cell alone", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  choose(page, "finding-filter", "Needs action");
  await vi.waitFor(() => {
    expect(rowsOf(page)).toHaveLength(3);
  });
  expect(rowsOf(page).map((cells) => cells.slice(0, 3))).toEqual([
    ["order-d", REQUESTER_CELL, "Confirmed conflict"],
    ["case-t", DOSAGE_CELL, "Revalidation required"],
    ["order-e", REQUESTER_CELL, "Revalidation required"],
  ]);
  expect(rowsOf(page).map((cells) => cells.filter((cell) => cell.includes("\u200B")).length)).toEqual([1, 1, 1]);

  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
  expect(textsOf(page.doc()).filter((text) => text.includes("\u200B"))).toEqual([]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${MISSING_12}`);
});

// The panel of the decision is the first thing of a finding. Its border is the one of the cards,
// and its width is kept so that the explanation has short lines.
function panelOf(page: Page): ForgeDoc {
  const panel = elementsOf(page.doc(), "Box").at(0);
  if (panel === undefined) {
    throw new Error("there is no panel");
  }
  return panel;
}

// The buttons of the panel in their order, each with its appearance.
function panelButtonsOf(page: Page): [string | undefined, unknown][] {
  return elementsOf(panelOf(page), "Button").map((button) => [ownText(button), button.props.appearance]);
}

// "Next step:" in bold, and the text after it. Strong of @forge/react 12.6.1 is a component of UI
// Kit 1, so the bold part is a Text that is a strong element.
function nextStepOf(page: Page): (string | undefined)[][] {
  return elementsOf(panelOf(page), "Text")
    .filter((text) => text.children.some((child) => child.type === "Text"))
    .map((text) => [...text.children.filter((child) => child.props.as === "strong").map((bold) => ownText(bold)), ownText(text)?.trim()]);
}

const WAITING = "Waiting for the current action to finish.";
const RUN_THE_CHECK = "Run the selected check to see whether the evidence still holds.";

test("a finding begins with the panel of its decision: the verdict, the claim as a sentence, the explanation, the next step and every button that acts", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await shows(page, CASE_T_HEADING);

  const panel = panelOf(page);
  expect(panel.props.xcss).toEqual({ ...BORDER, padding: "space.200", maxWidth: "760px" });
  expect(typesIn(page.doc(), ["Box", "Heading"]).slice(0, 2)).toEqual(["Box", "Heading"]);
  // The path of the claim, the explanation, and the next step with its bold part.
  expect(typesIn(panel, ["Lozenge", "Heading", "Text", "Button"])).toEqual(["Lozenge", "Heading", "Text", "Text", "Text", "Text", "Button", "Button", "Button"]);
  expect(textsOf(panel, "Lozenge")).toEqual(["Revalidation required"]);
  // The heading names the claim, and the path stands below it, small and subtle. It is the path as
  // it is stored: the zero-width spaces are for the cell of the table alone.
  expect(elementsOf(panel, "Heading").map((heading) => [heading.props.size, ownText(heading)])).toEqual([["medium", "Dosage instructions in case-t"]]);
  expect(elementsOf(panel, "Text").map((text) => ({ text: ownText(text), size: text.props.size, color: text.props.color })).at(0)).toEqual({
    text: "MedicationRequest.dosageInstruction",
    size: "small",
    color: "color.text.subtle",
  });
  expect(textsOf(panel, "Text").at(1)).toBe(
    "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened. " +
      "Based on simulated evidence included with the demo data.",
  );
  expect(nextStepOf(page)).toEqual([["Next step:", RUN_THE_CHECK]]);
  // The one primary button is the action of the next step.
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "primary"],
    ["Update artifact and revalidate", "default"],
    ["Create work item", "default"],
  ]);
  expect(elementsOf(panel, "Button").map((button) => button.props.isDisabled)).toEqual([false, false, false]);
  // Nothing is under way.
  expect(elementsOf(page.doc(), "Spinner")).toEqual([]);
  expect(textsOf(page.doc())).not.toContain(WAITING);

  // The sections follow the panel and have no button of an action. The buttons of the page are the
  // two of the navigation and the three of the panel.
  expect(textsOf(page.doc(), "Button")).toEqual(["Assessments", "Settings", "Run check", "Update artifact and revalidate", "Create work item"]);
  expect(textsOf(page.doc(), "Heading")).toEqual([CASE_T_HEADING, "Claim", "Rule", "Evidence", "Scope and limitations", "Work item", "History"]);
});

// Every state of case-t has its next step, and at most one button of the page is primary.
test("the next step and the primary button follow case-t from the check to the passing revalidation", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  expect(nextStepOf(page)).toEqual([["Next step:", "Create a work item to track the fix, then update the artifact and revalidate."]]);
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "default"],
    ["Update artifact and revalidate", "default"],
    ["Create work item", "primary"],
  ]);

  pressOnScreen(page, CREATE);
  await showsLozenges(page, ["Confirmed conflict", "Jira: To Do"]);
  expect(nextStepOf(page)).toEqual([["Next step:", "Update the artifact with the fix, then revalidate."]]);
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "default"],
    ["Update artifact and revalidate", "primary"],
  ]);

  page.jira.setStatus("10000", "done");
  press(page, "Assessments");
  await vi.waitFor(() => {
    expect(warningsOf(page)).toEqual([DONE_NOT_VERIFIED_1]);
  });
  pressInspect(page, "case-t");
  await showsLozenges(page, ["Confirmed conflict", "Jira: Done"]);
  expect(nextStepOf(page)).toEqual([["Next step:", "The work item is Done, but no passing check proves the fix. Update the artifact and revalidate."]]);
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "default"],
    ["Update artifact and revalidate", "primary"],
  ]);

  setBothClocks(page, "2026-12-12T03:03:00.000Z");
  await revalidatesWithTheFixedArtifact(page);
  await showsLozenges(page, ["Selected check passed", "Jira: Done"]);
  expect(nextStepOf(page)).toEqual([["Next step:", "No action needed."]]);
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "default"],
    ["Update artifact and revalidate", "default"],
  ]);
  expect(elementsOf(page.doc(), "Button").filter((button) => button.props.appearance === "primary")).toEqual([]);
});

// While the buttons of the panel wait, the row says why, in the place of the spinner of before.
// They wait for a write and the reading after it, and while a modal of the finding is open.
test("while the buttons of the panel wait, their row has a spinner and says that an action is under way", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  const reading = holdNext("getFinding");
  const checking = holdNext("runCheck");

  press(page, "Run check");
  await vi.waitFor(() => {
    expect(textsOf(panelOf(page), "Text")).toContain(WAITING);
  });
  expect(elementsOf(panelOf(page), "Spinner")).toHaveLength(1);
  expect(elementsOf(page.doc(), "Spinner")).toHaveLength(1);
  expect(elementsOf(panelOf(page), "Button").map((button) => button.props.isDisabled)).toEqual([true, true, true]);

  checking.release();
  await vi.waitFor(() => {
    expect(reading.hasItsCall()).toBe(true);
  });
  // The reading after the check is a part of the action.
  expect(textsOf(panelOf(page), "Text")).toContain(WAITING);
  expect(elementsOf(panelOf(page), "Spinner")).toHaveLength(1);

  reading.release();
  await showsVerdict(page, "Confirmed conflict");
  expect(textsOf(page.doc())).not.toContain(WAITING);
  expect(elementsOf(page.doc(), "Spinner")).toEqual([]);

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);
  expect(textsOf(panelOf(page), "Text")).toContain(WAITING);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(textsOf(page.doc())).not.toContain(WAITING);
  });
});

// What the resolver refuses of "Run check" and of "Create work item" is in the panel, below its
// buttons. The section of the work item then still says that there is none.
test("what the resolver refuses of Run check and of Create work item is shown in the panel, below its buttons", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNext("createIssue", new JiraError(400, "synthetic rejection"));

  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(errorsIn(panelOf(page))).toEqual([COULD_NOT_COMPLETE]);
  });
  await isEnabledOnScreen(page, CREATE);
  expect(typesIn(panelOf(page), ["Button", "SectionMessage"])).toEqual(["Button", "Button", "Button", "SectionMessage"]);
  expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  expect(workItemTextsOf(page)).toEqual(["No work item."]);

  // The fake Jira reads the list at every call: the user can no longer edit.
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS", "CREATE_ISSUES");
  press(page, "Run check");
  await vi.waitFor(() => {
    expect(errorsIn(panelOf(page))).toContain(NEEDS_ADMIN);
  });
  expect(errorsOf(page)).toEqual(errorsIn(panelOf(page)));
});

// With an open outcome the panel recommends none of its buttons, and "Check again" of the section
// is the primary one.
test("with a work item whose outcome is open, the panel says to check first, and Check again is the primary button", async () => {
  const page = openApp(ADMIN);
  await confirmsTheConflictOfCaseT(page);
  page.jira.failNextCreateAfterItStored(GATEWAY_TIMEOUT);

  pressOnScreen(page, CREATE);
  await vi.waitFor(() => {
    expect(warningsOf(page).map((warning) => warning.title)).toEqual([STATUS_UNKNOWN]);
  });

  expect(nextStepOf(page)).toEqual([["Next step:", "Check whether the work item was created before you try again."]]);
  expect(panelButtonsOf(page)).toEqual([
    ["Run check", "default"],
    ["Update artifact and revalidate", "default"],
  ]);
  expect(screenButtonOf(page, CHECK_AGAIN).props.appearance).toBe("primary");
  expect(screenButtonOf(page, CREATE_ANYWAY).props.appearance).not.toBe("primary");
  expect(elementsOf(page.doc(), "Button").filter((button) => button.props.appearance === "primary")).toHaveLength(1);
});

// The buttons have the conditions of before. A user who can neither edit nor create issues has the
// panel with its next step, and no button.
test("a user who can neither edit nor create issues has the panel without a button", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await loadsTheSample(page);
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS");

  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);

  expect(panelButtonsOf(page)).toEqual([]);
  expect(nextStepOf(page)).toEqual([["Next step:", RUN_THE_CHECK]]);
  expect(elementsOf(page.doc(), "Spinner")).toEqual([]);
  expect(workItemTextsOf(page)).toEqual(["No work item."]);
});

// The rule of a published profile, with its condition after the meaning. The engine words the
// condition.
test("the rule of a US Core claim says what its cardinality means, before its condition", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "order-d");
  await shows(page, ORDER_D_HEADING);

  const texts = textsOf(page.doc());
  expect(texts).toContain("US Core 3.1.1: 1..1 (required, exactly one)");
  expect(texts).toContain("US Core 6.1.0: 0..1 (optional, at most one); required when intent is one of: order, original-order, reflex-order, filler-order, instance-order (us-core-21)");
});

// The modal of a revalidation says what its field takes, below the field, and where the fixed
// artifact of the sample is.
test("the modal of a revalidation says below its field that the whole artifact is pasted, and where the one of the sample is", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");

  press(page, REVALIDATE_OPENER);
  await shows(page, REVALIDATE_LABEL);

  expect(textsOf(modalOf(page), "HelperMessage")).toEqual(["Paste the whole artifact as one FHIR resource in JSON. To try the sample, paste case-t.fixed.json from the README."]);
  expect(typesIn(modalOf(page), ["SectionMessage", "Label", "TextArea", "HelperMessage"])).toEqual(["SectionMessage", "Label", "TextArea", "HelperMessage"]);
});

// The page of an assessment opens Rovo Chat with the agent of this app. The bridge of @forge/bridge
// runs as it is, and the host answers its calls.

const ASK_THE_AGENT = "Ask the Assurance Agent";
const ROVO_DID_NOT_OPEN = "Rovo Chat could not open from this page. Open Rovo Chat from the top bar and choose ContextGuard Assurance Agent.";
// What Forge gives a jira:projectPage as its context, as far as the app reads it. The key is synthetic.
const CONTEXT_OF_DEMO = { extension: { type: "jira:projectPage", project: { id: "10000", key: "DEMO", type: "software" } } };
// The key and the name of the rovo:agent module of manifest.yml (tests/rovo/manifest.test.ts).
const AGENT_OF_THE_MANIFEST = { agentKey: "contextguard-assistant", agentName: "ContextGuard Assurance Agent" };
const QUESTION_FOR_DEMO = "Summarize the ContextGuard assessment for Jira project DEMO: which claims need action, and which work items are Done in Jira but not verified.";

function holdsTheImportButton(element: ForgeDoc): boolean {
  return element.type === "Inline" && element.children.some((child) => child.type === "Button" && ownText(child) === "Import your data");
}

// The buttons of the row that begins something for the whole assessment, each with its appearance.
function buttonsBesideTheImport(page: Page): [string | undefined, unknown][] {
  return elementsOf(page.doc())
    .filter(holdsTheImportButton)
    .flatMap((row) => row.children.filter((child) => child.type === "Button").map((button): [string | undefined, unknown] => [ownText(button), button.props.appearance]));
}

// What stands directly below that row, with its text.
function belowTheRowOfTheImport(page: Page): [string, string | undefined] | undefined {
  const parent = elementsOf(page.doc()).find((element) => element.children.some(holdsTheImportButton));
  const below = parent?.children.at(parent.children.findIndex(holdsTheImportButton) + 1);
  return below === undefined ? undefined : [below.type, ownText(below)];
}

// The button is there only where Rovo answers that it is enabled. The context is asked
// for after that answer, so a site without Rovo costs one call.
test("where Rovo is not enabled the page of an assessment has no button for the agent, and the Forge context is not asked for", async () => {
  const logged = vi.spyOn(console, "error");
  const page = openApp(ADMIN, undefined, { isEnabled: false, context: CONTEXT_OF_DEMO, opens: true });
  await loadsTheSample(page);
  await callsOfThisTurnAreSent();

  expect(page.asked).toEqual(["isRovoEnabled"]);
  expect(buttonsBesideTheImport(page)).toEqual([["Import your data", undefined]]);
  expect(logged).not.toHaveBeenCalled();
});

// The button is there only where the answer is true itself. A text counts as no answer, also the
// text "false", which is truthy.
test("when the host answers whether Rovo is enabled with the text \"false\", the page has no button for the agent and the Forge context is not asked for", async () => {
  const logged = vi.spyOn(console, "error");
  const page = openApp(ADMIN, undefined, { isEnabled: "false", context: CONTEXT_OF_DEMO, opens: true });
  await loadsTheSample(page);
  await vi.waitFor(() => {
    expect(page.asked).toContain("isRovoEnabled");
  });
  await callsOfThisTurnAreSent();
  await callsOfThisTurnAreSent();

  expect(page.asked).toEqual(["isRovoEnabled"]);
  expect(buttonsBesideTheImport(page)).toEqual([["Import your data", undefined]]);
  expect(logged).not.toHaveBeenCalled();
});

// Beside "Import your data", and with the default appearance.
test("where Rovo is enabled the page of an assessment has the button of the agent beside the one of the import, and it is no primary button", async () => {
  const page = openApp(ADMIN, undefined, { isEnabled: true, context: CONTEXT_OF_DEMO, opens: true });
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);

  expect(page.asked).toEqual(["isRovoEnabled", "getContext"]);
  expect(buttonsBesideTheImport(page)).toEqual([
    ["Import your data", undefined],
    [ASK_THE_AGENT, undefined],
  ]);
  expect(buttonOf(page, ASK_THE_AGENT).props.isDisabled).not.toBe(true);
  expect(textsOf(page.doc())).not.toContain(ROVO_DID_NOT_OPEN);
  // The page of an assessment alone has it: Settings does not.
  await showsSettings(page);
  expect(textsOf(page.doc(), "Button")).not.toContain(ASK_THE_AGENT);
});

// "false or rejected: not shown, without a message". What the bridge rejects with goes to
// the console, as for invoke.
test.each([
  { question: "whether Rovo is enabled", answers: (rejected: unknown): HostOfRovo => ({ isEnabled: rejected, context: CONTEXT_OF_DEMO }), asked: ["isRovoEnabled"] },
  { question: "for the Forge context", answers: (rejected: unknown): HostOfRovo => ({ isEnabled: true, context: rejected }), asked: ["isRovoEnabled", "getContext"] },
])("when the host rejects the question $question, the page has no button for the agent and no message", async ({ answers, asked }) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const reason = new Error("synthetic-rejection-marker");
  const page = openApp(ADMIN, undefined, answers(rejectingWith(reason)));
  await loadsTheSample(page);
  await vi.waitFor(() => {
    expect(logged).toHaveBeenCalledTimes(1);
  });

  expect(logged).toHaveBeenCalledWith("rovo.isEnabled or view.getContext was rejected:", reason);
  expect(page.asked).toEqual(asked);
  expect(buttonsBesideTheImport(page)).toEqual([["Import your data", undefined]]);
  expect(errorsOf(page)).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-rejection-marker");
});

// The key of the question is the one of the Forge context. Without it there is no
// question to ask, so there is no button.
test.each([
  { context: "no project", given: { extension: { type: "jira:projectPage" } } },
  { context: "a project whose key is an empty text", given: { extension: { type: "jira:projectPage", project: { id: "10000", key: "" } } } },
  { context: "a project whose key is no text", given: { extension: { type: "jira:projectPage", project: { id: "10000", key: 7 } } } },
  // The action of the agent refuses such a key.
  { context: "a project whose key is spaces only", given: { extension: { type: "jira:projectPage", project: { id: "10000", key: "   " } } } },
])("with $context in the Forge context the page has no button for the agent", async ({ given }) => {
  const logged = vi.spyOn(console, "error");
  const page = openApp(ADMIN, undefined, { isEnabled: true, context: given, opens: true });
  await loadsTheSample(page);
  await vi.waitFor(() => {
    expect(page.asked).toEqual(["isRovoEnabled", "getContext"]);
  });
  await callsOfThisTurnAreSent();

  expect(buttonsBesideTheImport(page)).toEqual([["Import your data", undefined]]);
  expect(logged).not.toHaveBeenCalled();
});

// The payload of rovo.open, word for word, and what the bridge hands to the page of Jira.
test("a press on the button opens Rovo Chat with the agent of this app and the question about the project of the Forge context", async () => {
  const opened = vi.spyOn(rovo, "open");
  const page = openApp(ADMIN, undefined, { isEnabled: true, context: CONTEXT_OF_DEMO, opens: true });
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);
  const invokedBefore = [...page.invoked];

  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(page.rovoChats).toHaveLength(1);
  });

  expect(opened.mock.calls).toStrictEqual([[{ type: "forge", ...AGENT_OF_THE_MANIFEST, prompt: QUESTION_FOR_DEMO }]]);
  expect(page.rovoChats).toStrictEqual([{ ...AGENT_OF_THE_MANIFEST, prompt: QUESTION_FOR_DEMO }]);
  await callsOfThisTurnAreSent();
  expect(textsOf(page.doc())).not.toContain(ROVO_DID_NOT_OPEN);
  // It is no call of the resolver.
  expect(page.invoked).toEqual(invokedBefore);
});

// The key is trimmed, so the question names the key alone.
test("spaces around the project key of the Forge context are left out of the question", async () => {
  const context = { extension: { type: "jira:projectPage", project: { id: "10000", key: "  DEMO " } } };
  const page = openApp(ADMIN, undefined, { isEnabled: true, context, opens: true });
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);

  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(page.rovoChats).toHaveLength(1);
  });

  expect(page.rovoChats).toStrictEqual([{ ...AGENT_OF_THE_MANIFEST, prompt: QUESTION_FOR_DEMO }]);
});

// It is no write, so it does not wait for the one write of the app.
test("the button of the agent does not wait for a write that is under way", async () => {
  const opened = vi.spyOn(rovo, "open");
  const page = openApp(ADMIN, undefined, { isEnabled: true, context: CONTEXT_OF_DEMO, opens: true });
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);
  const held = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(buttonOf(page, "Import your data").props.isDisabled).toBe(true);

  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(page.rovoChats).toHaveLength(1);
  });

  expect(opened).toHaveBeenCalledTimes(1);
  expect(buttonOf(page, "Import your data").props.isDisabled).toBe(true);
  held.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
});

// The bridge rejects rovo.open when the page of Jira answers false (out/rovo/open.js of
// @forge/bridge 7.5.0), and a call can be rejected by the host itself.
test.each([
  { answer: "answers that the chat did not open", opens: (): unknown => false, reason: (): unknown => expect.any(Error) },
  { answer: "rejects the call", opens: (): unknown => rejectingWith("synthetic-rejection-marker"), reason: (): unknown => "synthetic-rejection-marker" },
])("when the host $answer, the page says below the row of the button that Rovo Chat could not open", async ({ opens, reason }) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const rovoOfHost: HostOfRovo = { isEnabled: true, context: CONTEXT_OF_DEMO, opens: opens() };
  const page = openApp(ADMIN, undefined, rovoOfHost);
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);
  expect(belowTheRowOfTheImport(page)).not.toEqual(["Text", ROVO_DID_NOT_OPEN]);

  press(page, ASK_THE_AGENT);
  await shows(page, ROVO_DID_NOT_OPEN);

  expect(belowTheRowOfTheImport(page)).toEqual(["Text", ROVO_DID_NOT_OPEN]);
  expect(errorsOf(page)).toEqual([]);
  expect(logged).toHaveBeenCalledWith("rovo.open was rejected:", reason());
  expect(JSON.stringify(page.doc())).not.toContain("synthetic-rejection-marker");
  // The button stays, and a chat that opens takes the text away.
  rovoOfHost.opens = true;
  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(textsOf(page.doc())).not.toContain(ROVO_DID_NOT_OPEN);
  });
  expect(page.rovoChats).toHaveLength(2);
});

// A press that arrives while the host has not answered the rovo.open before it is ignored, so two
// quick presses open one chat. When the host has answered, whatever it answered, the button opens
// the chat again.
test.each([
  { answer: "that the chat opened", answerOfHost: true, showsThatItFailed: false },
  { answer: "that the chat did not open", answerOfHost: false, showsThatItFailed: true },
])("two quick presses on the button call rovo.open once, and after the host answered $answer the next press calls it again", async ({ answerOfHost, showsThatItFailed }) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const opened = vi.spyOn(rovo, "open");
  let answerTheFirst = (answer: unknown): void => {
    throw new Error(`no openRovo is held for ${String(answer)}`);
  };
  const rovoOfHost: HostOfRovo = {
    isEnabled: true,
    context: CONTEXT_OF_DEMO,
    opens: new Promise((resolve) => {
      answerTheFirst = resolve;
    }),
  };
  const page = openApp(ADMIN, undefined, rovoOfHost);
  await loadsTheSample(page);
  await shows(page, ASK_THE_AGENT);

  press(page, ASK_THE_AGENT);
  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(page.rovoChats).toHaveLength(1);
  });
  await callsOfThisTurnAreSent();
  // A press of a later turn, while the first is still not answered, is ignored as well.
  press(page, ASK_THE_AGENT);
  await callsOfThisTurnAreSent();
  expect(opened).toHaveBeenCalledTimes(1);
  expect(page.rovoChats).toStrictEqual([{ ...AGENT_OF_THE_MANIFEST, prompt: QUESTION_FOR_DEMO }]);

  // The app has taken the answer when the promise of the first rovo.open is settled.
  const first: unknown = opened.mock.results.at(0)?.value;
  rovoOfHost.opens = true;
  answerTheFirst(answerOfHost);
  await Promise.allSettled([first]);
  await vi.waitFor(() => {
    expect(textsOf(page.doc()).includes(ROVO_DID_NOT_OPEN)).toBe(showsThatItFailed);
  });

  press(page, ASK_THE_AGENT);
  await vi.waitFor(() => {
    expect(page.rovoChats).toHaveLength(2);
  });
  expect(opened).toHaveBeenCalledTimes(2);
});


// The content of Onboarding has the width of the panel of a decision, so that its lines stay short
// on a wide page.
test("Onboarding keeps its content in a box that is at most 760px wide", async () => {
  const page = openApp(ADMIN);
  await shows(page, ONBOARDING_HEADING);

  const doc = page.doc();
  const boxes = elementsOf(doc, "Box");
  expect(boxes.map((box) => box.props.xcss)).toEqual([{ maxWidth: "760px" }, CARD_STYLE, CARD_STYLE, CARD_STYLE]);
  const box = boxes.at(0) ?? doc;
  expect(textsOf(box, "Heading")).toEqual(ONBOARDING_HEADINGS);
  expect(elementsOf(box, "List")).toHaveLength(1);
  expect(elementsOf(box, "SectionMessage")).toHaveLength(1);
  // The two buttons of the app are above the screen, outside its box.
  expect(textsOf(box, "Button")).toEqual([LOAD_SAMPLE, "Import your data", "Set up the CI gate"]);
});

// A finding is of an assessment, so the button of the assessments says where the user is.
test("the button Assessments is the selected one on the screen of a finding, as on the page of its assessment", async () => {
  const page = openApp(ADMIN);
  const selected = (): unknown[] => ["Assessments", "Settings"].map((name) => buttonOf(page, name).props.isSelected);
  await loadsTheSample(page);
  expect(selected()).toEqual([true, false]);

  pressInspect(page, "case-t");
  await shows(page, CASE_T_HEADING);
  expect(selected()).toEqual([true, false]);

  press(page, "Settings");
  await shows(page, "What ContextGuard checks");
  expect(selected()).toEqual([false, true]);
});

// The cell of the claim in the row of an artifact, which is the second cell of that row.
function claimCellOf(page: Page, artifactName: string): ForgeDoc {
  for (const row of elementsOf(page.doc(), "Row")) {
    const cells = elementsOf(row, "Cell");
    const [artifact, claim] = [cells.at(0), cells.at(1)];
    if (artifact !== undefined && claim !== undefined && everyText(artifact) === artifactName) {
      return claim;
    }
  }
  throw new Error(`there is no row of ${artifactName}`);
}

function textLinesOf(element: ForgeDoc): unknown[] {
  return elementsOf(element, "Text").map((text) => ({ text: ownText(text), size: text.props.size, color: text.props.color }));
}

// The name is for the reader, and the path stays for the one who looks the rule up. The path of the
// cell still breaks after its dots.
test("the cell of a claim that has a name shows the name, and below it the path, small and subtle, with its zero-width spaces", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  expect(textLinesOf(claimCellOf(page, "case-t"))).toEqual([
    { text: "Dosage instructions", size: undefined, color: undefined },
    { text: "MedicationRequest.\u200BdosageInstruction", size: "small", color: "color.text.subtle" },
  ]);
  expect(textLinesOf(claimCellOf(page, "order-d"))).toEqual([
    { text: "Who requested the medication", size: undefined, color: undefined },
    { text: "MedicationRequest.\u200Brequester", size: "small", color: "color.text.subtle" },
  ]);
  // The cell has no text beside these two lines.
  expect(ownText(claimCellOf(page, "case-t"))).toBeUndefined();
});

// MedicationRequest.intent has no name. This holds what the cell showed before the names.
test("the cell of a claim that has no name shows its path alone", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await importFromThePage(page, unsupportedClaimBundle());
  await opens(page, "Synthetic unsupported claim");

  const cell = claimCellOf(page, "x");
  expect(ownText(cell)).toBe("MedicationRequest.\u200Bintent");
  expect(elementsOf(cell, "Text")).toEqual([]);
});

// This holds the heading of before the names, "<elementId> in <artifactName>".
test("the panel of a finding whose claim has no name has the path in its heading, and no line of the path below it", async () => {
  const page = openApp(ADMIN);
  await inspectsTheUnsupportedClaim(page);

  const panel = panelOf(page);
  expect(elementsOf(panel, "Heading").map((heading) => [heading.props.size, ownText(heading)])).toEqual([["medium", "MedicationRequest.intent in x"]]);
  expect(elementsOf(panel, "Text").filter((text) => text.props.size === "small")).toEqual([]);
  expect(textsOf(panel, "Text")).not.toContain("MedicationRequest.intent");
});

// The section of the CI gate in Settings, with its approved copy.
const CI_GATE_INTRO =
  "Let a CI pipeline ask ContextGuard whether a release can go ahead. The build passes only when no finding needs action or context. A pipeline can also send a changed artifact, which ContextGuard checks before it answers.";
const REVOKE_QUESTION = "Pipelines that use this token will fail until you create a new one.";
// The line of a token whose create stopped after its first write.
const NOT_STORED_COMPLETELY = "The last token was not stored completely. Revoke it before you create a new one.";
// The line of a record of the token that this version does not write.
const NOT_READABLE = "The stored token could not be read. Revoke it before you create a new one.";
// The first token that tests/helpers/ci-deps.ts draws.
const FIRST_CI_TOKEN = `cg1_${"1".padStart(43, "0")}`;
const SECOND_CI_TOKEN = `cg1_${"2".padStart(43, "0")}`;

// The label of the sample in the Select of the assessments, which the section takes too.
const SAMPLE_LABEL = `Meridian sample migration · ${shownTime("2026-12-12T03:00:00.000Z")}`;

const ReadingOfAnAssessmentSchema = z.looseObject({ functionKey: z.literal("getAssessment"), payload: z.strictObject({ assessmentId: z.string() }) });

// The sample is loaded from Onboarding, and the page of the assessment reads it by its id.
async function idOfTheLoadedSample(page: Page): Promise<string> {
  const sent = sentFromNowOn();
  press(page, LOAD_SAMPLE);
  await showsSummary(page, SAMPLE_SUMMARY);
  const reading = sent.flatMap((call) => {
    const parsed = ReadingOfAnAssessmentSchema.safeParse(call);
    return parsed.success ? [parsed.data.payload.assessmentId] : [];
  });
  expect(reading).toHaveLength(1);
  return reading.at(0) ?? "";
}

// The assessments of the active generation, each with the label of the Select of the assessments
// and its id, which a pipeline names in its query.
test("an admin sees the URL of the gate, that there is no token, Create token, and every assessment with its id", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const sampleId = await idOfTheLoadedSample(page);

  await showsSettings(page);

  await shows(page, "No token.");
  expect(textsOf(page.doc(), "Text")).toEqual(expect.arrayContaining([CI_GATE_INTRO, "No token.", CHOOSE_AN_ID, SAMPLE_LABEL]));
  expect(textsOf(page.doc(), "Text")).not.toContain("Ask a project admin to create a token.");
  expect(textsOf(page.doc(), "Text")).not.toContain(NO_ASSESSMENT_YET);
  expect(textsOf(page.doc(), "ListItem")).toEqual(SECRETS_OF_AN_ADMIN);
  expect(textsOf(page.doc(), "Code")).toEqual([SYNTHETIC_GATE_URL, sampleId]);
  expect(buttonOf(page, "Create token").props.appearance).toBe("primary");
  expect(textsOf(page.doc(), "Button")).not.toContain("Revoke token");
});

test("Create token shows the token once, Done takes it away, and the section then says since when a token is active", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  const sent = sentFromNowOn();

  press(page, "Create token");

  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Copy the token now"]);
  });
  expect(sent.at(0)).toEqual({ functionKey: "createCiToken", payload: {} });
  const modal = modalOf(page);
  expect(elementsOf(modal, "SectionMessage").map((message) => [message.props.appearance, textsOf(message, "Text")])).toEqual([["warning", ["ContextGuard shows this token only once."]]]);
  expect(textsOf(modal, "Code")).toEqual([FIRST_CI_TOKEN]);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Done"]]);

  pressIn(modalOf(page), "Done");

  await shows(page, `Token active since ${shownTime("2026-12-12T03:00:00.000Z")}`);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(JSON.stringify(page.doc())).not.toContain(FIRST_CI_TOKEN);
  expect(buttonOf(page, "Revoke token").props.appearance).toBeUndefined();
  expect(textsOf(page.doc(), "Button")).not.toContain("Create token");
});

test("Revoke token asks first, Cancel keeps the token, and a confirmed revocation leaves no token", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  press(page, "Create token");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Copy the token now"]);
  });
  pressIn(modalOf(page), "Done");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Button")).toContain("Revoke token");
  });

  press(page, "Revoke token");
  await shows(page, REVOKE_QUESTION);
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Revoke token"]);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", "Revoke token"]]);
  pressIn(modalOf(page), "Cancel");
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });
  expect(page.invoked).not.toContain("revokeCiToken");

  press(page, "Revoke token");
  await shows(page, REVOKE_QUESTION);
  const sent = sentFromNowOn();
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Revoke token");

  await shows(page, "No token.");
  expect(sent.at(0)).toEqual({ functionKey: "revokeCiToken", payload: { confirm: true } });
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  expect(buttonOf(page, "Create token").props.isDisabled).not.toBe(true);
});

// The URL of the gate is for those who may manage the token.
test("a user who cannot administer the project sees whether there is a token, is told to ask a project admin, who can copy the URL here, and sees the assessments without the URL and without a button of the token", async () => {
  const permissions: Permission[] = [...ADMIN];
  const page = openApp(permissions);
  await shows(page, "Import your data");
  const sampleId = await idOfTheLoadedSample(page);
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS");

  await showsSettings(page);

  await shows(page, "No token.");
  expect(textsOf(page.doc(), "Text")).toContain("Ask a project admin to create a token.");
  expect(textsOf(page.doc(), "ListItem")).toEqual(["CONTEXTGUARD_GATE_URL: the gate URL, which a project admin can copy here.", "CONTEXTGUARD_TOKEN: the token from step 1."]);
  expect(textsOf(page.doc(), "Text")).toContain(SAMPLE_LABEL);
  expect(textsOf(page.doc(), "Code")).toEqual([sampleId]);
  expect(textsOf(page.doc(), "Button").filter((text) => text.includes("token"))).toEqual([]);
});

// A create that stops after its first write leaves a token that is not active. The section says so
// and offers its revocation, and after it Create token.
test("a token whose create stopped after its first write is shown as not stored completely, with Revoke token, and revoking it offers Create token", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  page.failNextSet((key) => key.startsWith("v1:ci:token:"));

  press(page, "Create token");

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  await shows(page, NOT_STORED_COMPLETELY);
  expect(textsOf(page.doc(), "Button").filter((text) => text.includes("token"))).toEqual(["Revoke token"]);
  expect(textsOf(page.doc(), "Text").filter((text) => text.startsWith("Token active"))).toEqual([]);

  press(page, "Revoke token");
  await shows(page, REVOKE_QUESTION);
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Revoke token");

  await shows(page, "No token.");
  expect(buttonOf(page, "Create token").props.isDisabled).not.toBe(true);
});

// A reset leaves the records of the token, so an unreadable one is not shown with the text that
// names the reset. An admin revokes it.
test("an unreadable record of the token is shown as such, with Revoke token, and revoking it offers Create token", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await page.kv.set("v1:ci:project:10000", { tokenHash: 7 });

  await showsSettings(page);

  await shows(page, NOT_READABLE);
  expect(errorsOf(page)).toEqual([]);
  expect(textsOf(page.doc(), "Button").filter((text) => text.includes("token"))).toEqual(["Revoke token"]);
  press(page, "Revoke token");
  await shows(page, REVOKE_QUESTION);
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Revoke token");

  await shows(page, "No token.");
  expect(buttonOf(page, "Create token").props.isDisabled).not.toBe(true);
});

// The token is shown once, in its modal. As with the other modals, each opening of it is a session:
// Done or Esc of the modal of an earlier token, handed over late, leaves the modal that shows the
// next token open.
test.each(["Done", "Esc"])("%s of the modal of an earlier token leaves the modal of the next token open", async (which) => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  press(page, "Create token");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Code")).toContain(FIRST_CI_TOKEN);
  });
  const late = which === "Done" ? propFunctionOf(buttonOf(page, "Done"), "onClick") : propFunctionOf(modalOf(page), "onClose");
  press(page, "Done");
  await shows(page, "Revoke token");
  press(page, "Revoke token");
  await shows(page, REVOKE_QUESTION);
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Revoke token");
  await shows(page, "No token.");
  press(page, "Create token");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Code")).toContain(SECOND_CI_TOKEN);
  });

  late();
  await callsOfThisTurnAreSent();
  await callsOfThisTurnAreSent();

  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Copy the token now"]);
  expect(textsOf(page.doc(), "Code")).toContain(SECOND_CI_TOKEN);
});

// A reset whose answer is lost may have deleted the assessments, so the section reads them again
// when the write ends, and shows no id that a pipeline can no longer name.
test("the assessments of the CI gate are read again after a reset whose answer is lost", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const sampleId = await idOfTheLoadedSample(page);
  await showsSettings(page);
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Code")).toContain(sampleId);
  });
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const resetting = holdNextAndLoseItsAnswer("resetDemo");
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Reset demo data");
  await vi.waitFor(() => {
    expect(resetting.hasItsCall()).toBe(true);
  });

  await resetting.lose();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  });
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Code")).not.toContain(sampleId);
  });
  expect(page.invoked.slice(page.invoked.lastIndexOf("resetDemo"))).toContain("listAssessments");
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("resetDemo"), expect.any(Error));
});

// As for the token, a list that was read before the end of a dataset write may name assessments
// that are gone. From the end of the write until the reading after it has come, the section shows
// no id.
test("the assessments of the CI gate that were read before a reset whose answer is lost are not shown while they are read again", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  const sampleId = await idOfTheLoadedSample(page);
  await showsSettings(page);
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Code")).toContain(sampleId);
  });
  press(page, "Reset demo data");
  await shows(page, RESET_QUESTION);
  const resetting = holdNextAndLoseItsAnswer("resetDemo");
  pressIn(elementsOf(page.doc(), "ModalFooter")[0] ?? modalOf(page), "Reset demo data");
  await vi.waitFor(() => {
    expect(resetting.hasItsCall()).toBe(true);
  });
  const listing = holdNext("listAssessments");

  await resetting.lose();

  await vi.waitFor(() => {
    expect(listing.hasItsCall()).toBe(true);
  });
  expect(errorsOf(page)).toEqual([COULD_NOT_COMPLETE]);
  expect(textsOf(page.doc(), "Code")).not.toContain(sampleId);
  listing.release();
  await callsOfThisTurnAreSent();
  expect(textsOf(page.doc(), "Code")).not.toContain(sampleId);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining("resetDemo"), expect.any(Error));
});

// A token write is the one write of the app while it is under way.
test("while a token is being created the other writes of the app wait, and so does the button of the token", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  const held = holdNext("createCiToken");

  press(page, "Create token");

  await vi.waitFor(() => {
    expect(held.hasItsCall()).toBe(true);
  });
  await vi.waitFor(() => {
    expect(buttonOf(page, "Reset demo data").props.isDisabled).toBe(true);
  });
  expect(buttonOf(page, "Create token").props.isDisabled).toBe(true);
  held.release();
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Copy the token now"]);
  });
  expect(buttonOf(page, "Reset demo data").props.isDisabled).not.toBe(true);
});

// What the resolver refuses is shown in the section, and the state of the token is read again
// before a button of the token is offered.
test("a create that the resolver refuses shows its text in the section, and the section is read again", async () => {
  const permissions: Permission[] = [...ADMIN];
  const page = openApp(permissions);
  await shows(page, "Import your data");
  await showsSettings(page);
  await shows(page, "No token.");
  permissions.splice(0, permissions.length, "BROWSE_PROJECTS");

  press(page, "Create token");

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  });
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Button").filter((text) => text.includes("token"))).toEqual([]);
  });
  expect(textsOf(page.doc(), "Code")).toEqual([]);
  expect(page.invoked.slice(-2)).toEqual(["createCiToken", "getCiGate"]);
});

// The border of a card: a step of Onboarding and a card of the summary of an assessment.
const CARD_STYLE = { borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.large", padding: "space.150" };

const TERMS_USED = [
  "Artifact: one output of your integration, such as one MedicationRequest that it sends.",
  "Claim: one rule of the specification that an artifact must meet, such as who requested the medication.",
  "Evidence: a recorded check of one artifact revision against one rule.",
  "Finding: one claim on one artifact, with its verdict and the next step.",
];

// A step is a box with its heading, its text and its button, so a new user reads what to do first.
test("Onboarding has three steps in boxes, each with its heading, its text and its button, and then the terms it uses", async () => {
  const page = openApp(ADMIN);
  await shows(page, ONBOARDING_HEADING);

  const doc = page.doc();
  expect(elementsOf(doc, "Heading").map((heading) => [heading.props.size, ownText(heading)])).toEqual([
    ["large", ONBOARDING_HEADING],
    ["small", "Get started in three steps"],
    ["xsmall", "1. Try the sample"],
    ["xsmall", "2. Check your own MedicationRequest"],
    ["xsmall", "3. Gate your releases"],
    ["small", "Terms used"],
  ]);
  const steps = elementsOf(doc, "Box").slice(1);
  expect(steps.map((step) => step.props.xcss)).toEqual([CARD_STYLE, CARD_STYLE, CARD_STYLE]);
  expect(steps.map((step) => [textsOf(step, "Heading"), textsOf(step, "Text"), textsOf(step, "Button")])).toEqual([
    [
      ["1. Try the sample"],
      ["Load a synthetic migration with seven MedicationRequest artifacts. Together they show five different verdicts."],
      [LOAD_SAMPLE],
    ],
    [
      ["2. Check your own MedicationRequest"],
      ["Paste resources from your test system, a Synthea export, or an official HL7 example. ContextGuard checks them against US Core 6.1.0 right away."],
      ["Import your data"],
    ],
    [["3. Gate your releases"], ["Give your CI pipeline a token. A build passes only when no finding needs action or context."], ["Set up the CI gate"]],
  ]);
  expect(elementsOf(doc, "List").map((list) => list.props.type)).toEqual(["unordered"]);
  expect(textsOf(doc, "ListItem")).toEqual(TERMS_USED);
  expect(textsOf(doc, "Text").at(0)).toBe(
    "When a FHIR specification changes, ContextGuard shows which recorded evidence still holds, which claims need a new check, and which are in conflict. Only a passing check resolves a finding; moving its Jira work item to Done doesn't.",
  );
  expect(textsOf(doc, "Text").at(-1)).toBe(
    "The sample is synthetic. Specifications are published HL7 US Core profiles, plus one synthetic specification that is marked as such.",
  );
  expect(typesIn(doc, ["Heading", "List", "SectionMessage"])).toEqual(["Heading", "Heading", "Heading", "Heading", "Heading", "Heading", "List", "SectionMessage"]);
});

test("Set up the CI gate opens Settings, and Import your data opens its modal", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, "Cancel");
  await hasNoModal(page);

  press(page, "Set up the CI gate");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
});

// The button only shows another screen, so it does not wait for the write that is under way.
test("Set up the CI gate stays enabled while the sample is loaded", async () => {
  const page = openApp(ADMIN);
  await shows(page, ONBOARDING_HEADING);
  const loading = holdNext("loadSample");
  press(page, LOAD_SAMPLE);
  await vi.waitFor(() => {
    expect(loading.hasItsCall()).toBe(true);
  });
  expect(buttonOf(page, LOAD_SAMPLE).props.isDisabled).toBe(true);
  expect(buttonOf(page, "Set up the CI gate").props.isDisabled).not.toBe(true);
  expect(elementsOf(page.doc(), "Spinner").map((spinner) => spinner.props.label)).toEqual(["Loading"]);
  loading.release();
  await showsSummary(page, SAMPLE_SUMMARY);
});

function sectionMessagesTitled(page: Page, start: string): ForgeDoc[] {
  return elementsOf(page.doc(), "SectionMessage").filter((message) => typeof message.props.title === "string" && message.props.title.startsWith(start));
}

function placeOf(page: Page, found: (element: ForgeDoc) => boolean): number {
  return elementsOf(page.doc()).findIndex(found);
}

const SAMPLE_GATE = "Blocked by: Confirmed conflict, Revalidation required, Insufficient context. Resolve the findings below, then ask the gate again.";

// What the CI gate would answer, under the specification and above the cards.
test("the page of the sample says that its release gate is blocked, and by which verdicts in the order of the gate", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  const gate = sectionMessagesTitled(page, "Release gate");
  expect(gate.map((message) => [message.props.appearance, message.props.title, everyText(message)])).toEqual([["warning", "Release gate: blocked", SAMPLE_GATE]]);
  const specLine = placeOf(page, (element) => ownText(element) === "US Core 3.1.1 → 6.1.0");
  const gateMessage = placeOf(page, (element) => element.type === "SectionMessage" && element.props.title === "Release gate: blocked");
  const firstCard = placeOf(page, (element) => element.type === "Box");
  expect(specLine).toBeGreaterThan(-1);
  expect(specLine).toBeLessThan(gateMessage);
  expect(gateMessage).toBeLessThan(firstCard);
});

test("the table says why each verdict holds and what to do next, and Show leaves the findings of one group", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  expect(headOf(page)).toEqual(["Artifact", "Claim", "Verdict", "Why", "Next step", "Work item", ""]);
  expect(rowsOf(page).find((cells) => cells.at(0) === "order-d")?.at(4)).toBe("Update the artifact with the fix, then revalidate.");
  expect(rowsOf(page).find((cells) => cells.at(0) === "case-t")?.at(4)).toBe("Run the selected check to see whether the evidence still holds.");
  expect(rowsOf(page).find((cells) => cells.at(0) === "plan-c")?.at(4)).toBe("No action needed.");

  expect(textsOf(page.doc(), "Label")).toEqual(["Show"]);
  expect(OptionsSchema.parse(selectOf(page, "finding-filter").props.options).map((option) => option.label)).toEqual(["All findings", "Needs action", "Needs context"]);
  choose(page, "finding-filter", "Needs context");
  await vi.waitFor(() => {
    expect(rowsOf(page).map((cells) => cells.slice(0, 3))).toEqual([["integration-f", REQUESTER_CELL, "Insufficient context"]]);
  });
  expect(textsOf(page.doc())).not.toContain("No findings match this filter.");
});

test("what changed in the specification comes after the table, with what ContextGuard evaluates", async () => {
  const page = openApp(ADMIN);
  await loadsTheSample(page);

  expect(textsOf(page.doc(), "Heading")).toEqual(["Meridian sample migration", "What changed in the specification"]);
  const table = placeOf(page, (element) => element.type === "DynamicTable");
  const heading = placeOf(page, (element) => element.type === "Heading" && ownText(element) === "What changed in the specification");
  expect(table).toBeGreaterThan(-1);
  expect(table).toBeLessThan(heading);
  const explanation = elementsOf(page.doc(), "Text").find(
    (text) => ownText(text) === "ContextGuard compared the two versions. It evaluates only the supported changes; the others are listed so you can review them.",
  );
  expect(explanation?.props.color).toBe("color.text.subtle");
});

// A finding that the gate passes is "Evidence still valid", so the import of the coded Axid order
// against 6.1.0 passes, and it leaves no finding that needs action.
test("an imported Axid order that passes 6.1.0 passes the release gate, and a filter that leaves no row says so", async () => {
  const page = openApp(ADMIN);
  await opensTheResourcesTab(page);
  press(page, AXID_EXAMPLE);
  await shows(page, "Ready to import 1 MedicationRequest resource.");
  press(page, IMPORT_AND_CHECK);
  await opensItsAssessmentWith(page, "Selected check passed");

  expect(sectionMessagesTitled(page, "Release gate").map((message) => [message.props.appearance, message.props.title, everyText(message)])).toEqual([
    ["success", "Release gate: passes", "No finding needs action or context. A CI pipeline that asks the gate for this assessment gets a pass."],
  ]);

  choose(page, "finding-filter", "Needs action");
  await vi.waitFor(() => {
    expect(rowsOf(page)).toEqual([]);
  });
  expect(textsOf(page.doc())).toContain("No findings match this filter.");
});

const GATE_TOKEN = `cg1_${"S".repeat(43)}`;

// The scenario of the CI gate's test. An import writes the findings before the assessment, so no
// write of the app leaves a mapping without its finding. This takes the finding of release-order,
// which is to revalidate, out of the storage. The page then shows stable-order alone, whose
// evidence is still valid, and the CI gate refuses the assessment, so the page doesn't say that
// the gate passes.
test("an assessment that names a finding which can't be read says that its release gate is unavailable, where the CI gate refuses it", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await importFromThePage(page, JSON.stringify(PIPELINE_DEMO));
  await opens(page, "Pipeline demo");
  expect(sectionMessagesTitled(page, "Release gate").map((message) => message.props.title)).toEqual(["Release gate: blocked"]);

  const assessment = (await (await openKvsRepository(page.kv, "10000", seqGen())).listAssessments()).at(0);
  const releaseOrder = assessment?.mappings.find((candidate) => candidate.artifactName === "release-order")?.findingId ?? "";
  const keys = [...page.store.keys()].filter((key) => key.includes(`:${KEYS.finding(releaseOrder)}:`));
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    page.store.delete(key);
  }
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  press(page, "Assessments");
  await opens(page, "Pipeline demo");

  expect(rowsOf(page).map((cells) => cells.slice(0, 3))).toEqual([["stable-order", DOSAGE_CELL, "Evidence retained"]]);
  expect(sectionMessagesTitled(page, "Release gate").map((message) => [message.props.appearance, message.props.title, everyText(message)])).toEqual([
    [
      "error",
      "Release gate: unavailable",
      "Some findings of this assessment couldn't be read, so the gate can't be evaluated. A project admin can reset the demo data in Settings.",
    ],
  ]);
  await createToken(page.kv, "10000", GATE_TOKEN, "2026-12-12T03:00:00.000Z");
  const gateRequest = { method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${GATE_TOKEN}`] }, queryParameters: { assessmentId: [assessment?.id ?? ""] } };
  expect(await answerGate({ kv: page.kv, now: () => "2026-12-12T03:00:00.000Z", log: () => undefined }, gateRequest)).toEqual({ outputKey: "stored-data-unreadable" });
});

const OF_THE_PAGE = { accountId: "synthetic-account-1" };

// The finding of each artifact of the project's one assessment, by the artifact's name.
async function findingsOfTheOneAssessment(page: Page): Promise<{ assessmentId: string; findingOf: (artifactName: string) => string }> {
  const assessment = (await (await openKvsRepository(page.kv, "10000", seqGen())).listAssessments()).at(0);
  return {
    assessmentId: assessment?.id ?? "",
    findingOf: (artifactName) => assessment?.mappings.find((candidate) => candidate.artifactName === artifactName)?.findingId ?? "",
  };
}

// Settings and back, so the page of the assessment is read again.
async function readsThePageAgain(page: Page, name: string): Promise<void> {
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  press(page, "Assessments");
  await opens(page, name);
}

// The scenario of the CI gate's test, on the page. stable-order has evidence that it is retained,
// and release-order the fixed artifact without evidence. While the page reads the assessment,
// another user replaces stable-order with an artifact in conflict, and a check of release-order
// passes. The assessment went from fail-r to fail-cr to fail-c and never passed. The page reads
// again, as the CI gate does, and its gate is the one of the assessment after both writes.
test("a page read while stable-order was replaced and release-order passed its check shows the gate of the assessment after both, as the CI gate answers", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await importFromThePage(page, JSON.stringify(demoWith({ releaseOrder: RELEASE_ORDER_FIXED, seedsOf: ["stable-order"] })));
  await opens(page, "Pipeline demo");
  expect(sectionMessagesTitled(page, "Release gate").map((message) => message.props.title)).toEqual(["Release gate: blocked"]);
  const { assessmentId, findingOf } = await findingsOfTheOneAssessment(page);
  page.readsThrough((storage) =>
    kvThatWritesBetweenTheEvidenceReads(storage, assessmentId, async () => {
      const app = { repo: await openKvsRepository(storage, "10000", seqGen()), now: () => "2026-12-12T03:00:00.000Z" };
      await runCheck(app, findingOf("stable-order"), OF_THE_PAGE, STABLE_ORDER_IN_CONFLICT);
      await runCheck(app, findingOf("release-order"), OF_THE_PAGE);
    }),
  );

  await readsThePageAgain(page, "Pipeline demo");

  expect(sectionMessagesTitled(page, "Release gate").map((message) => [message.props.appearance, message.props.title, everyText(message)])).toEqual([
    ["warning", "Release gate: blocked", "Blocked by: Confirmed conflict. Resolve the findings below, then ask the gate again."],
  ]);
  await createToken(page.kv, "10000", GATE_TOKEN, "2026-12-12T03:00:00.000Z");
  const gateRequest = { method: "GET", body: "", path: "/", headers: { authorization: [`Bearer ${GATE_TOKEN}`] }, queryParameters: { assessmentId: [assessmentId] } };
  expect(await answerGate({ kv: page.kv, now: () => "2026-12-12T03:00:00.000Z", log: () => undefined }, gateRequest)).toEqual({ outputKey: "gate-fail-c" });
});

// The assessment moves during each of the page's three reads, as in the CI gate's test: each read
// of the free slot after the one seed of release-order checks stable-order with another artifact in
// conflict. The page shows what its last read found, and says that the gate can't be evaluated.
test("a page whose assessment moves during each of three reads shows its last read, with a release gate that is unavailable", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import your data");
  await importFromThePage(page, JSON.stringify(PIPELINE_DEMO));
  await opens(page, "Pipeline demo");
  const { assessmentId, findingOf } = await findingsOfTheOneAssessment(page);
  let moves = 0;
  page.readsThrough((storage) => ({
    async get(key) {
      if (key.endsWith(`:log:evidence:${assessmentId}:release-order:2`)) {
        moves += 1;
        const another = { ...STABLE_ORDER_IN_CONFLICT, medicationCodeableConcept: { text: `Synthetic drug ${String(moves)}` } };
        await runCheck({ repo: await openKvsRepository(storage, "10000", seqGen()), now: () => "2026-12-12T03:00:00.000Z" }, findingOf("stable-order"), OF_THE_PAGE, another);
      }
      return storage.get(key);
    },
    set: (key, value, opts) => storage.set(key, value, opts),
    delete: (key) => storage.delete(key),
  }));

  await readsThePageAgain(page, "Pipeline demo");

  await vi.waitFor(() => {
    expect(sectionMessagesTitled(page, "Release gate").map((message) => [message.props.appearance, message.props.title, everyText(message)])).toEqual([
      ["error", "Release gate: unavailable", "The assessment changed while it was read, so the gate can't be evaluated. Refresh to try again."],
    ]);
  });
  expect(moves).toBe(6);
  expect(rowsOf(page).map((cells) => cells.slice(0, 3))).toEqual([
    ["stable-order", DOSAGE_CELL, "Confirmed conflict"],
    ["release-order", DOSAGE_CELL, "Revalidation required"],
  ]);
});

const NO_ASSESSMENT_YET = "Load the sample or import your data first. Each assessment then appears here with its id.";
// Step 3 asks for one of the ids that it lists, so it asks only when it lists one.
const CHOOSE_AN_ID = "Set the repository variable CONTEXTGUARD_ASSESSMENT_ID to one of these assessment ids, then add this workflow under .github/workflows/.";
const SECRETS_OF_AN_ADMIN = ["CONTEXTGUARD_GATE_URL: the gate URL below.", "CONTEXTGUARD_TOKEN: the token from step 1."];

// The texts of a project that has no assessment yet. Step 3 lists no id, so it asks for none.
const CI_STEP_TEXTS = [
  "Let a CI pipeline ask ContextGuard whether a release can go ahead. The build passes only when no finding needs action or context. A pipeline can also send a changed artifact, which ContextGuard checks before it answers.",
  "No token.",
  "ContextGuard shows a token once. Store it as a secret in your CI system.",
  "Treat both as secrets. Don't paste them into chats, files, or screenshots.",
  NO_ASSESSMENT_YET,
  "Exit 0: the gate passes. Exit 1: it's blocked, and the answer names the verdicts that block it. Exit 2: ContextGuard couldn't evaluate it.",
  "To send a changed artifact from the pipeline, use the second example workflow in the repository.",
];

const WHAT_IS_CHECKED = [
  "Who requested the medication — MedicationRequest.requester, US Core MedicationRequest",
  "Dosage instructions — MedicationRequest.dosageInstruction, the synthetic sample profile",
  "us-core-21: MedicationRequest.requester is required when intent is order, original-order, reflex-order, filler-order or instance-order (exact published expression).",
  "ContextGuard doesn't evaluate slicing, choice elements, terminology bindings, Must Support, or general FHIRPath. It doesn't establish US Core or FHIR conformance.",
];

// The CI gate is what an admin comes to Settings for, so it is first, in the order of its setup.
test("Settings shows the CI gate in three steps with the workflow, then what ContextGuard checks, the versions and Reset demo data", async () => {
  const page = openApp(ADMIN);
  await showsSettings(page);
  await shows(page, "Reset demo data starts a fresh dataset for this project. Jira work items stay.");
  await shows(page, NO_ASSESSMENT_YET);

  const doc = page.doc();
  expect(elementsOf(doc, "Heading").map((heading) => [heading.props.size, ownText(heading)])).toEqual([
    ["medium", "Settings"],
    ["small", "CI gate"],
    ["xsmall", "1. Create a token"],
    ["xsmall", "2. Add two secrets"],
    ["xsmall", "3. Add the workflow"],
    ["small", "What ContextGuard checks"],
    ["small", "Versions"],
  ]);
  expect(textsOf(doc, "Text")).toEqual([
    ...CI_STEP_TEXTS,
    ...WHAT_IS_CHECKED,
    "Engine 0.1.0 · Evaluator 1.0.0 · Normalization 1.0.0 · Registry 1.0.0",
    "Reset demo data starts a fresh dataset for this project. Jira work items stay.",
  ]);
  expect(textsOf(doc, "ListItem")).toEqual(SECRETS_OF_AN_ADMIN);
  expect(textsOf(doc, "Code")).toEqual([SYNTHETIC_GATE_URL]);
  expect(elementsOf(doc, "CodeBlock").map((block) => [block.props.language, block.props.text])).toEqual([["yaml", GATE_WORKFLOW]]);
  expect(typesIn(doc, ["Heading", "Button", "List", "Code", "CodeBlock"])).toEqual([
    "Button",
    "Button",
    "Heading",
    "Heading",
    "Heading",
    "Button",
    "Heading",
    "List",
    "Code",
    "Heading",
    "CodeBlock",
    "Heading",
    "Heading",
    "Button",
  ]);
  expect(textsOf(doc, "Button").slice(-1)).toEqual(["Reset demo data"]);
});
