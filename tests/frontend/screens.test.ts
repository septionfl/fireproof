import ForgeReconciler from "@forge/react";
import { createElement } from "react";
import { expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { hashJson } from "../../src/engine/canonical";
import { App } from "../../src/frontend/App";
import { HANDLERS, type HandlerDeps } from "../../src/resolvers/handlers";
import { CASE_T } from "../../src/sample/case-t";
import { buildMaxBundle } from "../../src/sample/max-bundle";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import { DOSAGE, SYNTHETIC, checkSeed, mapping, medicationRequest } from "../helpers/bundles";
import { fakeJira, type FakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook } from "../helpers/observed-kv";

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
  jira: FakeJira;
  setNow: (now: string) => void;
  // The next write to a key that isKey picks fails, as a crash between two steps of the repository does.
  failNextSet: (isKey: (key: string) => boolean) => void;
};

// One user who opens the app in project 10000. invoke is what the resolver would answer, or the
// rejection that is given.
function openApp(permissions: Permission[], rejection?: Error): Page {
  let failsNext: (key: string) => boolean = () => false;
  const kv = kvWithSetHook(fakeKv(), (key) => {
    if (!failsNext(key)) {
      return Promise.resolve();
    }
    failsNext = () => false;
    return Promise.reject(new Error("synthetic crash"));
  });
  const newGeneration = seqGen();
  let now = "2026-12-12T03:00:00.000Z";
  const jira = fakeJira({ permissions });
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
    jira: jira.client,
    now: () => now,
    newKey: () => "000000000000",
  };
  let sent: unknown = undefined;
  const invoked: string[] = [];
  host.command = (name, data) => {
    if (name === "reconcile") {
      sent = z.looseObject({ forgeDoc: z.unknown() }).parse(data).forgeDoc;
      return undefined;
    }
    if (name !== "invoke") {
      throw new Error(`the host has no answer to ${name}`);
    }
    const { functionKey, payload } = InvokeSchema.parse(data);
    invoked.push(functionKey);
    if (rejection !== undefined) {
      return Promise.reject(rejection);
    }
    const handler = Object.entries(HANDLERS).find(([handlerName]) => handlerName === functionKey)?.[1];
    if (handler === undefined) {
      throw new Error(`there is no handler ${functionKey}`);
    }
    // A call without a payload reaches the resolver with an empty object: on the tenant the dev
    // panel calls listAssessments and loadSample without one, and their strict schemas take it (G03).
    return handler(deps, { payload: payload ?? {}, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } });
  };
  ForgeReconciler.render(createElement(App));
  return {
    doc: () => ForgeDocSchema.parse(sent),
    invoked,
    jira,
    setNow: (next) => {
      now = next;
    },
    failNextSet: (isKey) => {
      failsNext = isKey;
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

// Settings, with the dev panel below every screen until the UI update.
const SETTINGS_HEADINGS = ["Settings", "Supported claims", "Not evaluated", "Versions", "Dev panel"];

const SAMPLE_SUMMARY = "Evidence still valid 3 · Needs action 3 · Needs context 1 · Excluded by approved scope 0";
const LOAD_SAMPLE = "Load sample migration (US Core 3.1.1 → 6.1.0)";

// The numbers and the texts are the
// plan's.
test("a project without an assessment shows Onboarding, and the sample opens with the numbers of the plan", async () => {
  const page = openApp(ADMIN);

  await shows(page, "Find out which verification evidence still holds when a FHIR specification changes.");
  expect(textsOf(page.doc(), "Heading")).toEqual(["ContextGuard", "Dev panel"]);
  expect(textsOf(page.doc())).toContain(
    "Sample data is synthetic. Specifications are published HL7 US Core profiles, plus any synthetic specification marked as such.",
  );
  expect(page.invoked).toEqual(["listAssessments"]);

  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);

  const texts = textsOf(page.doc());
  expect(textsOf(page.doc(), "Heading")).toEqual(["Meridian sample migration", "Change events", "Dev panel"]);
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

  expect(headOf(page)).toEqual(["Artifact", "Claim", "Verdict", "Basis", "Reason", "Work item", ""]);
  expect(rowsOf(page)).toHaveLength(7);
  expect(rowsOf(page)[0]).toEqual([
    "plan-a",
    "MedicationRequest.requester",
    "Evidence retained",
    "Server check",
    "Earlier evidence still proves the target rule for this selected claim and artifact revision. No retest required.",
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
  // A verdict without a basis has an empty cell.
  expect(rowsOf(page)[0]?.[3]).toBe("");

  choose(page, "finding-filter", "All");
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

// A bundle above the limit is not sent. What the resolver refuses is shown as it answers.
test("Import refuses a bundle above the limit without a call, and shows what the resolver refuses", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");

  press(page, "Import assessment bundle");
  await shows(page, "Use synthetic test data only. Do not paste patient data.");
  expect(textsOf(page.doc(), "Label")).toContain("Assessment bundle (JSON)");

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "x".repeat(399_984) } });
  press(page, "Import");
  await shows(page, "Too large to import. The limit is 400 KB.");
  expect(page.invoked).toEqual(["listAssessments"]);

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "{" } });
  press(page, "Import");
  await shows(page, "The input failed validation.");
  expect(textsOf(page.doc())).not.toContain("Too large to import. The limit is 400 KB.");
  expect(page.invoked).toEqual(["listAssessments", "importBundle"]);
});

// Home opens the assessment that was created last, and the Select changes
// to another one.
test("Home opens the newest assessment, and the Select opens another one", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);
  // With one assessment there is nothing to change to.
  expect(elementsOf(page.doc(), "Select").map((select) => String(select.props.inputId).replace(/^.*-finding-filter$/, "finding-filter"))).toEqual(["finding-filter"]);

  // The maximum bundle of R13 is imported a minute later, by the button of the dev panel, which
  // tells no screen. Home reads the list when it is opened.
  page.setNow("2026-12-12T03:01:00.000Z");
  const { name } = buildMaxBundle();
  press(page, "Import max bundle (R13)");
  await vi.waitFor(
    () => {
      expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
      expect(textsOf(page.doc(), "Button")).toContain("Settings");
      expect(elementsOf(page.doc(), "Button").find((button) => ownText(button) === "Settings")?.props.isDisabled).not.toBe(true);
    },
    { timeout: 20_000 },
  );
  press(page, "Settings");
  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  press(page, "Assessments");
  await vi.waitFor(
    () => {
      expect(textsOf(page.doc(), "Heading")[0]).toBe(name);
    },
    { timeout: 10_000 },
  );

  const options = OptionsSchema.parse(selectOf(page, "assessment-shown").props.options);
  expect(options.map((option) => option.label)).toEqual([`${name} · 2026-12-12T03:01:00.000Z`, "Meridian sample migration · 2026-12-12T03:00:00.000Z"]);
  expect(textsOf(page.doc(), "Label")).toEqual(["Assessments", "Verdict"]);

  choose(page, "assessment-shown", "Meridian sample migration · 2026-12-12T03:00:00.000Z");
  await shows(page, SAMPLE_SUMMARY);
  expect(textsOf(page.doc(), "Heading")[0]).toBe("Meridian sample migration");
}, 60_000);

// App: an answer with ok: false is shown as an error, with the text of the
// resolver. Loading the sample needs ADMINISTER_PROJECTS.
test("what the resolver refuses is shown as an error", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await shows(page, "Import assessment bundle");

  press(page, LOAD_SAMPLE);

  await shows(page, "You need the ADMINISTER_PROJECTS permission in this project.");
  const messages = elementsOf(page.doc(), "SectionMessage").filter((candidate) => candidate.props.appearance === "error");
  expect(messages.map((message) => everyText(message))).toEqual(["You need the ADMINISTER_PROJECTS permission in this project."]);
});

// A resolver that throws makes invoke reject. The page then shows what the runtime says,
// and no screen of the app.
test("a call that the host rejects is shown with the message of the runtime", async () => {
  const page = openApp(ADMIN, new Error("synthetic rejection of the host"));

  await shows(page, "Error: synthetic rejection of the host");
  expect(textsOf(page.doc(), "Heading")).toEqual(["Dev panel"]);
});

const SYNTHETIC_SPEC_PAIR = { synthetic: true, source: { structureDefinition: syntheticV1, sourceUrl: "synthetic" }, target: { structureDefinition: syntheticV2, sourceUrl: "synthetic" } };

// A small custom bundle, synthetic like every other: one artifact with one claim.
function tighteningBundle(name: string): string {
  return JSON.stringify({
    name,
    specPairs: [SYNTHETIC_SPEC_PAIR],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] })] }],
    evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE)],
    mappings: [mapping("x", SYNTHETIC, DOSAGE)],
  });
}

const IMPORT_WARNING = "Use synthetic test data only. Do not paste patient data.";

// Presses "Import assessment bundle" on the screen that is shown, gives the text and presses
// Import.
async function importFromThePage(page: Page, bundleJson: string): Promise<void> {
  press(page, "Import assessment bundle");
  await shows(page, IMPORT_WARNING);
  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: bundleJson } });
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

// The page of an assessment has the button and the modal of
// Onboarding, so that a second assessment is made without a reset (AT07 after the sample).
test("the page of an assessment imports another bundle, and opens it", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);

  page.setNow("2026-12-12T03:01:00.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));

  await opens(page, "Synthetic tightening");
  // The modal is closed, and the page has the assessment that was imported.
  expect(textsOf(page.doc())).not.toContain(IMPORT_WARNING);
  expect(textsOf(page.doc())).toContain("Specification 1.0.0 → 2.0.0");
  expect(rowsOf(page).map((cells) => cells.slice(0, 2))).toEqual([["x", "MedicationRequest.dosageInstruction"]]);
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
  await vi.waitFor(() => {
    expect(OptionsSchema.parse(selectOf(page, "assessment-shown").props.options).map((option) => option.label)).toEqual([
      "Synthetic tightening · 2026-12-12T03:01:00.000Z",
      "Meridian sample migration · 2026-12-12T03:00:00.000Z",
    ]);
  });
  // The page of the second assessment can import a third.
  expect(textsOf(page.doc(), "Button")).toContain("Import assessment bundle");
});

// limits: a project holds 10 assessments, and the text of the limit is the
// resolver's.
test("the eleventh import is refused in the modal with the text of the limit", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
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

// The modal closed on Esc only, which a mouse does not
// have. "Cancel" stands beside "Import" and closes the modal without an import.
test("Cancel closes the import modal without an import", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, "Import assessment bundle");
  await shows(page, IMPORT_WARNING);
  expect(elementsOf(page.doc(), "ModalFooter").map((footer) => textsOf(footer, "Button"))).toEqual([["Cancel", "Import"]]);

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: tighteningBundle("Synthetic tightening") } });
  press(page, "Cancel");

  await vi.waitFor(() => {
    expect(textsOf(page.doc())).not.toContain(IMPORT_WARNING);
  });
  expect(page.invoked).toEqual(["listAssessments"]);
  // Onboarding is still the screen: nothing was imported.
  expect(textsOf(page.doc(), "Heading")[0]).toBe("ContextGuard");
});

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

// Keeps the answer to the next call of the handler until release is called.
function holdNext(functionKey: string): { release: () => void } {
  const answer = host.command;
  const held = {
    release: (): void => {
      throw new Error(`no ${functionKey} is held`);
    },
  };
  host.command = (name, data) => {
    if (name !== "invoke" || InvokeSchema.parse(data).functionKey !== functionKey) {
      return answer(name, data);
    }
    // The next one only: a call after it is answered at once, or held by a hold of its own.
    host.command = answer;
    return new Promise((resolve) => {
      held.release = () => {
        resolve(answer(name, data));
      };
    });
  };
  return held;
}

// An import that is under way cannot be called back, so Cancel waits for its answer as Import
// does.
test("Cancel is disabled while an import is under way", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  const held = holdNext("importBundle");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));

  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  expect(buttonOf(page, "Cancel").props.isDisabled).toBe(true);

  held.release();
  await opens(page, "Synthetic tightening");
});

// "integration-f" wrapped onto two lines, because the
// table gave the room to the long reasons. The column of the artifact has a width of its own, as a
// percentage of the table, and no column cuts its text.
test("the column of the artifact has a width of its own, and no column cuts its text", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);

  const head = headCellsOf(page);
  expect(head.map((cell) => everyText(cell)).at(0)).toBe("Artifact");
  expect(head.map((cell) => cell.props.width)).toEqual([15, undefined, undefined, undefined, undefined, undefined, undefined]);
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

// Esc closes the modal while an import is under way.
// When the resolver then refuses the import, the modal is no place for its text any more, so the
// page shows it, until it is dismissed.
test("an import that fails after its modal was closed shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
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
  await shows(page, "Import assessment bundle");
  expect(errorsOf(page)).toEqual(["The input failed validation."]);

  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// The text stays until the next import: it goes when that import is sent, not when it is answered.
test("the text of an import that failed after its modal was closed goes when the next import is sent", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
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

// The button that opens the modal waits for the import too. A
// modal that was opened again took the answer to the first import for its own, and the text that
// the handler puts on the page went into it.
test("while an import is under way the button that opens its modal is disabled, and its failure stays out of a modal that is opened later", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  const held = holdNext("importBundle");
  await importFromThePage(page, "{");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Import").props.isDisabled).toBe(true);
  });
  propFunctionOf(modalOf(page), "onClose")();
  await vi.waitFor(() => {
    expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  });

  expect(buttonOf(page, "Import assessment bundle").props.isDisabled).toBe(true);

  held.release();
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["The input failed validation."]);
  });
  // The answer is there, so the modal opens again. What the first import was refused with is on
  // the page, with its button, and not in the new modal.
  press(page, "Import assessment bundle");
  await shows(page, IMPORT_WARNING);
  expect(errorsIn(modalOf(page))).toEqual([]);
  expect(errorsOf(page)).toEqual(["The input failed validation."]);
  expect(textsOf(page.doc(), "Button")).toContain("Dismiss");
  expect(page.invoked.filter((handler) => handler === "importBundle")).toHaveLength(1);
});

function devLogOf(page: Page): string[] {
  const log = elementsOf(page.doc(), "CodeBlock").find((block) => block.props.language === "text");
  return String(log?.props.text).split("\n");
}

// The
// first try made MHI-1 and was answered with 504, so the panel offers "Check again". Another tab
// then resets the project and loads the sample, both to their end. The panel of the first tab is
// out of date; its "Check again" asks only for a recovery, and nothing is created.
test("Check again of a dev panel that is out of date creates no second issue after a reset", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, "Load sample");
  await shows(page, "verdict: REVALIDATE");
  page.jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
  press(page, "Create work item case-t");
  await vi.waitFor(() => {
    expect(buttonOf(page, "Check again").props.isDisabled).toBe(false);
  });
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);

  expect(await host.command("invoke", { functionKey: "resetDemo", payload: { confirm: true } })).toEqual({ ok: true, data: { reset: true } });
  expect(await host.command("invoke", { functionKey: "loadSample", payload: {} })).toMatchObject({ ok: true, data: { created: true } });
  page.setNow("2026-12-12T03:01:01.000Z");
  const answersToCreate = (): string[] => devLogOf(page).filter((line) => line.includes(" createRemediation took "));
  expect(answersToCreate()).toHaveLength(1);

  press(page, "Check again");

  await vi.waitFor(() => {
    expect(answersToCreate()).toHaveLength(2);
  });
  expect(answersToCreate().at(1)).toMatch(/ createRemediation took \d+ ms: CONFLICT: Another change was saved at the same time\. Refresh and try again\.$/);
  expect(page.jira.calls.filter((call) => call.startsWith("createIssue "))).toHaveLength(1);
  expect(page.jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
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

const CASE_T_HEADING = "case-t · MedicationRequest.dosageInstruction";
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
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);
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

// FindingDetail, for case-t as the sample has it:
// REVALIDATE on the simulated run of a partner, against the synthetic pair.
test("the finding of case-t shows its claim, both rules, its evidence, the scope and its history", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await shows(page, CASE_T_HEADING);

  expect(textsOf(page.doc(), "Heading")).toEqual([CASE_T_HEADING, "Claim", "Rule", "Evidence", "Scope and limitations", "History", "Dev panel"]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
  expect(elementsOf(page.doc(), "Lozenge").map((lozenge) => lozenge.props.appearance)).toEqual(["moved"]);
  const texts = textsOf(page.doc());
  expect(texts).toContain(
    "The recorded evidence does not prove the target rule for this artifact revision. The specification may have tightened. " +
      "Based on simulated evidence included with the demo data.",
  );
  expect(texts).toContain(`MedicationRequest.dosageInstruction on artifact revision ${MISSING_12}`);
  expect(texts).toContain("Specification 1.0.0: 0..*");
  expect(texts).toContain("Specification 2.0.0: 1..*");
  expect(texts).toContain("Single synthetic resource revision; selected constraint only.");
  expect(textsOf(page.doc(), "ListItem")).toEqual([
    "Checks cardinality and selected invariants only.",
    "Does not establish full US Core or FHIR conformance.",
    "Evidence applies to this artifact revision only.",
  ]);
  // The verdict is the stored one, so nothing says that it was recalculated.
  expect(elementsOf(page.doc(), "SectionMessage")).toEqual([]);

  const evidence = tableWithHead(page, "Source");
  expect(evidence.head).toEqual(["Source", "Observation", "Artifact revision", "Rule version", "Evaluator", "Recorded"]);
  expect(textRowsOf(evidence)).toEqual([["Simulated external evidence", "Proven range 0..*", MISSING_12, "source", "partner-test-harness 2.3", LOADED_AT]]);

  const history = tableWithHead(page, "When");
  expect(history.head).toEqual(["When", "Who", "Change", "Basis", "Artifact revision"]);
  expect(textRowsOf(history)).toEqual([[LOADED_AT, "", "Revalidation required", "Simulated", MISSING_12]]);
  expect(elementsOf(page.doc(), "User").map((user) => user.props.accountId)).toEqual(["synthetic-account-1"]);

  expect(textsOf(page.doc(), "Button")).toEqual(expect.arrayContaining(["Run check", "Update artifact and revalidate"]));
  expect(page.invoked).toEqual(["listAssessments", "loadSample", "listAssessments", "getAssessment", "getFinding"]);
});

const REVALIDATE_LABEL = "Artifact revision (JSON)";

// The verdicts and the three rows are the
// plan's.
test("Run check on case-t is a confirmed conflict, and the fixed artifact passes with three rows of history", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");

  page.setNow("2026-12-12T03:01:00.000Z");
  press(page, "Run check");
  await showsVerdict(page, "Confirmed conflict");
  expect(textsOf(page.doc())).toContain("ContextGuard ran the selected check against the target specification on this artifact revision, and it failed.");
  expect(textRowsOf(tableWithHead(page, "Source"))).toEqual([
    ["Simulated external evidence", "Proven range 0..*", MISSING_12, "source", "partner-test-harness 2.3", LOADED_AT],
    // The check records the intent of the artifact with the count; both fixtures of case-t have "order".
    ["Server check", "Observed count 0, intent order", MISSING_12, "target", "contextguard-targeted-check 1.0.0", "2026-12-12T03:01:00.000Z"],
  ]);
  expect(textRowsOf(tableWithHead(page, "When"))).toEqual([
    ["2026-12-12T03:01:00.000Z", "", "Revalidation required → Confirmed conflict", "Server check", MISSING_12],
    [LOADED_AT, "", "Revalidation required", "Simulated", MISSING_12],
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
    ["2026-12-12T03:02:00.000Z", "", "Confirmed conflict → Selected check passed", "Server check", FIXED_12],
    ["2026-12-12T03:01:00.000Z", "", "Revalidation required → Confirmed conflict", "Server check", MISSING_12],
    [LOADED_AT, "", "Revalidation required", "Simulated", MISSING_12],
  ]);
  expect(textRowsOf(tableWithHead(page, "Source")).at(2)).toEqual([
    "Server check",
    "Observed count 1, intent order",
    FIXED_12,
    "target",
    "contextguard-targeted-check 1.0.0",
    "2026-12-12T03:02:00.000Z",
  ]);
  expect(page.invoked.slice(4)).toEqual(["getFinding", "runCheck", "getFinding", "runCheck", "getFinding"]);
});

// The limit is on the envelope { findingId, revisionJson }, 110,000 bytes, and a revision
// above it is not sent. The id of a finding has 34 characters, so the envelope adds 68 bytes.
test("Revalidate refuses a revision above the limit without a call, and shows what the resolver refuses", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  press(page, "Update artifact and revalidate");
  await shows(page, REVALIDATE_LABEL);

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "x".repeat(109_933) } });
  press(page, "Revalidate");
  await shows(page, "Too large. The limit is 100 KB.");
  expect(page.invoked).not.toContain("runCheck");

  propFunctionOf(textAreaOf(page), "onChange")({ target: { value: "x".repeat(109_932) } });
  press(page, "Revalidate");
  await shows(page, "The input failed validation.");
  expect(textsOf(page.doc())).not.toContain("Too large. The limit is 100 KB.");
  expect(page.invoked.filter((handler) => handler === "runCheck")).toHaveLength(1);
  // Nothing changed: the modal is open, and the verdict is the one from before.
  expect(textsOf(page.doc(), "ModalTitle")).toEqual(["Update artifact and revalidate"]);
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
});

// "Run check" and "Update artifact and revalidate" are for a user who can edit
// (IMP-10: ADMINISTER_PROJECTS).
test("a user who cannot administer the project sees the finding without the two buttons", async () => {
  const permissions = [...ADMIN];
  const page = openApp(permissions);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);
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

// A check never claims a success for a project that was reset meanwhile. The
// finding of this view is gone with the reset of another tab, and the page says what the resolver
// answers.
test("what the resolver refuses of Run check is shown on the page", async () => {
  const page = openApp(ADMIN);
  await inspects(page, "case-t");
  await showsVerdict(page, "Revalidation required");
  expect(await host.command("invoke", { functionKey: "resetDemo", payload: { confirm: true } })).toEqual({ ok: true, data: { reset: true } });

  press(page, "Run check");

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual(["This item could not be found."]);
  });
  expect(textsOf(page.doc(), "Lozenge")).toEqual(["Revalidation required"]);
});

// For the second modal that sends a document: Esc closes it while the check is
// under way, and what the resolver then refuses is shown by the page, as for an import.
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
const RevalidationSchema = z.looseObject({ functionKey: z.literal("runCheck"), payload: z.strictObject({ findingId: z.string(), revisionJson: z.string() }) });

// The modal starts from the artifact that the screen has.
// Until the finding is read again after a revalidation that is the artifact of before, and a
// second revalidation without a change sent it, which took the claim back to the old revision. So
// the button that opens the modal waits for the check and for the reading after it, and what is
// sent without a change is what the field shows.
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

  expect(RevalidationSchema.parse(sent.at(0)).payload.revisionJson).toBe(shown);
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
  await shows(page, "Import assessment bundle");
  await importFromThePage(page, unsupportedClaimBundle());
  await opens(page, "Synthetic unsupported claim");
  pressInspect(page, "x");
  await shows(page, "x · MedicationRequest.intent");
}

// A finding without evidence says so, where the table
// with its head and no row stood.
test("a finding without evidence says that none is recorded, in place of the table", async () => {
  const page = openApp(ADMIN);
  await inspectsTheUnsupportedClaim(page);

  const texts = textsOf(page.doc());
  expect(texts.slice(texts.indexOf("Evidence"), texts.indexOf("Scope and limitations") + 1)).toEqual(["Evidence", "No evidence recorded.", "Scope and limitations"]);
  // The table that is left is the one of the history.
  expect(tablesOf(page).map((table) => table.head.at(0))).toEqual(["When"]);
});

// "Run check" is there when the target rule is one that the engine evaluates. A new
// revision can be given all the same.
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

// R03 (V12-06), as the screen has it: the write of the finding is the last one of a check.
// When it fails, the assessment has the new revision and the finding has the verdict of
// before, so the verdict that is shown is computed, and the screen says so with the text of the plan.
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
  pressIn(modalOf(page), "Cancel");

  // The finding is read again when it is opened again.
  press(page, "Assessments");
  await opens(page, "Meridian sample migration");
  pressInspect(page, "case-t");

  await showsVerdict(page, "Selected check passed");
  expect(informationOf(page)).toEqual(["This verdict was recalculated from stored evidence. History updates on the next check."]);
  expect(textsOf(page.doc())).toContain(`MedicationRequest.dosageInstruction on artifact revision ${FIXED_12}`);
  // The history is the stored one, which has the import and nothing else.
  expect(textRowsOf(tableWithHead(page, "When"))).toEqual([[LOADED_AT, "", "Revalidation required", "Simulated", MISSING_12]]);
});

// The plan has no button that goes back. "Assessments" opens the assessment of the finding that
// is shown, which need not be the newest one.
test("Assessments goes back from a finding to the assessment of that finding", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);
  page.setNow("2026-12-12T03:01:00.000Z");
  await importFromThePage(page, tighteningBundle("Synthetic tightening"));
  await opens(page, "Synthetic tightening");
  choose(page, "assessment-shown", `Meridian sample migration · ${LOADED_AT}`);
  await shows(page, SAMPLE_SUMMARY);

  const row = elementsOf(page.doc(), "Row").find((candidate) => everyText(candidate).startsWith("case-t"));
  if (row === undefined) {
    throw new Error("there is no row of case-t");
  }
  pressIn(row, "Inspect");
  await shows(page, CASE_T_HEADING);

  press(page, "Assessments");

  await shows(page, SAMPLE_SUMMARY);
  expect(textsOf(page.doc(), "Heading")[0]).toBe("Meridian sample migration");
});

const RESET_QUESTION = "Starts a fresh dataset; previous demo records are no longer shown. Jira work items are not deleted.";
const NEEDS_ADMIN = "You need the ADMINISTER_PROJECTS permission in this project.";

// Settings: every text is the plan's, and the versions are those of
// src/engine/versions.ts.
test("Settings shows the supported claims, what is not evaluated, and the versions", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");

  press(page, "Settings");

  await vi.waitFor(() => {
    expect(textsOf(page.doc(), "Heading")).toEqual(SETTINGS_HEADINGS);
  });
  const texts = textsOf(page.doc(), "Text");
  expect(texts.slice(0, texts.indexOf("case-t: not shown"))).toEqual([
    "MedicationRequest.requester",
    "MedicationRequest.dosageInstruction",
    "us-core-21 (exact published expression)",
    "Slicing, choice elements, terminology bindings, Must Support, general FHIRPath",
    "Engine 0.1.0 · Evaluator 1.0.0 · Normalization 1.0.0 · Registry 1.0.0",
  ]);
  expect(buttonOf(page, "Reset demo data").props.appearance).toBe("danger");
  // Settings reads nothing from the resolver.
  expect(page.invoked).toEqual(["listAssessments"]);
});

// resetDemo takes { confirm: true } and nothing else, and the screen sends it only
// after the user confirmed in the modal. Then the app is at Onboarding again.
test("Reset demo data asks first, and a confirmed reset goes back to Onboarding", async () => {
  const page = openApp(ADMIN);
  await shows(page, "Import assessment bundle");
  press(page, LOAD_SAMPLE);
  await shows(page, SAMPLE_SUMMARY);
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

  await shows(page, "Find out which verification evidence still holds when a FHIR specification changes.");
  expect(sent.at(0)).toEqual({ functionKey: "resetDemo", payload: { confirm: true } });
  expect(textsOf(page.doc(), "Heading")).toEqual(["ContextGuard", "Dev panel"]);
  expect(elementsOf(page.doc(), "Modal")).toEqual([]);
  // The list is read again after the reset, and it is empty.
  expect(page.invoked.slice(-2)).toEqual(["resetDemo", "listAssessments"]);
});

test("what the resolver refuses of a reset is shown in its modal", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  await shows(page, "Import assessment bundle");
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
  await shows(page, "Import assessment bundle");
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

// For the modal of the reset: Esc closes it while the reset is under way.
// The user has left Settings when the answer comes, and the text has the
// button that takes it away.
test("a reset that fails after its modal was closed shows what the resolver refuses on the page, until it is dismissed", async () => {
  const page = openApp(["BROWSE_PROJECTS"]);
  const held = await closesTheModalOfAResetThatIsUnderWay(page);
  press(page, "Assessments");
  await shows(page, "Find out which verification evidence still holds when a FHIR specification changes.");

  held.release();

  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([NEEDS_ADMIN]);
  });
  expect(textsOf(page.doc(), "Heading")).toEqual(["ContextGuard", "Dev panel"]);
  expect(textsOf(page.doc(), "Button")).toContain("Dismiss");
  press(page, "Dismiss");
  await vi.waitFor(() => {
    expect(errorsOf(page)).toEqual([]);
  });
});

// Reset modal.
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
