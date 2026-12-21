import ForgeReconciler from "@forge/react";
import fc from "fast-check";
import { StrictMode, createElement, type ReactElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { CI_ACTOR_ID } from "../../src/app/ci-actor";
import { runCheck } from "../../src/app/revalidate";
import { tokenStateOf } from "../../src/ci/tokens";
import { VERDICT_LABELS } from "../../src/engine/explain";
import { VERDICTS } from "../../src/engine/types";
import { App } from "../../src/frontend/App";
import { ImportBundle } from "../../src/frontend/screens/Onboarding";
import { useWrites } from "../../src/frontend/writes";
import { HANDLERS, type HandlerDeps } from "../../src/resolvers/handlers";
import { CASE_T } from "../../src/sample/case-t";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { ciDeps } from "../helpers/ci-deps";
import { DOSAGE, SYNTHETIC, checkSeed, mapping, medicationRequest, syntheticPair } from "../helpers/bundles";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// The screen of a finding has one guard for its operations, and three things hold whatever the
// order in which clicks, answers and failures arrive:
//   I1  a revalidation sends the artifact that the modal session that is open shows, and nothing
//       else sends one;
//   I2  at most one write of the screen is under way: from when a call is sent until the reading
//       after it was answered, no other write is sent, and no document has a button of a write
//       enabled;
//   I3  no call is sent by a callback whose condition the newest view no longer meets.
// The three hold for one session of the app, so also when the user leaves the finding and comes
// back to it, which mounts its screen anew. I2 is one write for the whole app. The sample, an
// import and a reset are writes as the three of a finding are, and while any of them is under way
// no screen has a button of a write enabled and none sends one. The modals of an import and of a
// reset are sessions as the ones of a finding are (I1 for the text of an import, I3 for both
// confirmations). And the finding is read again after every answer to a write, also one that is a
// refusal or that the bridge lost. A revalidation also names the artifact of the view that its
// modal opened on (I1), and no revalidation replaces another artifact than that one, also when a
// pipeline sent another revision while the modal was open. Creating and revoking the token of the
// CI gate in Settings are writes of the app too, and the modal of a revocation is a session as the
// one of a reset is. A token write is sent only while the store is as the section offers it: Create
// token while there is no token, a revocation while there is one. Here the app runs on the
// reconciler of @forge/react, in StrictMode as src/frontend/index.tsx has it, against the handlers
// of the resolver over a KVS in memory and the fake Jira. This file is the host: it decides when
// the handler of a call runs and when its answer is given or lost, hands over the callbacks of
// documents that were replaced long ago and of screens that were taken away, goes to the other
// screens of the app and back, fails a reading, and checks the three at every document and at every
// call. A rule about a callback is checked by where the callback comes from, and not by what its
// call carries. Every mounting of a screen and every session of a modal has a number here, and
// every callback that a document offers is kept with the numbers of its document. A call counts as
// sent by the callback that the step handed over. A modal closes by its own Cancel or Esc, by the
// answer to its own call, or with its screen. The host checks that itself, and does not take it
// from the document. The root of @forge/react 12.6.1 is a legacy root, where StrictMode renders
// twice and runs an effect once. So the screen reads the finding once when it is mounted.

const host = vi.hoisted(() => {
  const answering: { command: (name: string, data: unknown) => unknown } = { command: () => undefined };
  Object.assign(globalThis, { self: globalThis, __bridge: { callBridge: (name: string, data: unknown) => answering.command(name, data) } });
  return answering;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type ForgeDoc = { type: string; props: Record<string, unknown>; children: ForgeDoc[] };

const ForgeDocSchema: z.ZodType<ForgeDoc> = z.looseObject({
  type: z.string(),
  props: z.record(z.string(), z.unknown()),
  children: z.array(z.lazy(() => ForgeDocSchema)),
});

function elementsOf(doc: ForgeDoc, type?: string): ForgeDoc[] {
  return [...(type === undefined || doc.type === type ? [doc] : []), ...doc.children.flatMap((child) => elementsOf(child, type))];
}

function ownText(element: ForgeDoc): string | undefined {
  const pieces = element.children.filter((child) => child.type === "String").map((child) => String(child.props.text));
  return pieces.length === 0 ? undefined : pieces.join("");
}

function textsOf(doc: ForgeDoc, type?: string): string[] {
  return elementsOf(doc, type).flatMap((element) => ownText(element) ?? []);
}

type Callback = (...given: unknown[]) => unknown;

function isCallback(value: unknown): value is Callback {
  return typeof value === "function";
}

function callbackOf(element: ForgeDoc, name: string): Callback | undefined {
  const prop = element.props[name];
  return isCallback(prop) ? prop : undefined;
}

// What a user, or the host for the user, can do on the screen of a finding: the buttons that send
// a write or open a modal, the two buttons that close one, and Esc.
const CLICKS_OF_A_FINDING = [
  "RUN_CHECK",
  "OPEN_REVALIDATION",
  "REVALIDATE",
  "CANCEL_REVALIDATION",
  "CLOSE_REVALIDATION",
  "CREATE",
  "CHECK_AGAIN",
  "ASK_CREATE_ANYWAY",
  "CONFIRM_CREATE_ANYWAY",
  "CANCEL_QUESTION",
  "CLOSE_QUESTION",
] as const;
// The same on Onboarding, on the page of an assessment and in Settings, and for the two writes of
// the token in Settings.
const CLICKS_OF_THE_APP = [
  "LOAD_SAMPLE",
  "OPEN_IMPORT",
  "IMPORT",
  "CANCEL_IMPORT",
  "CLOSE_IMPORT",
  "OPEN_RESET",
  "RESET",
  "CANCEL_RESET",
  "CLOSE_RESET",
  "CREATE_TOKEN",
  "OPEN_REVOKE",
  "REVOKE",
  "CANCEL_REVOKE",
  "CLOSE_REVOKE",
] as const;
type Click = (typeof CLICKS_OF_A_FINDING)[number] | (typeof CLICKS_OF_THE_APP)[number];
// The field of the modal of a revalidation, and the one of the modal of an import.
type Act = Click | "TYPE" | "TYPE_BUNDLE";

// The buttons that begin a write, or the modal of one. I2 and none of them is enabled while a write
// or the reading after it is under way.
const WRITES: readonly Act[] = [
  "RUN_CHECK",
  "OPEN_REVALIDATION",
  "REVALIDATE",
  "CREATE",
  "CHECK_AGAIN",
  "ASK_CREATE_ANYWAY",
  "CONFIRM_CREATE_ANYWAY",
  "LOAD_SAMPLE",
  "OPEN_IMPORT",
  "IMPORT",
  "OPEN_RESET",
  "RESET",
  "CREATE_TOKEN",
  "OPEN_REVOKE",
  "REVOKE",
];

// The buttons of the page of a finding. Each belongs to the document that drew it.
const OF_THE_PAGE_OF_A_FINDING: readonly Act[] = ["RUN_CHECK", "OPEN_REVALIDATION", "CREATE", "CHECK_AGAIN", "ASK_CREATE_ANYWAY"];

const LOAD_SAMPLE_TEXT = "Load sample migration (US Core 3.1.1 → 6.1.0)";
const CREATE_TOKEN_TEXT = "Create token";

// The five modals, each with the text of the button that opens it. The modal that shows a new token
// sends nothing, and is no part of the rules. The modal of an import opens on the tab of resources.
// Its bundle field and Import are on the second tab, which typing a bundle picks first, as a user
// does.
const MODAL_KINDS = ["REVALIDATION", "QUESTION", "IMPORT", "RESET", "REVOKE"] as const;
type ModalKind = (typeof MODAL_KINDS)[number];
type FieldOnATab = { fieldId: string; tab: number };
type ActsOfAModal = {
  title: string;
  openerText: string;
  what: string;
  opener: Click;
  confirm: Click;
  confirmText: string;
  cancel: Click;
  close: Click;
  field: Act | undefined;
  fieldOnATab: FieldOnATab | undefined;
  ofAnotherModal: string;
};
const MODALS: Record<ModalKind, ActsOfAModal> = {
  REVALIDATION: {
    title: "Update artifact and revalidate",
    openerText: "Update artifact and revalidate",
    what: "the modal of a revalidation",
    opener: "OPEN_REVALIDATION",
    confirm: "REVALIDATE",
    confirmText: "Revalidate",
    cancel: "CANCEL_REVALIDATION",
    close: "CLOSE_REVALIDATION",
    field: "TYPE",
    fieldOnATab: undefined,
    ofAnotherModal: "I1: a revalidation was sent by a callback of another modal than the one that is open",
  },
  QUESTION: {
    title: "Create anyway",
    openerText: "Create anyway",
    what: "the question of Create anyway",
    opener: "ASK_CREATE_ANYWAY",
    confirm: "CONFIRM_CREATE_ANYWAY",
    confirmText: "Create anyway",
    cancel: "CANCEL_QUESTION",
    close: "CLOSE_QUESTION",
    field: undefined,
    fieldOnATab: undefined,
    ofAnotherModal: "I3: Create anyway was sent by a confirmation of another question than the one that is open",
  },
  IMPORT: {
    title: "Import data",
    openerText: "Import your data",
    what: "the modal of an import",
    opener: "OPEN_IMPORT",
    confirm: "IMPORT",
    confirmText: "Import",
    cancel: "CANCEL_IMPORT",
    close: "CLOSE_IMPORT",
    field: "TYPE_BUNDLE",
    fieldOnATab: { fieldId: "assessment-bundle", tab: 1 },
    ofAnotherModal: "I3: an import was sent by a confirmation of another modal than the one that is open",
  },
  RESET: {
    title: "Reset demo data",
    openerText: "Reset demo data",
    what: "the modal of a reset",
    opener: "OPEN_RESET",
    confirm: "RESET",
    confirmText: "Reset demo data",
    cancel: "CANCEL_RESET",
    close: "CLOSE_RESET",
    field: undefined,
    fieldOnATab: undefined,
    ofAnotherModal: "I3: a reset was sent by a confirmation of another modal than the one that is open",
  },
  REVOKE: {
    title: "Revoke token",
    openerText: "Revoke token",
    what: "the modal of a revocation",
    opener: "OPEN_REVOKE",
    confirm: "REVOKE",
    confirmText: "Revoke token",
    cancel: "CANCEL_REVOKE",
    close: "CLOSE_REVOKE",
    field: undefined,
    fieldOnATab: undefined,
    ofAnotherModal: "I3: a revocation was sent by a confirmation of another modal than the one that is open",
  },
};

// The modal that an act is a part of. The button that opens a modal is a button of the page.
function modalOfAct(act: Act): ModalKind | undefined {
  return MODAL_KINDS.find((kind) => [MODALS[kind].confirm, MODALS[kind].cancel, MODALS[kind].close, MODALS[kind].field].includes(act));
}

type Offered = { act: Act; callback: Callback };

function modalWithTitle(doc: ForgeDoc, title: string): ForgeDoc | undefined {
  return elementsOf(doc).find((element) => element.type === "Modal" && textsOf(element, "ModalTitle").includes(title));
}

function enabledButton(within: ForgeDoc[], text: string): Callback | undefined {
  const button = within.find((element) => element.type === "Button" && ownText(element) === text && element.props.isDisabled !== true);
  return button === undefined ? undefined : callbackOf(button, "onClick");
}

// The elements of the screen that are in no modal.
function pageOf(doc: ForgeDoc): ForgeDoc[] {
  const inModals = new Set(MODAL_KINDS.flatMap((kind) => elementsOf(modalWithTitle(doc, MODALS[kind].title) ?? { type: "None", props: {}, children: [] })));
  return elementsOf(doc).filter((element) => !inModals.has(element));
}

// The field of a modal, as one callback. On a tab, it picks the tab and then types: the tab and the
// field are of the same document.
function typingInto(within: ForgeDoc[], onTab: FieldOnATab | undefined): Callback | undefined {
  const field = within.find((element) => element.type === "TextArea" && (onTab === undefined || String(element.props.id).endsWith(`-${onTab.fieldId}`)));
  const types = field === undefined ? undefined : callbackOf(field, "onChange");
  if (onTab === undefined || types === undefined) {
    return types;
  }
  const tabs = within.find((element) => element.type === "Tabs");
  const picks = tabs === undefined ? undefined : callbackOf(tabs, "onChange");
  if (picks === undefined) {
    return undefined;
  }
  return (...given: unknown[]): unknown => {
    picks(onTab.tab);
    return types(...given);
  };
}

// Every act that this document offers: a button that is enabled, a modal that can be closed, and
// the field of a modal.
function offeredIn(doc: ForgeDoc): Offered[] {
  const onPage = pageOf(doc);
  const candidates: [Act, Callback | undefined][] = [
    ["RUN_CHECK", enabledButton(onPage, "Run check")],
    ["CREATE", enabledButton(onPage, "Create work item")],
    ["CHECK_AGAIN", enabledButton(onPage, "Check again")],
    ["LOAD_SAMPLE", enabledButton(onPage, LOAD_SAMPLE_TEXT)],
    ["CREATE_TOKEN", enabledButton(onPage, CREATE_TOKEN_TEXT)],
  ];
  for (const kind of MODAL_KINDS) {
    const acts = MODALS[kind];
    candidates.push([acts.opener, enabledButton(onPage, acts.openerText)]);
    const modal = modalWithTitle(doc, acts.title);
    if (modal !== undefined) {
      const within = elementsOf(modal);
      candidates.push([acts.confirm, enabledButton(within, acts.confirmText)], [acts.cancel, enabledButton(within, "Cancel")], [acts.close, callbackOf(modal, "onClose")]);
      if (acts.field !== undefined) {
        candidates.push([acts.field, typingInto(within, acts.fieldOnATab)]);
      }
    }
  }
  return candidates.flatMap(([act, callback]) => (callback === undefined ? [] : [{ act, callback }]));
}

// The other screens of the app, which the two buttons above every screen go to.
const PLACES = { ASSESSMENTS: "Assessments", SETTINGS: "Settings" } as const;
type Place = keyof typeof PLACES;

// "Inspect" in the row of case-t, on the screen of the assessment.
function inspectOfCaseT(doc: ForgeDoc): Callback | undefined {
  const row = elementsOf(doc, "Row").find((candidate) => textsOf(elementsOf(candidate, "Cell").at(0) ?? candidate).join("") === "case-t");
  return row === undefined ? undefined : enabledButton(elementsOf(row), "Inspect");
}

const OptionsSchema = z.array(z.looseObject({ label: z.string(), value: z.string() }));

// After an import the page has the assessment that was imported, which has no case-t. The Select of
// a project with more than one assessment goes back to the sample.
function choiceOfTheSample(doc: ForgeDoc): (() => void) | undefined {
  const select = elementsOf(doc).find((element) => element.type === "Select");
  const onChange = select === undefined ? undefined : callbackOf(select, "onChange");
  const options = OptionsSchema.safeParse(select?.props.options);
  const sample = options.success ? options.data.find((option) => option.label.startsWith("Meridian sample migration")) : undefined;
  if (onChange === undefined || sample === undefined) {
    return undefined;
  }
  return () => {
    onChange({ ...sample });
  };
}

// What the screen needs of a finding to decide what it offers. The bridge gives more.
const ViewSchema = z.looseObject({
  row: z.looseObject({ id: z.string(), verdict: z.enum(VERDICTS), workItem: z.unknown() }),
  live: z.looseObject({ artifactHash: z.string(), targetConstraint: z.looseObject({ kind: z.string() }) }),
  artifact: z.looseObject({ hash: z.string(), resource: z.unknown() }),
  canEdit: z.boolean(),
  canCreateWorkItem: z.boolean(),
  recovery: z.looseObject({ retryNotBefore: z.string() }).optional(),
});
type View = z.infer<typeof ViewSchema>;

const AnswerSchema = z.union([z.looseObject({ ok: z.literal(true), data: z.unknown() }), z.looseObject({ ok: z.literal(false), error: z.looseObject({ message: z.string() }) })]);

// The calls that the host holds: the reading and the two writes of the screen of a finding, and
// the three writes of the other screens, and the two writes of the token. The two readings of the
// screen of the assessment, and the reading of the token in Settings, are answered at once.
const HELD = ["getFinding", "runCheck", "createRemediation", "loadSample", "importBundle", "resetDemo", "createCiToken", "revokeCiToken"] as const;
type Handler = (typeof HELD)[number];
const InvokeSchema = z.looseObject({ functionKey: z.enum([...HELD, "listAssessments", "getAssessment", "getCiGate"]), payload: z.unknown() });

const CheckPayloadSchema = z.strictObject({ findingId: z.string(), revisionJson: z.string().optional(), expectedArtifactHash: z.string().optional() });
const WorkItemPayloadSchema = z.strictObject({ findingId: z.string(), recoverOnly: z.literal(true).optional(), confirmCreateAnyway: z.literal(true).optional() });
const ImportPayloadSchema = z.strictObject({ bundleJson: z.string() });
const ResetPayloadSchema = z.strictObject({ confirm: z.literal(true) });
const CreateTokenPayloadSchema = z.strictObject({});
const RevokePayloadSchema = z.strictObject({ confirm: z.literal(true) });

// The text of a call that the bridge rejected.
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";

// The two verdicts of the group "Needs action".
function needsAction(view: View): boolean {
  return view.row.verdict === "REVALIDATE" || view.row.verdict === "CONFLICT";
}

// A call that the app sent. Its handler runs when the host lets it, and its answer is given, or
// lost, when the host does that.
type Sent = {
  handler: Handler;
  payload: unknown;
  // What the handler answers, from when it runs: the store has what it wrote.
  answer: Promise<unknown> | undefined;
  give: (answer: unknown) => void;
  // The bridge rejects the call, whatever its handler has done.
  lose: (reason: Error) => void;
  // A reading that the screen owed after a write: with its answer the write is over.
  endsAWrite: boolean;
  // The modal whose confirmation sent this call.
  ofModal: { kind: ModalKind; ordinal: number } | undefined;
  // For a revalidation, the artifact of the view that its modal opened on.
  openedOn: string | undefined;
};

// A modal, from the document that has it first to the one that has it no more. startText is what
// the field of a revalidation began with, startHash the artifact of the view that it opened on, and
// typed what was typed into the field since.
type OpenModal = { ordinal: number; startText: string | undefined; startHash: string | undefined; typed: string | undefined };

// Where a callback comes from: the mounting of the screen whose document offered it, the turn of
// that document, and for a callback of a modal the session of that modal. A turn ends when a modal
// opens and when a write is sent: the buttons of the page before it are of the past.
type Origin = { mount: number; turn: number; session: number };
type Offer = Offered & Origin & { document: number };

// What a run came to. A run that sends nothing, hands over nothing of the past and never leaves the
// finding holds every rule, so the test counts how many runs came to each of these.
const REACHES = [
  "a check was sent",
  "a revalidation was sent",
  "a call for a work item was sent",
  "the question of Create anyway was asked",
  "the modal of a revalidation was closed while its check was under way",
  "a callback of the past was handed over while a write was under way",
  "a callback of the past was handed over while nothing was under way",
  "a reading failed",
  "the finding was left for Assessments",
  "the finding was left for Settings",
  "the finding was opened again",
  "the finding was opened again while a write was under way",
  "the finding was opened again after its permissions changed",
  "a callback of a screen that was left was handed over while no finding is shown",
  "a callback of an earlier mounting was handed over while the finding is shown again",
  "a click of a document that a modal or a write has replaced was handed over",
  "Revalidate of an earlier modal was handed over while another one is open",
  "the confirmation of an earlier question was handed over while another one is open",
  "a reset was sent",
  "an import was sent",
  "the sample was loaded from Onboarding",
  "Settings was opened while a write was under way",
  "the assessments were opened while a write was under way",
  "a finding was opened while a write of another screen was under way",
  "the confirmation of an import or a reset was handed over after its modal was cancelled or its screen was left",
  "Cancel or Esc of an earlier modal was handed over while another one is open",
  "the field of an earlier modal was handed over while another one is open",
  "the answer to a write was lost after its handler had run",
  "the answer to a write was lost while a finding was shown",
  "a callback was handed over in the turn in which its screen was left",
  "Create token was sent",
  "a revocation was sent",
  "Create token or the confirmation of a revocation was handed over after its modal was cancelled or its screen was left",
] as const;
type Reach = (typeof REACHES)[number];

// The screens of the app: Onboarding or the page of an assessment, a finding, and Settings.
type Screen = "HOME" | "FINDING" | "SETTINGS";

// What the host knows of the app, from what it gave the app and what the app gave it.
type Known = {
  documents: ForgeDoc[];
  // Every act that a document offered, with where it comes from.
  offers: Offer[];
  inFlight: Sent[];
  // The readings of the screen of the assessment that are not answered yet.
  elsewhere: number;
  // The screen that is shown, and the number of its mounting. A screen that the user comes back
  // to is mounted anew, and so is Onboarding when the page of an assessment takes its place.
  screen: Screen;
  mount: number;
  mountsBegun: number;
  findingsShown: number;
  permissionsWhenLeft: string;
  turn: number;
  // The reading of the mounting that is shown that began last, and its answer: what the screen shows.
  newestReading: Sent | undefined;
  view: { status: "loading" } | { status: "loaded"; data: View } | { status: "failed"; message: string };
  // A write was answered, and the reading that follows it was not sent yet.
  owesAReading: boolean;
  // The modals that are open, and the ones that may close by what the host just did.
  open: Partial<Record<ModalKind, OpenModal>>;
  mayClose: Set<ModalKind>;
  // Counts the sessions of all modals, so that each has a number of its own.
  sessionsOpened: number;
  // The callback that the step of now handed over, and the modals that were open when it began.
  handed: Offer | undefined;
  atStep: Record<ModalKind, number>;
  // Everything that the host saw: a document, a call, an answer of a handler.
  progress: number;
  breaches: string[];
  reached: Set<Reach>;
  // Whether the store has a token, as it is after the last write of the token whose handler has
  // run. A reset leaves the token.
  tokenActive: boolean;
};

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];
const MINUTE = 60_000;
// @forge/bridge 7.5.0 takes 500 calls in 25 seconds and rejects the rest (out/utils/index.js). It
// counts from the time of Date.now(), which here is the clock of the run. So every run begins a
// day after the one before, at a time that is later than any day on which the suite runs: its
// first call is then more than 25 seconds after the count began, and the count begins anew.
const FIRST_RUN = Date.parse("2030-01-01T03:00:00.000Z");
const DAY = 24 * 60 * MINUTE;
let runsBegun = 0;

// The finding of case-t as the run begins.
const BEGINNINGS = ["REVALIDATION_REQUIRED", "CONFLICT", "OUTCOME_OPEN_WITHOUT_AN_ISSUE", "OUTCOME_OPEN_WITH_AN_ISSUE", "WORK_ITEM"] as const;
type Beginning = (typeof BEGINNINGS)[number];

const DRAFTS = {
  FIXED: JSON.stringify(CASE_T.artifactFixed),
  MISSING: JSON.stringify(CASE_T.artifactMissing),
  // Another revision that fails its check as the stored one does.
  NOTED: JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(CASE_T.artifactMissing), note: [{ text: "Synthetic note" }] }),
  NO_JSON: '{ "resourceType": ',
};
type Draft = keyof typeof DRAFTS;

// What is typed into the field of an import: a small bundle of one artifact with one claim,
// synthetic like every other, and a text that the resolver refuses.
const BUNDLES = {
  TIGHTENING: JSON.stringify({
    name: "Synthetic tightening",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "x", revisions: [medicationRequest({ intent: "order", dosageInstruction: [{ text: "Synthetic: once daily" }] })] }],
    evidence: [checkSeed("x", "SOURCE", SYNTHETIC, DOSAGE)],
    mappings: [mapping("x", SYNTHETIC, DOSAGE)],
  }),
  NO_JSON: "{",
};
type Bundle = keyof typeof BUNDLES;

// Which callback of an act is handed over: the one of the document of now, or one that the host
// held back. LAST_OFFERED and FIRST_OFFERED are the newest and the oldest that any document
// offered. STALE_HERE is the newest one of the mounting that is shown that is of the past: of a
// modal that is not the open one, or of a document of the page that a modal or a write has
// replaced. OF_ANOTHER_MOUNT is the newest one of a screen that was taken away.
type From = "NOW" | "LAST_OFFERED" | "FIRST_OFFERED" | "STALE_HERE" | "OF_ANOTHER_MOUNT";

type Step =
  | { do: "act"; act: Click; from: From }
  | { do: "type"; draft: Draft; from: From }
  // A text for the field of the modal of an import.
  | { do: "typeBundle"; bundle: Bundle; from: From }
  // The handler of the nth call of this kind that has not run yet runs, and its answer is kept.
  | { do: "run"; handler: Handler; nth: number }
  // The answer of the nth call of this kind that was not answered is given; -1 is the newest one.
  | { do: "answer"; handler: Handler; nth: number }
  // The handler of that call runs, so the store has what it wrote, and the bridge then rejects the
  // call.
  | { do: "lose"; handler: Handler; nth: number }
  // Every call is answered in the order in which it was sent, also the ones that the answers bring.
  | { do: "answerAll" }
  // The next question for the permissions is answered with 503, whichever handler asks it.
  | { do: "failNextPermissions" }
  | { do: "revoke"; permission: "CREATE_ISSUES" | "ADMINISTER_PROJECTS" }
  | { do: "grantAll" }
  // Two minutes pass, and the clock of the screen is read.
  | { do: "wait" }
  // Another tab runs the check of the stored artifact: the store changes, and the screen is not told.
  | { do: "checkInAnotherTab" }
  // A pipeline sends another revision of case-t. The store changes as the first check of a POST
  // changes it, and the screen is not told.
  | { do: "sendFromAPipeline"; draft: "FIXED" | "MISSING" }
  // The user goes to another screen of the app, which takes the screen that is shown away. The
  // helper thenAtOnce is a callback of the screen that is left, which the host hands over in the
  // same turn, before anything that the app has put off can run.
  | { do: "go"; to: Place; thenAtOnce?: Click }
  // "Inspect" in the row of case-t, where the assessment is shown: the screen is mounted anew.
  | { do: "inspect" };

type Scenario = { beginning: Beginning; steps: Step[] };

function request(payload: unknown): { payload: unknown; context: { accountId: string; extension: { project: { id: string } } } } {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } } };
}

function isWriteUnderWay(known: Known): boolean {
  return known.owesAReading || known.inFlight.some((sent) => sent.handler !== "getFinding" || sent.endsAWrite);
}

function breach(known: Known, what: string): void {
  if (!known.breaches.includes(what)) {
    known.breaches.push(what);
  }
}

// The session of now that an act belongs to: the modal of its kind that is open, and 0 for a
// button of the page.
function sessionNowOf(known: Known, act: Act): number {
  const kind = modalOfAct(act);
  return kind === undefined ? 0 : (known.open[kind]?.ordinal ?? 0);
}

// A modal opens by the click on its button of the page, on the screen that is shown, while nothing
// is under way (I2). For a modal of a finding that click is the one of the document of now (an
// opener of the past is ignored). It is a session with a number of its own, and the turn of the
// buttons of the page before it is over.
function noteOpening(known: Known, kind: ModalKind): number {
  const { what, opener } = MODALS[kind];
  if (isWriteUnderWay(known)) {
    breach(known, `I2: ${what} opened while a write or the reading after it is under way`);
  }
  const from = known.handed;
  if (from?.act !== opener || from.mount !== known.mount || (OF_THE_PAGE_OF_A_FINDING.includes(opener) && from.turn !== known.turn)) {
    breach(known, `I3: ${what} was opened by something else than its button of the document of now`);
  }
  known.sessionsOpened += 1;
  known.turn += 1;
  return known.sessionsOpened;
}

// I2 for a document, and I1 for the modal of a revalidation: its field shows the artifact of the
// newest view from when it opens until it closes. A modal that the document has no more has closed,
// and the host asks whether what it just did may close it.
function noteDocument(known: Known, doc: ForgeDoc): void {
  known.documents.push(doc);
  const offered = offeredIn(doc);
  const writesOffered = offered.filter(({ act }) => WRITES.includes(act)).map(({ act }) => act);
  if (isWriteUnderWay(known) && writesOffered.length > 0) {
    breach(known, `I2: a document has ${writesOffered.join(", ")} enabled while a write or the reading after it is under way`);
  }
  for (const kind of MODAL_KINDS) {
    const modal = modalWithTitle(doc, MODALS[kind].title);
    const open = known.open[kind];
    if (modal === undefined) {
      if (open !== undefined && !known.mayClose.has(kind)) {
        breach(known, `${MODALS[kind].what} was closed by something else than its own Cancel, its Esc or the answer to its call`);
      }
      known.open[kind] = undefined;
      continue;
    }
    const shown = kind === "REVALIDATION" ? elementsOf(modal, "TextArea").at(0)?.props.defaultValue : undefined;
    if (open === undefined) {
      if (kind === "QUESTION") {
        known.reached.add("the question of Create anyway was asked");
      }
      known.open[kind] = {
        ordinal: noteOpening(known, kind),
        startText: kind === "REVALIDATION" ? String(shown) : undefined,
        startHash: kind === "REVALIDATION" && known.view.status === "loaded" ? known.view.data.artifact.hash : undefined,
        typed: undefined,
      };
      if (kind === "REVALIDATION" && shown !== (known.view.status === "loaded" ? JSON.stringify(known.view.data.artifact.resource, null, 2) : undefined)) {
        breach(known, "I1: the modal of a revalidation opened with another text than the artifact of the newest view");
      }
    } else if (kind === "REVALIDATION" && shown !== open.startText) {
      breach(known, "I1: the field of the modal of a revalidation changed its text while the modal was open");
    }
  }
  for (const { act, callback } of offered) {
    known.offers.push({ act, callback, document: known.documents.length - 1, mount: known.mount, turn: known.turn, session: sessionNowOf(known, act) });
  }
}

// I3 by where the callback comes from: a write is sent by the callback that the step handed over,
// which is the one of its kind, of the screen that is shown, and of now: of the modal that was open
// when the step began, or of a document of the page of this turn. The button of the sample has no
// turn; it belongs to the Onboarding that drew it.
function noteOrigin(known: Known, sentBy: Act): void {
  const from = known.handed;
  const kind = modalOfAct(sentBy);
  if (from?.act !== sentBy) {
    breach(known, `I3: the call of ${sentBy} was sent, and the callback that was handed over is ${from?.act ?? "none"}`);
  } else if (from.mount !== known.mount) {
    breach(known, `I3: ${sentBy} was sent by a callback of a screen that was taken away`);
  } else if (kind !== undefined) {
    if (known.atStep[kind] === 0 || from.session !== known.atStep[kind]) {
      breach(known, MODALS[kind].ofAnotherModal);
    }
  } else if (OF_THE_PAGE_OF_A_FINDING.includes(sentBy) && from.turn !== known.turn) {
    breach(known, `I3: ${sentBy} was sent by a callback of a document that a modal or a write has replaced`);
  }
}

// The button whose call this is, by the handler and the payload: the call of a write says which
// of the ten sent it.
function senderOf(sent: Sent, findingId: string): Act | undefined {
  if (sent.handler === "createCiToken") {
    return CreateTokenPayloadSchema.safeParse(sent.payload).success ? "CREATE_TOKEN" : undefined;
  }
  if (sent.handler === "revokeCiToken") {
    return RevokePayloadSchema.safeParse(sent.payload).success ? "REVOKE" : undefined;
  }
  if (sent.handler === "loadSample") {
    return sent.payload === undefined ? "LOAD_SAMPLE" : undefined;
  }
  if (sent.handler === "importBundle") {
    return ImportPayloadSchema.safeParse(sent.payload).success ? "IMPORT" : undefined;
  }
  if (sent.handler === "resetDemo") {
    return ResetPayloadSchema.safeParse(sent.payload).success ? "RESET" : undefined;
  }
  if (sent.handler === "runCheck") {
    const payload = CheckPayloadSchema.safeParse(sent.payload);
    if (!payload.success || payload.data.findingId !== findingId) {
      return undefined;
    }
    return payload.data.revisionJson === undefined ? "RUN_CHECK" : "REVALIDATE";
  }
  const payload = WorkItemPayloadSchema.safeParse(sent.payload);
  if (!payload.success || payload.data.findingId !== findingId || (payload.data.recoverOnly === true && payload.data.confirmCreateAnyway === true)) {
    return undefined;
  }
  if (payload.data.recoverOnly === true) {
    return "CHECK_AGAIN";
  }
  return payload.data.confirmCreateAnyway === true ? "CONFIRM_CREATE_ANYWAY" : "CREATE";
}

const REACH_OF_A_WRITE: Partial<Record<Act, Reach>> = {
  RUN_CHECK: "a check was sent",
  REVALIDATE: "a revalidation was sent",
  CREATE: "a call for a work item was sent",
  CHECK_AGAIN: "a call for a work item was sent",
  CONFIRM_CREATE_ANYWAY: "a call for a work item was sent",
  LOAD_SAMPLE: "the sample was loaded from Onboarding",
  IMPORT: "an import was sent",
  RESET: "a reset was sent",
  CREATE_TOKEN: "Create token was sent",
  REVOKE: "a revocation was sent",
};

// I1, I2 and I3 for a call, at the moment at which the app sends it.
function noteCall(known: Known, sent: Sent, findingId: string): void {
  if (sent.handler === "getFinding") {
    if (known.screen !== "FINDING") {
      breach(known, "the finding was read while its screen is not shown");
    }
    sent.endsAWrite = known.owesAReading;
    known.owesAReading = false;
    known.newestReading = sent;
    return;
  }
  if (isWriteUnderWay(known)) {
    breach(known, `I2: ${sent.handler} was sent while a write or the reading after it is under way`);
  }
  const sentBy = senderOf(sent, findingId);
  if (sentBy === undefined) {
    breach(known, `${sent.handler} was sent with a payload that is not one of this finding`);
    return;
  }
  const reach = REACH_OF_A_WRITE[sentBy];
  if (reach !== undefined) {
    known.reached.add(reach);
  }
  noteOrigin(known, sentBy);
  known.turn += 1;
  const kind = modalOfAct(sentBy);
  const modal = kind === undefined ? undefined : known.open[kind];
  if (kind !== undefined && modal !== undefined) {
    sent.ofModal = { kind, ordinal: modal.ordinal };
  }
  if (sentBy === "IMPORT") {
    // I1 for an import: what is sent is the text of the field of the modal that is open.
    if (modal === undefined) {
      breach(known, "I1: an import was sent while no modal of an import is open");
    } else if (ImportPayloadSchema.parse(sent.payload).bundleJson !== (modal.typed ?? "")) {
      breach(known, "I1: an import sent another text than the one that the open modal shows");
    }
    return;
  }
  // I3 for a write of the token: the store is as the section offered it.
  if (sentBy === "CREATE_TOKEN" && known.tokenActive) {
    breach(known, "I3: Create token was sent while a token is active");
  }
  if (sentBy === "REVOKE" && !known.tokenActive) {
    breach(known, "I3: a revocation was sent while no token is active");
  }
  if (sentBy === "RESET" || sentBy === "LOAD_SAMPLE" || sentBy === "CREATE_TOKEN" || sentBy === "REVOKE" || known.screen !== "FINDING") {
    return;
  }
  if (known.view.status !== "loaded") {
    breach(known, `I3: ${sent.handler} was sent while the screen has no finding`);
    return;
  }
  const shown = known.view.data;
  const hasItsTimeCome = shown.recovery !== undefined && new Date().toISOString() >= shown.recovery.retryNotBefore;
  switch (sentBy) {
    case "RUN_CHECK":
      if (!shown.canEdit || shown.live.targetConstraint.kind !== "ELEMENT") {
        breach(known, "I3: Run check was sent for a view that does not offer it");
      }
      return;
    case "REVALIDATE":
      if (!shown.canEdit) {
        breach(known, "I3: a revalidation was sent for a view that does not offer it");
      }
      if (modal === undefined) {
        breach(known, "I1: a revalidation was sent while no modal of a revalidation is open");
      } else {
        const payload = CheckPayloadSchema.parse(sent.payload);
        if (payload.revisionJson !== (modal.typed ?? modal.startText)) {
          breach(known, "I1: a revalidation sent another text than the one that the open modal shows");
        }
        if (payload.expectedArtifactHash !== modal.startHash) {
          breach(known, "I1: a revalidation named another artifact than the one of the view that its modal opened on");
        }
        sent.openedOn = modal.startHash;
      }
      return;
    case "CHECK_AGAIN":
      if (!shown.canCreateWorkItem || !hasItsTimeCome) {
        breach(known, "I3: Check again was sent for a view that does not offer it");
      }
      return;
    case "CONFIRM_CREATE_ANYWAY":
      if (!shown.canCreateWorkItem || !hasItsTimeCome || !needsAction(shown)) {
        breach(known, "I3: Create anyway was sent for a view that does not offer it");
      }
      return;
    default:
      if (shown.row.workItem !== "NONE" || !needsAction(shown) || !shown.canCreateWorkItem) {
        breach(known, "I3: Create work item was sent for a view that does not offer it");
      }
  }
}

// What the screen of the finding shows when everything is at rest: the answer to the reading that
// began last, and nothing of an answer to an earlier one. When nothing is under way and no modal is
// open, the buttons that depend on the view alone are there for it, and for no other. On the other
// screens, a button of a write that is drawn waits for a write and for nothing else.
function noteTheScreen(known: Known): void {
  const doc = known.documents.at(-1);
  if (doc === undefined) {
    breach(known, "the app gave no document");
    return;
  }
  if (known.screen !== "FINDING") {
    const waiting = pageOf(doc).filter(
      (element) => element.type === "Button" && element.props.isDisabled === true && [LOAD_SAMPLE_TEXT, MODALS.IMPORT.openerText, MODALS.RESET.openerText, CREATE_TOKEN_TEXT, MODALS.REVOKE.openerText].includes(ownText(element) ?? ""),
    );
    if (!isWriteUnderWay(known) && waiting.length > 0) {
      breach(known, "at rest, a button of a write of the app waits while no write is under way");
    }
    return;
  }
  const offered = new Set(offeredIn(doc).map(({ act }) => act));
  if (known.view.status === "loading") {
    if (elementsOf(doc).filter((element) => element.type === "Spinner").length !== 1 || offered.size > 0) {
      breach(known, "the screen shows more than that it is loading, before a reading was answered");
    }
    return;
  }
  if (known.view.status === "failed") {
    if (!textsOf(doc).includes(known.view.message) || offered.size > 0) {
      breach(known, "the screen does not show the failure of the newest reading alone");
    }
    return;
  }
  const shown = known.view.data;
  if (!textsOf(doc).includes(`MedicationRequest.dosageInstruction on artifact revision ${shown.live.artifactHash.slice(0, 12)}`) || textsOf(doc, "Lozenge").at(0) !== VERDICT_LABELS[shown.row.verdict]) {
    breach(known, "the screen does not show the finding of the newest reading");
  }
  if (!isWriteUnderWay(known) && known.open.REVALIDATION === undefined && known.open.QUESTION === undefined) {
    const hasItsTimeCome = shown.recovery !== undefined && new Date().toISOString() >= shown.recovery.retryNotBefore;
    const expected: [Act, boolean][] = [
      ["RUN_CHECK", shown.canEdit && shown.live.targetConstraint.kind === "ELEMENT"],
      ["OPEN_REVALIDATION", shown.canEdit],
      ["CREATE", shown.row.workItem === "NONE" && needsAction(shown) && shown.canCreateWorkItem],
      ["CHECK_AGAIN", shown.canCreateWorkItem && hasItsTimeCome],
      ["ASK_CREATE_ANYWAY", shown.canCreateWorkItem && hasItsTimeCome && needsAction(shown)],
    ];
    for (const [act, isExpected] of expected) {
      if (offered.has(act) !== isExpected) {
        breach(known, `at rest, ${act} is ${offered.has(act) ? "" : "not "}offered for a view that does ${isExpected ? "" : "not "}offer it`);
      }
    }
  }
}

// Of the mounting that is shown and of the past: see From.
function isStaleHere(known: Known, offer: Offer): boolean {
  if (offer.mount !== known.mount) {
    return false;
  }
  return modalOfAct(offer.act) === undefined ? OF_THE_PAGE_OF_A_FINDING.includes(offer.act) && offer.turn !== known.turn : offer.session !== sessionNowOf(known, offer.act);
}

function callbackFor(known: Known, act: Act, from: From): Offer | undefined {
  const held = known.offers.filter((offer) => offer.act === act);
  switch (from) {
    case "NOW":
      return held.filter((offer) => offer.document === known.documents.length - 1).at(0);
    case "LAST_OFFERED":
      return held.at(-1);
    case "FIRST_OFFERED":
      return held.at(0);
    case "STALE_HERE":
      return held.filter((offer) => isStaleHere(known, offer)).at(-1);
    case "OF_ANOTHER_MOUNT":
      return held.filter((offer) => offer.mount !== known.mount).at(-1);
  }
}

// Another screen is shown: the one before it is taken away, and this one has a mounting of its
// own. The modals of the screen that is left close with it. They are not gone at once: when the
// sample is loaded, one document still has Onboarding, with a modal of an import that is open.
// A reading of a finding that is left holds no button any more; the screen of a finding begins as
// loading and reads for itself.
function arrives(known: Known, screen: Screen, permissionsNow: string): void {
  if (known.screen === "FINDING") {
    known.permissionsWhenLeft = permissionsNow;
    known.owesAReading = false;
    known.newestReading = undefined;
    for (const sent of known.inFlight) {
      sent.endsAWrite = false;
    }
  }
  known.screen = screen;
  known.mountsBegun += 1;
  known.mount = known.mountsBegun;
  known.turn += 1;
  for (const kind of MODAL_KINDS) {
    known.mayClose.add(kind);
  }
  if (screen !== "FINDING") {
    return;
  }
  known.view = { status: "loading" };
  known.findingsShown += 1;
  if (known.inFlight.some((sent) => ["loadSample", "importBundle", "resetDemo", "createCiToken", "revokeCiToken"].includes(sent.handler))) {
    known.reached.add("a finding was opened while a write of another screen was under way");
  }
  if (known.findingsShown === 1) {
    return;
  }
  known.reached.add("the finding was opened again");
  if (permissionsNow !== known.permissionsWhenLeft) {
    known.reached.add("the finding was opened again after its permissions changed");
  }
  if (known.inFlight.some((sent) => sent.handler !== "getFinding")) {
    known.reached.add("the finding was opened again while a write was under way");
  }
}

const rootsOfEarlierRuns = new Set<unknown>();
let rootOfThisRun: unknown = undefined;

// Lets everything that was begun come to rest: the promises of the handlers, the calls that the
// screen sends some promises after a click, and the effects of the reconciler. When two turns of
// the event loop pass without anything that the host sees, and every reading of the screen of the
// assessment was answered, nothing is on its way.
async function comesToRest(known: Known): Promise<void> {
  let seen = -1;
  let turnsWithoutProgress = 0;
  for (let turn = 0; turnsWithoutProgress < 2 || known.elsewhere > 0; turn += 1) {
    if (turn > 200) {
      throw new Error("the app did not come to rest");
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    turnsWithoutProgress = known.progress === seen ? turnsWithoutProgress + 1 : 0;
    seen = known.progress;
  }
}

const INSPECT: Step = { do: "inspect" };
const ANSWER_ALL: Step = { do: "answerAll" };

// One run: the finding in its beginning, the app on its screen, and every step with its checks.
// What is given back are the breaches of I1, I2 and I3, and of what the screen shows, in their
// order, and what the run came to.
async function runOf({ beginning, steps }: Scenario): Promise<{ breaches: string[]; reached: Set<Reach> }> {
  rootsOfEarlierRuns.add(rootOfThisRun);
  const start = FIRST_RUN + runsBegun * DAY;
  runsBegun += 1;
  vi.setSystemTime(new Date(start));
  const permissions = [...ADMIN];
  const kv = fakeKv();
  const newGeneration = seqGen();
  const jira = fakeJira({ permissions });
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
    jira: jira.client,
    // One clock for the resolver and for the screen.
    now: () => new Date().toISOString(),
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };

  // The beginning is made with the handlers, as a user of another tab would have made it.
  await HANDLERS.loadSample(deps, request({}));
  const findingId = (await (await deps.repoFor("10000")).listAssessments()).at(0)?.mappings.find((candidate) => candidate.artifactName === "case-t")?.findingId;
  if (findingId === undefined) {
    throw new Error("the sample has no finding of case-t");
  }
  // What the first check of a POST of the CI gate writes for a revision of case-t.
  const sendsFromAPipeline = async (draft: "FIXED" | "MISSING"): Promise<void> => {
    await runCheck({ repo: await deps.repoFor("10000"), now: deps.now }, findingId, { accountId: CI_ACTOR_ID }, JSON.parse(DRAFTS[draft]));
  };
  vi.setSystemTime(new Date(start + MINUTE));
  if (beginning !== "REVALIDATION_REQUIRED") {
    await HANDLERS.runCheck(deps, request({ findingId }));
  }
  if (beginning === "OUTCOME_OPEN_WITHOUT_AN_ISSUE") {
    jira.failNext("createIssue", new JiraError(504, "synthetic gateway timeout"));
  }
  if (beginning === "OUTCOME_OPEN_WITH_AN_ISSUE") {
    jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
  }
  if (beginning !== "REVALIDATION_REQUIRED" && beginning !== "CONFLICT") {
    await HANDLERS.createRemediation(deps, request({ findingId }));
  }
  // The time from which the buttons of an open outcome work has come.
  vi.setSystemTime(new Date(start + 30 * MINUTE));

  const known: Known = {
    documents: [],
    offers: [],
    inFlight: [],
    elsewhere: 0,
    screen: "HOME",
    mount: 1,
    mountsBegun: 1,
    findingsShown: 0,
    permissionsWhenLeft: "",
    turn: 0,
    newestReading: undefined,
    view: { status: "loading" },
    owesAReading: false,
    open: {},
    mayClose: new Set(),
    sessionsOpened: 0,
    handed: undefined,
    atStep: { REVALIDATION: 0, QUESTION: 0, IMPORT: 0, RESET: 0, REVOKE: 0 },
    progress: 0,
    breaches: [],
    reached: new Set(),
    tokenActive: false,
  };

  host.command = (name, data) => {
    // The app asks once whether Rovo is enabled. That is no part of the rules, so it is answered at
    // once, as on a site without Rovo, and is no progress of a run.
    if (name === "isRovoEnabled") {
      return false;
    }
    known.progress += 1;
    if (name === "reconcile") {
      const { forgeDoc } = z.looseObject({ forgeDoc: z.unknown() }).parse(data);
      if (!rootsOfEarlierRuns.has(forgeDoc)) {
        rootOfThisRun = forgeDoc;
        // The reconciler changes the document that it has sent, so it is kept as it is now.
        noteDocument(known, ForgeDocSchema.parse(forgeDoc));
      }
      return undefined;
    }
    if (name !== "invoke") {
      throw new Error(`the host has no answer to ${name}`);
    }
    const { functionKey, payload } = InvokeSchema.parse(data);
    if (functionKey === "listAssessments" || functionKey === "getAssessment" || functionKey === "getCiGate") {
      // The screen of the assessment is no part of the rules, so its readings are answered at once,
      // and so is the reading of the token in Settings. A call without a payload reaches the
      // resolver with an empty object.
      known.elsewhere += 1;
      return HANDLERS[functionKey](deps, request(payload ?? {})).then((answer) => {
        known.elsewhere -= 1;
        known.progress += 1;
        return answer;
      });
    }
    return new Promise((resolve, reject) => {
      const sent: Sent = { handler: functionKey, payload, answer: undefined, give: resolve, lose: reject, endsAWrite: false, ofModal: undefined, openedOn: undefined };
      noteCall(known, sent, findingId);
      known.inFlight.push(sent);
    });
  };

  function permissionsNow(): string {
    return [...permissions].sort().join(" ");
  }

  // The artifact of case-t that the store has now.
  async function storedArtifactOfCaseT(): Promise<string | undefined> {
    const assessments = await (await deps.repoFor("10000")).listAssessments();
    return assessments.flatMap(({ mappings }) => mappings).find((mapping) => mapping.findingId === findingId)?.artifactHash;
  }

  // A revalidation that its handler did is one of the artifact that its modal opened on, whatever
  // another writer stored while the modal was open.
  async function revalidates(sent: Sent, openedOn: string): Promise<unknown> {
    const replaced = await storedArtifactOfCaseT();
    const answer = await HANDLERS[sent.handler](deps, request(sent.payload ?? {}));
    if (AnswerSchema.parse(answer).ok && replaced !== openedOn) {
      breach(known, "I1: a revalidation replaced another artifact than the one of the view that its modal opened on");
    }
    return answer;
  }

  // The handler of a call runs once, when the host first lets it.
  function runs(sent: Sent): Promise<unknown> {
    sent.answer ??= (sent.openedOn === undefined ? HANDLERS[sent.handler](deps, request(sent.payload ?? {})) : revalidates(sent, sent.openedOn)).then(async (answer) => {
      if (sent.handler === "createCiToken" || sent.handler === "revokeCiToken") {
        known.tokenActive = (await tokenStateOf(deps.ci.kv, "10000")).state === "ACTIVE";
      }
      known.progress += 1;
      return answer;
    });
    return sent.answer;
  }

  // The answer is given, or lost: the bridge rejects the call after its handler has run. With it
  // what the host knows of the screen changes first. The view is the one of the reading that began
  // last. A write is followed by a reading of the finding that is shown, whatever its answer says,
  // also when the screen before it sent the write; when no finding is shown, the write is over with
  // its answer. The sample, an import and a reset that were done take the user to the assessments.
  async function settles(sent: Sent, isLost: boolean): Promise<void> {
    const answered = AnswerSchema.parse(await runs(sent));
    known.mayClose = new Set();
    known.inFlight.splice(known.inFlight.indexOf(sent), 1);
    const isDone = answered.ok && !isLost;
    if (sent.handler === "getFinding") {
      if (sent === known.newestReading) {
        if (answered.ok && !isLost) {
          known.view = { status: "loaded", data: ViewSchema.parse(answered.data) };
        } else {
          known.view = { status: "failed", message: answered.ok ? COULD_NOT_COMPLETE : isLost ? COULD_NOT_COMPLETE : answered.error.message };
          known.reached.add("a reading failed");
          // The text of the failure takes the place of the page, and of its modals.
          known.mayClose.add("REVALIDATION").add("QUESTION");
        }
      }
    } else {
      if (isLost) {
        known.reached.add("the answer to a write was lost after its handler had run");
        if (known.screen === "FINDING") {
          known.reached.add("the answer to a write was lost while a finding was shown");
        }
      }
      if (isDone && sent.ofModal !== undefined && known.open[sent.ofModal.kind]?.ordinal === sent.ofModal.ordinal) {
        known.mayClose.add(sent.ofModal.kind);
      }
      const doc = known.documents.at(-1);
      const isOnboarding = doc !== undefined && pageOf(doc).some((element) => element.type === "Button" && ownText(element) === LOAD_SAMPLE_TEXT);
      const isOfTheApp = sent.handler === "loadSample" || sent.handler === "importBundle" || sent.handler === "resetDemo";
      // The page of the assessment that was imported takes the place of Onboarding, and after a
      // reset the assessments are mounted anew. An import from the page of an assessment leaves
      // that page where it is.
      if (isDone && isOfTheApp && (known.screen !== "HOME" || sent.handler === "resetDemo" || isOnboarding)) {
        arrives(known, "HOME", permissionsNow());
      }
      known.owesAReading = known.screen === "FINDING";
    }
    if (isLost) {
      sent.lose(new Error("synthetic loss of an answer"));
    } else {
      sent.give(answered);
    }
  }

  // The callback is the one of this step, and what the run comes to by it is counted. One that the
  // host held back counts as of the past where it is: by its mounting, its modal or its turn. One
  // that does what the callback of the document of now does is not counted: it is no late callback,
  // whatever its document.
  // Cancel and Esc of the modal that is open may close it, and so may the confirmation of the
  // question of "Create anyway", which closes when its call is sent.
  function hands(offer: Offer): void {
    known.handed = offer;
    const kind = modalOfAct(offer.act);
    const isOfAnotherMount = offer.mount !== known.mount;
    if (kind !== undefined && !isOfAnotherMount && offer.session === known.open[kind]?.ordinal) {
      if (offer.act === MODALS[kind].cancel || offer.act === MODALS[kind].close || offer.act === "CONFIRM_CREATE_ANYWAY") {
        known.mayClose.add(kind);
      }
      return;
    }
    if (!isOfAnotherMount && !isStaleHere(known, offer)) {
      return;
    }
    known.reached.add(isWriteUnderWay(known) ? "a callback of the past was handed over while a write was under way" : "a callback of the past was handed over while nothing was under way");
    if (offer.act === "IMPORT" || offer.act === "RESET") {
      known.reached.add("the confirmation of an import or a reset was handed over after its modal was cancelled or its screen was left");
    }
    if (offer.act === "CREATE_TOKEN" || offer.act === "REVOKE") {
      known.reached.add("Create token or the confirmation of a revocation was handed over after its modal was cancelled or its screen was left");
    }
    if (isOfAnotherMount) {
      known.reached.add(
        known.screen === "FINDING" ? "a callback of an earlier mounting was handed over while the finding is shown again" : "a callback of a screen that was left was handed over while no finding is shown",
      );
    } else if (kind === undefined) {
      known.reached.add("a click of a document that a modal or a write has replaced was handed over");
    } else if (known.open[kind] !== undefined) {
      if (offer.act === "REVALIDATE") {
        known.reached.add("Revalidate of an earlier modal was handed over while another one is open");
      } else if (offer.act === "CONFIRM_CREATE_ANYWAY") {
        known.reached.add("the confirmation of an earlier question was handed over while another one is open");
      } else if (offer.act === MODALS[kind].field) {
        known.reached.add("the field of an earlier modal was handed over while another one is open");
      } else if (offer.act === MODALS[kind].cancel || offer.act === MODALS[kind].close) {
        known.reached.add("Cancel or Esc of an earlier modal was handed over while another one is open");
      }
    }
  }

  // The text counts for the modal that is open when it is typed into the field of that modal.
  function typesInto(kind: "REVALIDATION" | "IMPORT", act: Act, text: string, from: From): void {
    const field = callbackFor(known, act, from);
    if (field === undefined) {
      return;
    }
    hands(field);
    const modal = known.open[kind];
    if (modal !== undefined && field.mount === known.mount && field.session === modal.ordinal) {
      modal.typed = text;
    }
    field.callback({ target: { value: text } });
  }

  async function takes(step: Step): Promise<void> {
    known.handed = undefined;
    known.mayClose = new Set();
    known.atStep = {
      REVALIDATION: known.open.REVALIDATION?.ordinal ?? 0,
      QUESTION: known.open.QUESTION?.ordinal ?? 0,
      IMPORT: known.open.IMPORT?.ordinal ?? 0,
      RESET: known.open.RESET?.ordinal ?? 0,
      REVOKE: known.open.REVOKE?.ordinal ?? 0,
    };
    const doc = known.documents.at(-1);
    switch (step.do) {
      case "act": {
        const offered = callbackFor(known, step.act, step.from);
        if (offered !== undefined) {
          hands(offered);
          if (step.act === "CLOSE_REVALIDATION" && step.from === "NOW" && known.inFlight.some((sent) => sent.handler === "runCheck")) {
            known.reached.add("the modal of a revalidation was closed while its check was under way");
          }
          offered.callback();
        }
        return;
      }
      case "type":
        typesInto("REVALIDATION", "TYPE", DRAFTS[step.draft], step.from);
        return;
      case "typeBundle":
        typesInto("IMPORT", "TYPE_BUNDLE", BUNDLES[step.bundle], step.from);
        return;
      case "run": {
        const sent = known.inFlight.filter((candidate) => candidate.handler === step.handler && candidate.answer === undefined).at(step.nth);
        if (sent !== undefined) {
          await runs(sent);
        }
        return;
      }
      case "answer":
      case "lose": {
        const sent = known.inFlight.filter((candidate) => candidate.handler === step.handler).at(step.nth);
        if (sent !== undefined) {
          await settles(sent, step.do === "lose");
        }
        return;
      }
      case "answerAll":
        for (let given = 0; known.inFlight.length > 0; given += 1) {
          const oldest = known.inFlight.at(0);
          if (oldest === undefined || given > 200) {
            throw new Error("the calls of the app do not end");
          }
          await settles(oldest, false);
          await comesToRest(known);
        }
        return;
      case "failNextPermissions":
        jira.failNext("myPermissions", new JiraError(503, "synthetic outage"));
        return;
      case "revoke":
        permissions.splice(0, permissions.length, ...permissions.filter((permission) => permission !== step.permission));
        return;
      case "grantAll":
        permissions.splice(0, permissions.length, ...ADMIN);
        return;
      case "wait":
        vi.setSystemTime(new Date(Date.now() + 2 * MINUTE));
        vi.advanceTimersByTime(1_000);
        return;
      case "checkInAnotherTab":
        await HANDLERS.runCheck(deps, request({ findingId }));
        return;
      case "sendFromAPipeline":
        await sendsFromAPipeline(step.draft);
        return;
      case "go": {
        const button = doc === undefined ? undefined : enabledButton(elementsOf(doc), PLACES[step.to]);
        if (button === undefined) {
          throw new Error(`the app has no button ${PLACES[step.to]}`);
        }
        const to: Screen = step.to === "SETTINGS" ? "SETTINGS" : "HOME";
        const kept = step.thenAtOnce === undefined || known.screen === to ? undefined : callbackFor(known, step.thenAtOnce, "LAST_OFFERED");
        if (known.screen === "FINDING") {
          known.reached.add(step.to === "SETTINGS" ? "the finding was left for Settings" : "the finding was left for Assessments");
        }
        if (known.screen !== to) {
          if (known.inFlight.some((sent) => sent.handler !== "getFinding")) {
            known.reached.add(to === "SETTINGS" ? "Settings was opened while a write was under way" : "the assessments were opened while a write was under way");
          }
          // Before the click: the documents that it brings are of the screen that it goes to.
          arrives(known, to, permissionsNow());
        }
        button();
        if (kept !== undefined) {
          known.reached.add("a callback was handed over in the turn in which its screen was left");
          hands(kept);
          kept.callback();
        }
        return;
      }
      case "inspect": {
        if (known.screen !== "HOME" || doc === undefined) {
          return;
        }
        if (inspectOfCaseT(doc) === undefined) {
          const chooseTheSample = choiceOfTheSample(doc);
          if (chooseTheSample === undefined) {
            return;
          }
          chooseTheSample();
          await comesToRest(known);
        }
        const shown = known.documents.at(-1);
        const inspect = shown === undefined ? undefined : inspectOfCaseT(shown);
        if (inspect !== undefined) {
          arrives(known, "FINDING", permissionsNow());
          inspect();
        }
        return;
      }
    }
  }

  ForgeReconciler.render(createElement(StrictMode, null, createElement(App)));
  await comesToRest(known);
  // Home shows the sample, and the run begins on the finding of case-t. Every call is answered
  // after the last step, so that every write comes to its end.
  for (const step of [INSPECT, ...steps, ANSWER_ALL]) {
    await takes(step);
    await comesToRest(known);
    if (known.findingsShown === 0) {
      throw new Error("the app did not show the row of case-t");
    }
    noteTheScreen(known);
  }
  if (known.owesAReading) {
    breach(known, "a write was answered and the finding was not read again");
  }
  return { breaches: known.breaches, reached: known.reached };
}

function act(which: Click, from: From = "NOW"): Step {
  return { do: "act", act: which, from };
}

function types(text: Draft, from: From = "NOW"): Step {
  return { do: "type", draft: text, from };
}

function typesBundle(text: Bundle, from: From = "NOW"): Step {
  return { do: "typeBundle", bundle: text, from };
}

function go(to: Place): Step {
  return { do: "go", to };
}

// The reading of the screen that was mounted last is answered.
const READS_FIRST: Step = { do: "answer", handler: "getFinding", nth: -1 };

const click = fc.constantFrom<Click>(...CLICKS_OF_A_FINDING);
const clickOfTheApp = fc.constantFrom<Click>(...CLICKS_OF_THE_APP);
const draft = fc.constantFrom<Draft>("FIXED", "MISSING", "NOTED", "NO_JSON");
const bundle = fc.constantFrom<Bundle>("TIGHTENING", "TIGHTENING", "NO_JSON");
const late = fc.constantFrom<From>("LAST_OFFERED", "FIRST_OFFERED", "STALE_HERE", "OF_ANOTHER_MOUNT");
const handler = fc.constantFrom<Handler>("getFinding", "runCheck", "createRemediation");
const writeOfTheApp = fc.constantFrom<Handler>("loadSample", "importBundle", "resetDemo", "createCiToken", "revokeCiToken");
const nth = fc.constantFrom(0, 0, 0, 1);
const place = fc.constantFrom<Place>("ASSESSMENTS", "SETTINGS");
// What changes of the permissions of the user while the finding is not shown.
const permissionChange = fc.constantFrom<Step[]>([], [], [{ do: "revoke", permission: "CREATE_ISSUES" }], [{ do: "revoke", permission: "ADMINISTER_PROJECTS" }], [{ do: "grantAll" }]);

// From the finding to the assessment, by the way of Settings or not, and back to the finding.
function reopens(by: Place, between: Step[], reads: boolean): Step[] {
  return [go(by), ...(by === "SETTINGS" ? [go("ASSESSMENTS")] : []), ...between, INSPECT, ...(reads ? [READS_FIRST] : [])];
}

// The buttons of the page that begin a write or the modal of one.
const pageClick = fc.constantFrom<Click>("RUN_CHECK", "OPEN_REVALIDATION", "CREATE", "CHECK_AGAIN", "ASK_CREATE_ANYWAY");
// A callback that the host keeps of a screen, and what is done on the screen before, so that the
// callback is there: a button of the page, Revalidate of the modal that is open, or the
// confirmation of the question that is open.
type Kept = { before: Step[]; which: Click };
const kept: fc.Arbitrary<Kept> = fc.oneof(
  { weight: 3, arbitrary: pageClick.map((which): Kept => ({ before: [], which })) },
  { weight: 2, arbitrary: fc.option(draft, { nil: undefined }).map((text): Kept => ({ before: [act("OPEN_REVALIDATION"), ...(text === undefined ? [] : [types(text)])], which: "REVALIDATE" })) },
  { weight: 1, arbitrary: fc.constant<Kept>({ before: [act("ASK_CREATE_ANYWAY")], which: "CONFIRM_CREATE_ANYWAY" }) },
);

// A write of the screen of a finding, sent from where the finding is shown.
const writeOfAFinding = fc.constantFrom<Click>("RUN_CHECK", "REVALIDATE", "CREATE", "CHECK_AGAIN").map((write): Step[] => [...(write === "REVALIDATE" ? [act("OPEN_REVALIDATION")] : []), act(write)]);
// The modal of a reset or of an import, opened on its screen, with what closes it and what its
// confirmation is.
type ModalOfTheApp = { opens: Step[]; confirm: Click; cancel: Click; close: Click };
const RESET_MODAL: ModalOfTheApp = { opens: [go("SETTINGS"), act("OPEN_RESET")], confirm: "RESET", cancel: "CANCEL_RESET", close: "CLOSE_RESET" };
// The modal of a revocation opens where a token is. Where there is one already, Create token is not
// on the page, and its click does nothing.
const REVOKE_MODAL: ModalOfTheApp = {
  opens: [go("SETTINGS"), act("CREATE_TOKEN"), { do: "answer", handler: "createCiToken", nth: 0 }, act("OPEN_REVOKE")],
  confirm: "REVOKE",
  cancel: "CANCEL_REVOKE",
  close: "CLOSE_REVOKE",
};
const modalOfTheApp: fc.Arbitrary<ModalOfTheApp> = fc.oneof(
  fc.constant(RESET_MODAL),
  fc.constant(REVOKE_MODAL),
  bundle.map((text): ModalOfTheApp => ({ opens: [go("ASSESSMENTS"), act("OPEN_IMPORT"), typesBundle(text)], confirm: "IMPORT", cancel: "CANCEL_IMPORT", close: "CLOSE_IMPORT" })),
);
// The way back to the finding from wherever the run is: everything is answered, the sample is
// loaded where a reset has left none, and the finding is opened. Without it a run that has reset
// the data, or has left the finding, makes its other steps on a screen that does not offer them.
const BACK_TO_THE_FINDING: Step[] = [go("ASSESSMENTS"), ANSWER_ALL, act("LOAD_SAMPLE"), ANSWER_ALL, INSPECT, READS_FIRST];
// Whether a way of the user through the other screens ends on the finding again.
const returns = fc.constantFrom(true, true, false).map((comesBack) => (comesBack ? BACK_TO_THE_FINDING : []));
// Settings is left for the assessments, and Create token of Settings is handed over in the turn of
// that click.
const LEAVES_SETTINGS_WITH_CREATE_TOKEN: Step = { do: "go", to: "ASSESSMENTS", thenAtOnce: "CREATE_TOKEN" };

// What a run is made of. A step on its own is drawn as often as not for a moment at which the
// screen does not offer it, so the ways of a user through the app are drawn as wholes too: a
// revalidation with or without a change, whose modal is left open or closed with Esc while the
// check is under way, the question of "Create anyway" with its answer, and the way out of the
// finding and back, at once or after a write was sent or the permissions changed. A click that
// arrives late is as likely as one on the document of now. One that is of the past only after
// something else happened is drawn as a whole with it: of a screen that was left, of a modal that
// was closed and opened again, and of a document of the page from before a write that is over.
const phrase: fc.Arbitrary<Step[]> = fc.oneof(
  { weight: 8, arbitrary: click.map((which) => [act(which)]) },
  { weight: 8, arbitrary: fc.tuple(click, late).map(([which, whence]) => [act(which, whence)]) },
  { weight: 3, arbitrary: fc.tuple(draft, fc.constantFrom<From>("NOW", "LAST_OFFERED", "FIRST_OFFERED", "STALE_HERE", "OF_ANOTHER_MOUNT")).map(([text, whence]) => [types(text, whence)]) },
  {
    weight: 5,
    arbitrary: fc
      .tuple(fc.option(draft, { nil: undefined }), fc.boolean())
      .map(([text, closes]) => [act("OPEN_REVALIDATION"), ...(text === undefined ? [] : [types(text)]), act("REVALIDATE"), ...(closes ? [act("CLOSE_REVALIDATION")] : [])]),
  },
  { weight: 3, arbitrary: fc.boolean().map((confirms) => [act("ASK_CREATE_ANYWAY"), act(confirms ? "CONFIRM_CREATE_ANYWAY" : "CANCEL_QUESTION")]) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("run" as const), handler, nth }).map((run): Step[] => [run]) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant("answer" as const), handler, nth }).map((answer): Step[] => [answer]) },
  { weight: 5, arbitrary: fc.constant<Step[]>([ANSWER_ALL]) },
  { weight: 2, arbitrary: fc.constant<Step[]>([{ do: "failNextPermissions" }]) },
  // A write is answered, and the reading after it fails.
  {
    weight: 3,
    arbitrary: fc.constantFrom<Handler>("runCheck", "createRemediation").map((write): Step[] => [{ do: "answer", handler: write, nth: 0 }, { do: "failNextPermissions" }, { do: "answer", handler: "getFinding", nth: 0 }]),
  },
  { weight: 1, arbitrary: fc.constantFrom("CREATE_ISSUES" as const, "ADMINISTER_PROJECTS" as const).map((permission): Step[] => [{ do: "revoke", permission }]) },
  { weight: 1, arbitrary: fc.constant<Step[]>([{ do: "grantAll" }]) },
  { weight: 1, arbitrary: fc.constant<Step[]>([{ do: "wait" }]) },
  { weight: 1, arbitrary: fc.constant<Step[]>([{ do: "checkInAnotherTab" }]) },
  // The user goes to another screen, or presses Inspect where it is offered.
  { weight: 2, arbitrary: place.map((to) => [go(to)]) },
  { weight: 2, arbitrary: fc.constant<Step[]>([INSPECT]) },
  // The finding is left and opened again, with the same permissions or with others.
  { weight: 4, arbitrary: fc.tuple(place, permissionChange, fc.boolean()).map(([by, between, reads]) => reopens(by, between, reads)) },
  // The same while a write of the screen that is left is under way, and a click on the new screen.
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.constantFrom<Click>("RUN_CHECK", "REVALIDATE", "CREATE", "CHECK_AGAIN"), place, click)
      .map(([write, by, next]) => [...(write === "REVALIDATE" ? [act("OPEN_REVALIDATION")] : []), act(write), ...reopens(by, [], true), act(next)]),
  },
  // A callback of the screen that was left, while another screen is shown and after the finding
  // was opened again.
  { weight: 3, arbitrary: fc.tuple(kept, place).map(([{ before, which }, to]) => [...before, go(to), act(which, "LAST_OFFERED")]) },
  {
    weight: 3,
    arbitrary: fc.tuple(kept, place, permissionChange).map(([{ before, which }, by, between]) => [...before, ...reopens(by, between, true), act(which, "OF_ANOTHER_MOUNT")]),
  },
  // A click of the page that the host kept over a whole write, or over a modal that was opened and
  // closed, and hands over when the screen is at rest again.
  { weight: 2, arbitrary: fc.tuple(fc.constantFrom<Click>("RUN_CHECK", "CREATE", "CHECK_AGAIN"), pageClick).map(([write, which]) => [act(write), ANSWER_ALL, act(which, "STALE_HERE")]) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.boolean(), pageClick)
      .map(([ofTheQuestion, which]) => [
        act(ofTheQuestion ? "ASK_CREATE_ANYWAY" : "OPEN_REVALIDATION"),
        act(ofTheQuestion ? "CANCEL_QUESTION" : "CANCEL_REVALIDATION"),
        act(which, "STALE_HERE"),
      ]),
  },
  // Two sessions of a modal, and the callback of the first that sends while the second is open.
  {
    weight: 2,
    arbitrary: fc
      .option(draft, { nil: undefined })
      .map((text) => [act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), ...(text === undefined ? [] : [types(text)]), act("REVALIDATE", "STALE_HERE")]),
  },
  { weight: 4, arbitrary: fc.constant<Step[]>([act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), act("ASK_CREATE_ANYWAY"), act("CONFIRM_CREATE_ANYWAY", "STALE_HERE")]) },
  // A click on another screen than the one of a finding, of now or late.
  { weight: 2, arbitrary: fc.tuple(clickOfTheApp, fc.constantFrom<From>("NOW", "NOW", "LAST_OFFERED", "OF_ANOTHER_MOUNT")).map(([which, whence]) => [act(which, whence)]) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("answer" as const), handler: writeOfTheApp, nth: fc.constant(0) }).map((answer): Step[] => [answer]) },
  // Cancel, Esc or the field of the modal that was cancelled, handed over while the modal that was
  // opened after it is open, which then sends its own text.
  {
    weight: 3,
    arbitrary: fc
      .tuple(draft, fc.constantFrom<Step>(act("CANCEL_REVALIDATION", "STALE_HERE"), act("CLOSE_REVALIDATION", "STALE_HERE"), types("NOTED", "STALE_HERE"), types("NO_JSON", "STALE_HERE")))
      .map(([text, ofTheFirst]) => [act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), types(text), ofTheFirst, act("REVALIDATE")]),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom<Click>("CANCEL_QUESTION", "CLOSE_QUESTION")
      .map((ofTheFirst) => [act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), act("ASK_CREATE_ANYWAY"), act(ofTheFirst, "STALE_HERE"), act("CONFIRM_CREATE_ANYWAY")]),
  },
  // A write of a finding is under way when the user goes to reset, or to import. The handler of the
  // write has run or not, and the sample of after the reset is asked for.
  {
    weight: 5,
    arbitrary: fc
      .tuple(writeOfAFinding, fc.boolean(), modalOfTheApp, fc.boolean(), returns)
      .map(([write, hasRun, modal, answers, back]) => [
        ...write,
        ...(hasRun ? [{ do: "run" as const, handler: "runCheck" as const, nth: 0 }] : []),
        ...modal.opens,
        act(modal.confirm),
        ...(answers ? [ANSWER_ALL] : []),
        go("ASSESSMENTS"),
        act("LOAD_SAMPLE"),
        ...back,
      ]),
  },
  // Conversely, an import or a reset is under way, Esc has closed its modal, and the finding is
  // opened and clicked on.
  {
    weight: 4,
    arbitrary: fc.tuple(modalOfTheApp, click).map(([modal, next]) => [...modal.opens, act(modal.confirm), act(modal.close), go("ASSESSMENTS"), INSPECT, READS_FIRST, act(next)]),
  },
  // A reset or an import as a whole, answered or not, and a reset with the sample after it.
  { weight: 3, arbitrary: fc.tuple(modalOfTheApp, fc.boolean(), returns).map(([modal, answers, back]) => [...modal.opens, act(modal.confirm), ...(answers ? [ANSWER_ALL] : []), ...back]) },
  { weight: 3, arbitrary: fc.constant<Step[]>([...RESET_MODAL.opens, act("RESET"), ...BACK_TO_THE_FINDING]) },
  { weight: 5, arbitrary: fc.constant<Step[]>(BACK_TO_THE_FINDING) },
  // The confirmation of a modal that was cancelled, handed over on its screen, on another one, or
  // while a write of the finding is under way. On another screen the modal may also have been left
  // open: then its screen was taken away, and its session was never closed.
  {
    weight: 5,
    arbitrary: fc
      .tuple(modalOfTheApp, fc.constantFrom("HERE" as const, "ELSEWHERE" as const, "UNDER_A_WRITE" as const), writeOfAFinding, returns, fc.boolean())
      .map(([modal, where, write, back, cancels]) => [
        ...modal.opens,
        ...(cancels || where === "HERE" ? [act(modal.cancel)] : []),
        ...(where === "HERE" ? [] : [go("ASSESSMENTS"), INSPECT, READS_FIRST]),
        ...(where === "UNDER_A_WRITE" ? write : []),
        act(modal.confirm, "LAST_OFFERED"),
        ...(where === "HERE" ? back : []),
      ]),
  },
  // Two sessions of a modal of the app, and a callback of the first while the second is open; and
  // a second click on the confirmation, which arrives while its call is under way.
  {
    weight: 3,
    arbitrary: fc
      .tuple(modalOfTheApp, fc.constantFrom<"confirm" | "cancel" | "close">("confirm", "cancel", "close"), returns)
      .map(([modal, which, back]) => [...modal.opens, act(modal.cancel), ...modal.opens, act(modal[which], "STALE_HERE"), act(modal.confirm), ...back]),
  },
  {
    weight: 1,
    arbitrary: fc.constant<Step[]>([go("ASSESSMENTS"), act("OPEN_IMPORT"), act("CANCEL_IMPORT"), act("OPEN_IMPORT"), typesBundle("TIGHTENING"), typesBundle("NO_JSON", "STALE_HERE"), act("OPEN_IMPORT", "LAST_OFFERED"), act("IMPORT"), ...BACK_TO_THE_FINDING]),
  },
  { weight: 2, arbitrary: fc.tuple(modalOfTheApp, returns).map(([modal, back]) => [...modal.opens, act(modal.confirm), act(modal.confirm, "LAST_OFFERED"), ...back]) },
  // The answer to a write is lost after its handler has run, on the screen that sent it or on the
  // one that was mounted meanwhile, and the finding is then clicked on.
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom<Handler>("runCheck", "createRemediation", "getFinding", "importBundle", "resetDemo", "loadSample", "createCiToken", "revokeCiToken"), nth)
      .map(([lost, which]): Step[] => [{ do: "lose", handler: lost, nth: which }]),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.constantFrom<Click>("RUN_CHECK", "REVALIDATE", "CREATE"), fc.option(place, { nil: undefined }), pageClick)
      .map(([write, by, next]): Step[] => [
        ...(write === "REVALIDATE" ? [act("OPEN_REVALIDATION"), types("FIXED")] : []),
        act(write),
        ...(by === undefined ? [] : [...(write === "REVALIDATE" ? [act("CLOSE_REVALIDATION")] : []), ...reopens(by, [], true)]),
        { do: "lose", handler: write === "CREATE" ? "createRemediation" : "runCheck", nth: 0 },
        act(next),
        ...(write === "REVALIDATE" ? [ANSWER_ALL, act("OPEN_REVALIDATION"), act("REVALIDATE")] : []),
      ]),
  },
  // A callback of the screen that is left, handed over in the turn of the click that leaves it.
  { weight: 3, arbitrary: fc.tuple(kept, place, returns).map(([{ before, which }, to, back]): Step[] => [...before, { do: "go", to, thenAtOnce: which }, ...back]) },
  // The button of the sample of an Onboarding that was left.
  { weight: 1, arbitrary: fc.constant<Step[]>([...RESET_MODAL.opens, act("RESET"), ANSWER_ALL, go("SETTINGS"), act("LOAD_SAMPLE", "LAST_OFFERED"), ...BACK_TO_THE_FINDING]) },
  // A token is created, answered or not.
  { weight: 3, arbitrary: fc.tuple(fc.boolean(), returns).map(([answers, back]) => [go("SETTINGS"), act("CREATE_TOKEN"), ...(answers ? [ANSWER_ALL] : []), ...back]) },
  // Create token of a Settings that was left, handed over in the turn of the click that left it or
  // later.
  { weight: 2, arbitrary: fc.tuple(fc.boolean(), returns).map(([atOnce, back]) => [go("SETTINGS"), ...(atOnce ? [LEAVES_SETTINGS_WITH_CREATE_TOKEN] : [go("ASSESSMENTS"), act("CREATE_TOKEN", "LAST_OFFERED")]), ...back]) },
  // The answer to a write of the token is lost after its handler has run, and the same write is
  // asked for again: the store has what the handler wrote, and the section has to show it.
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.boolean(), returns)
      .map(([revokes, back]) =>
        revokes
          ? [...REVOKE_MODAL.opens, act("REVOKE"), { do: "lose" as const, handler: "revokeCiToken" as const, nth: 0 }, act("REVOKE"), ...back]
          : [go("SETTINGS"), act("CREATE_TOKEN"), { do: "lose" as const, handler: "createCiToken" as const, nth: 0 }, act("CREATE_TOKEN"), ...back],
      ),
  },
);
// How a run opens: the first reading of the screen is answered, or it is left to the steps.
const opening = fc.oneof({ weight: 7, arbitrary: fc.constant<Step[]>([ANSWER_ALL]) }, { weight: 1, arbitrary: fc.constant<Step[]>([]) });
// The option size "max": without it fast-check 4.11 draws at most 2 * minLength + 10 phrases,
// whatever maxLength says (maxLengthFromMinLength, size "small"). So 16 phrases were 12.
const scenario: fc.Arbitrary<Scenario> = fc.record({
  beginning: fc.constantFrom<Beginning>(...BEGINNINGS),
  steps: fc.tuple(opening, fc.array(phrase, { minLength: 1, maxLength: 20, size: "max" })).map(([first, rest]) => [...first, ...rest.flat()]),
});

// Fixed orders, as steps, which the runs below are also given as examples. A click on a button that
// was enabled is LAST_OFFERED here: on a screen that still offers the button that is the document
// of now, and on a screen that no longer offers it, it is a click that arrives late. Among them are
// a modal that is open when its screen is left, and the order in which a modal went while its
// session stayed.
const FIXED_ORDERS: { name: string; scenario: Scenario }[] = [
  {
    // The reading after Create work item fails while a revalidation and a Run check are under way,
    // and the reading after it succeeds. A screen that forgot the revalidation would let its modal
    // open on the artifact of before, and a revalidation without a change would send that one.
    name: "a reading that fails while a revalidation is under way",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        act("CLOSE_REVALIDATION"),
        act("RUN_CHECK", "LAST_OFFERED"),
        { do: "run", handler: "runCheck", nth: 1 },
        act("CREATE", "LAST_OFFERED"),
        { do: "answer", handler: "createRemediation", nth: 0 },
        { do: "failNextPermissions" },
        { do: "answer", handler: "getFinding", nth: 0 },
        { do: "answer", handler: "runCheck", nth: 1 },
        { do: "answer", handler: "getFinding", nth: 0 },
        act("OPEN_REVALIDATION", "LAST_OFFERED"),
        { do: "answer", handler: "runCheck", nth: 0 },
        ANSWER_ALL,
        act("REVALIDATE", "LAST_OFFERED"),
        ANSWER_ALL,
      ],
    },
  },
  {
    // The button that opens the modal is pressed late, while the revalidation of a modal that was
    // closed with Esc is under way, and Revalidate of that modal is pressed a second time after its
    // answer.
    name: "the callbacks of a modal that was closed, handed over late",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        { do: "run", handler: "runCheck", nth: 0 },
        act("CLOSE_REVALIDATION"),
        act("OPEN_REVALIDATION", "FIRST_OFFERED"),
        ANSWER_ALL,
        act("REVALIDATE", "FIRST_OFFERED"),
        ANSWER_ALL,
      ],
    },
  },
  {
    // The question of "Create anyway" is asked while a revalidation is under way, the user loses
    // the permission to create issues, and the confirmation is pressed late.
    name: "a confirmation of Create anyway that arrives after the permission is gone",
    scenario: {
      beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("MISSING"),
        act("REVALIDATE"),
        act("CLOSE_REVALIDATION"),
        act("ASK_CREATE_ANYWAY", "LAST_OFFERED"),
        { do: "revoke", permission: "CREATE_ISSUES" },
        ANSWER_ALL,
        act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"),
        ANSWER_ALL,
      ],
    },
  },
  {
    // The same confirmation in an order that needs no second operation: the question is asked and
    // cancelled, Check again is refused for the permission that is gone, and the confirmation of
    // the question that was cancelled is pressed late.
    name: "one operation at a time: the confirmation of a question that was cancelled",
    scenario: {
      beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE",
      steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), { do: "revoke", permission: "CREATE_ISSUES" }, act("CHECK_AGAIN"), ANSWER_ALL, act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // A revalidation is sent and held, Esc closes its modal, and the finding is left and opened
    // again. On the screen that was mounted anew the modal is opened and Revalidate is pressed
    // without a change, which must send no second check beside the first. Then what was sent is
    // answered, and a revalidation without a change has to keep the newest artifact.
    name: "the finding is opened again while a revalidation is under way",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        act("CLOSE_REVALIDATION"),
        go("ASSESSMENTS"),
        INSPECT,
        READS_FIRST,
        act("OPEN_REVALIDATION"),
        act("REVALIDATE"),
        { do: "answer", handler: "runCheck", nth: 0 },
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        act("REVALIDATE"),
        ANSWER_ALL,
      ],
    },
  },
  {
    // The click on "Create work item" is kept, the user opens Settings, and the click is handed
    // over; it must not create MHI-1.
    name: "Create work item of a screen that was left for Settings",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, go("SETTINGS"), act("CREATE", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    name: "Revalidate of a modal whose screen was taken away",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), types("FIXED"), go("SETTINGS"), act("REVALIDATE", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    name: "the confirmation of Create anyway after the user went to another screen",
    scenario: { beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE", steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), go("ASSESSMENTS"), act("CONFIRM_CREATE_ANYWAY", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    // The screen that is shown now is of a user who cannot create issues, and has no such button.
    name: "Create work item of the screen before, after the finding was opened again without CREATE_ISSUES",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, go("ASSESSMENTS"), { do: "revoke", permission: "CREATE_ISSUES" }, INSPECT, ANSWER_ALL, act("CREATE", "OF_ANOTHER_MOUNT"), ANSWER_ALL],
    },
  },
  {
    // Question A is asked and cancelled, question B is asked, and the confirmation of A is handed
    // over.
    name: "the confirmation of a question that was cancelled, while the next question is open",
    scenario: {
      beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE",
      steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), act("ASK_CREATE_ANYWAY"), act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // The same with two modals of a revalidation: B has another text when Revalidate of A arrives.
    name: "Revalidate of a modal that was cancelled, while the next modal is open with another text",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), types("FIXED"), act("REVALIDATE", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // A button of the page belongs to the document that drew it. The click on "Run check" is of
    // before the check, and arrives after the reading that followed it.
    name: "a click on Run check of the document before a check, handed over after the finding was read again",
    scenario: { beginning: "REVALIDATION_REQUIRED", steps: [ANSWER_ALL, act("RUN_CHECK"), ANSWER_ALL, act("RUN_CHECK", "FIRST_OFFERED"), ANSWER_ALL] },
  },
  {
    // A revalidation is sent and held, Esc closes its modal, and the user goes to reset the demo
    // data, load the sample again and open its finding. Then the revalidation is answered.
    name: "a reset and the sample after it, while a revalidation is under way",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        act("CLOSE_REVALIDATION"),
        ...RESET_MODAL.opens,
        act("RESET"),
        { do: "answer", handler: "resetDemo", nth: 0 },
        act("LOAD_SAMPLE"),
        { do: "answer", handler: "loadSample", nth: 0 },
        INSPECT,
        READS_FIRST,
        { do: "answer", handler: "runCheck", nth: 0 },
        ANSWER_ALL,
      ],
    },
  },
  {
    // The same with "Create work item", whose handler has begun: MHI-1 was linked to the finding of
    // the new dataset.
    name: "a reset and the sample after it, while Create work item is under way",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("CREATE"),
        ...RESET_MODAL.opens,
        act("RESET"),
        { do: "answer", handler: "resetDemo", nth: 0 },
        act("LOAD_SAMPLE"),
        { do: "answer", handler: "loadSample", nth: 0 },
        INSPECT,
        READS_FIRST,
        { do: "answer", handler: "createRemediation", nth: 0 },
        ANSWER_ALL,
      ],
    },
  },
  {
    // The order of the row above in which the finding is opened again while a revalidation is under
    // way, up to the screen that is mounted anew. The handler of the revalidation stores the fixed
    // artifact, and the bridge loses its answer. Without a reading the screen would let its buttons
    // go, and a revalidation without a change would send the artifact of before.
    name: "the answer to a revalidation is lost after its handler stored the artifact",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        act("CLOSE_REVALIDATION"),
        go("ASSESSMENTS"),
        INSPECT,
        READS_FIRST,
        { do: "lose", handler: "runCheck", nth: 0 },
        act("OPEN_REVALIDATION", "LAST_OFFERED"),
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        act("REVALIDATE"),
        ANSWER_ALL,
      ],
    },
  },
  {
    // The same on the screen that sent the check, for a check that the resolver could not complete.
    name: "a Run check that fails is followed by a reading",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, { do: "failNextPermissions" }, act("RUN_CHECK"), { do: "answer", handler: "runCheck", nth: 0 }, act("OPEN_REVALIDATION", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    // The confirmation of a reset that was cancelled is handed over while a check of the finding is
    // under way; it must not reset the data under the check.
    name: "the confirmation of a reset that was cancelled, while a check is under way",
    scenario: {
      beginning: "REVALIDATION_REQUIRED",
      steps: [ANSWER_ALL, ...RESET_MODAL.opens, act("CANCEL_RESET"), go("ASSESSMENTS"), INSPECT, READS_FIRST, act("RUN_CHECK"), act("RESET", "LAST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // The same with the modal of an import, whose field has a bundle: the app went to the
    // assessment that was imported.
    name: "Import of a modal that was cancelled, while a check is under way",
    scenario: {
      beginning: "REVALIDATION_REQUIRED",
      steps: [ANSWER_ALL, go("ASSESSMENTS"), act("OPEN_IMPORT"), typesBundle("TIGHTENING"), act("CANCEL_IMPORT"), INSPECT, READS_FIRST, act("RUN_CHECK"), act("IMPORT", "LAST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // Modal A is opened and cancelled, modal B is opened and has the fixed artifact, and Cancel of
    // A is handed over. B stays open and sends its text.
    name: "Cancel of a modal that was cancelled, while the next modal is open",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), types("FIXED"), act("CANCEL_REVALIDATION", "FIRST_OFFERED"), act("REVALIDATE"), ANSWER_ALL],
    },
  },
  {
    // The field of A is typed into while B is open. What B sends is its own text.
    name: "the field of a modal that was cancelled, while the next modal is open",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), types("FIXED"), types("NOTED", "FIRST_OFFERED"), act("REVALIDATE"), ANSWER_ALL],
    },
  },
  {
    // The click on "Create work item" is handed over in the turn in which Settings is opened. The
    // mounting is told by a layout effect: told by an effect, it would leave the screen that was
    // left counted as there, and the click would create MHI-1.
    name: "Create work item handed over in the turn in which Settings is opened",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, { do: "go", to: "SETTINGS", thenAtOnce: "CREATE" }, ANSWER_ALL] },
  },
  {
    // The modal of the reset is open when Settings is left, so no Cancel has closed its session.
    // Its confirmation is handed over while a check of the finding is under way.
    name: "the confirmation of a reset whose screen was left with the modal open",
    scenario: {
      beginning: "REVALIDATION_REQUIRED",
      steps: [ANSWER_ALL, ...RESET_MODAL.opens, go("ASSESSMENTS"), INSPECT, READS_FIRST, act("RUN_CHECK"), act("RESET", "LAST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // The user loses ADMINISTER_PROJECTS, and the revalidation is refused. The reading after it
    // has a view without the buttons of a check, and a modal drawn with them would go while its
    // session stayed: "Create work item" would wait for a modal that nobody could close.
    name: "a revalidation that is refused after the user lost ADMINISTER_PROJECTS",
    scenario: { beginning: "REVALIDATION_REQUIRED", steps: [ANSWER_ALL, { do: "revoke", permission: "ADMINISTER_PROJECTS" }, act("OPEN_REVALIDATION"), act("REVALIDATE"), ANSWER_ALL, act("CANCEL_REVALIDATION"), act("CREATE"), ANSWER_ALL] },
  },  {
    // The answer to a revocation is lost after its handler has run, so the store has no token, and
    // the user confirms again in the modal that is still open. A section that showed the token of
    // before would send a revocation of a token that is not there.
    name: "a revocation whose answer was lost, confirmed again in its modal",
    scenario: { beginning: "REVALIDATION_REQUIRED", steps: [ANSWER_ALL, ...REVOKE_MODAL.opens, act("REVOKE"), { do: "lose", handler: "revokeCiToken", nth: 0 }, act("REVOKE"), ANSWER_ALL] },
  },
  {
    // Create token of Settings, handed over in the turn in which Settings was left.
    name: "Create token of a Settings that was left, in the turn in which it was left",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, go("SETTINGS"), LEAVES_SETTINGS_WITH_CREATE_TOKEN, ANSWER_ALL] },
  },
  // A write of the token is sent, Settings is left and opened again, and that Settings reads the
  // state of before the write. The answer then comes, or is lost after its handler has run, to the
  // Settings that was left. The Settings that is shown reads the state again before it offers a
  // button of the token, so its button does not send what the store no longer needs.
  ...(["answer", "lose"] as const).map((ending) => ({
    name: `Create token of a Settings that was opened again before the answer to a create (${ending})`,
    scenario: { beginning: "CONFLICT" as const, steps: [ANSWER_ALL, go("SETTINGS"), act("CREATE_TOKEN"), go("ASSESSMENTS"), go("SETTINGS"), { do: ending, handler: "createCiToken" as const, nth: 0 }, act("CREATE_TOKEN"), ANSWER_ALL] },
  })),
  ...(["answer", "lose"] as const).map((ending) => ({
    name: `a revocation of a Settings that was opened again before the answer to a revocation (${ending})`,
    scenario: {
      beginning: "CONFLICT" as const,
      steps: [ANSWER_ALL, ...REVOKE_MODAL.opens, act("REVOKE"), go("ASSESSMENTS"), go("SETTINGS"), { do: ending, handler: "revokeCiToken" as const, nth: 0 }, act("OPEN_REVOKE"), act("REVOKE"), ANSWER_ALL],
    },
  })),
  // The modal of a revalidation opens, a pipeline then sends another revision, and Revalidate is
  // pressed without a change. The resolver refuses the artifact that the modal shows, and the store
  // keeps the revision of the pipeline.
  {
    name: "a revalidation without a change, after a pipeline sent the fix while its modal was open",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), { do: "sendFromAPipeline", draft: "FIXED" }, act("REVALIDATE"), ANSWER_ALL] },
  },
  {
    name: "a revalidation of the fix without a change, after a pipeline sent the artifact before it while its modal was open",
    scenario: {
      beginning: "CONFLICT",
      steps: [
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        types("FIXED"),
        act("REVALIDATE"),
        ANSWER_ALL,
        act("OPEN_REVALIDATION"),
        { do: "sendFromAPipeline", draft: "MISSING" },
        act("REVALIDATE"),
        ANSWER_ALL,
      ],
    },
  },
];

// The clock of the screen is an interval of a second. It runs when a step lets it, and the time is
// the one that the run sets. Promises and setImmediate stay as they are.
function usesTheClockOfTheRun(): void {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
}

const LINE_OF_A_HANDLER = /^{"handler":"(getFinding|runCheck|createRemediation|loadSample|importBundle|resetDemo|createCiToken|revokeCiToken|listAssessments|getAssessment|getCiGate)",/;
// What the screen writes when the bridge rejects a call, before the reason.
const LINE_OF_A_LOST_ANSWER = /^invoke (getFinding|runCheck|createRemediation|loadSample|importBundle|resetDemo|createCiToken|revokeCiToken) was rejected:$/;

// The runs make handlers fail, and a handler logs each failure in one line. They lose answers, and
// the screen writes the reason of each. Those lines are kept out of the output of the test. What is
// given back is everything else that was written as an error, such as a warning of React about the
// screen.
function listensForOtherErrors(): () => unknown[][] {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  return () =>
    logged.mock.calls.filter((written) => {
      const first: unknown = written[0];
      const isOfAHandler = written.length === 1 && typeof first === "string" && LINE_OF_A_HANDLER.test(first);
      const isOfALostAnswer = written.length === 2 && typeof first === "string" && LINE_OF_A_LOST_ANSWER.test(first);
      return !isOfAHandler && !isOfALostAnswer;
    });
}

test.each(FIXED_ORDERS)("I1, I2 and I3 hold in $name", async ({ scenario: fixedOrder }) => {
  usesTheClockOfTheRun();
  const otherErrors = listensForOtherErrors();

  expect((await runOf(fixedOrder)).breaches).toEqual([]);
  expect(otherErrors()).toEqual([]);
});

// The seed and the number of runs are fixed, so that a run of the suite is the same every time.
// fast-check runs the fixed orders first, within numRuns, so the random orders are counted on their
// own: a fixed order that is added takes no random order away. The generator draws the writes of
// the token too, so each other order comes up less often than it did without them; with 1600
// random orders, each comes up at least as often as it did with 1000 runs before (17 Dec: 193, 402,
// 188, 93, 142, 264, 642, 39, 788, 742, 872, 493, 189, 342, 342, 75, 83, 34, 469, 348, 389, 454,
// 693, 243, 312, 168, 95, 138, 134 and 128, in the order below).
const RANDOM_ORDERS = 1600;
const RUNS = { numRuns: RANDOM_ORDERS + FIXED_ORDERS.length, seed: 20261214 };

// A change that takes the runs away from what the rules are about, such as a button that the host
// no longer finds by its text, shows here: each of these is the least number of runs that have to
// come to it: half of the runs of that seed that do (20 Dec, the 31 fixed orders and 1600 random
// ones, in the order below: 354, 670, 305, 170, 246, 407, 1112, 55, 1176, 1371, 1439, 781, 299, 648,
// 583, 112, 132, 74, 633, 411, 542, 827, 1165, 356, 343, 279, 167, 406, 238, 280, 693, 427 and
// 342), and never fewer than before. Each of those counts is at least the one of the 1600 runs
// before the random orders were counted on their own, 25 of them fixed orders (350, 658, 304, 166,
// 243, 399, 1090, 55, 1156, 1344, 1415, 768, 293, 630, 573, 112, 129, 71, 624, 402, 534, 809, 1142,
// 347, 339, 274, 163, 397, 233, 270, 677, 415 and 332).
const RUNS_THAT_REACH_AT_LEAST: Record<Reach, number> = {
  "a check was sent": 177,
  "a revalidation was sent": 335,
  "a call for a work item was sent": 152,
  "the question of Create anyway was asked": 85,
  "the modal of a revalidation was closed while its check was under way": 123,
  "a callback of the past was handed over while a write was under way": 203,
  "a callback of the past was handed over while nothing was under way": 556,
  "a reading failed": 27,
  "the finding was left for Assessments": 588,
  "the finding was left for Settings": 685,
  "the finding was opened again": 719,
  "the finding was opened again while a write was under way": 390,
  "the finding was opened again after its permissions changed": 149,
  "a callback of a screen that was left was handed over while no finding is shown": 324,
  "a callback of an earlier mounting was handed over while the finding is shown again": 291,
  "a click of a document that a modal or a write has replaced was handed over": 56,
  "Revalidate of an earlier modal was handed over while another one is open": 66,
  "the confirmation of an earlier question was handed over while another one is open": 37,
  "a reset was sent": 316,
  "an import was sent": 205,
  "the sample was loaded from Onboarding": 271,
  "Settings was opened while a write was under way": 413,
  "the assessments were opened while a write was under way": 582,
  "a finding was opened while a write of another screen was under way": 178,
  "the confirmation of an import or a reset was handed over after its modal was cancelled or its screen was left": 171,
  "Cancel or Esc of an earlier modal was handed over while another one is open": 139,
  "the field of an earlier modal was handed over while another one is open": 83,
  "the answer to a write was lost after its handler had run": 203,
  "the answer to a write was lost while a finding was shown": 119,
  "a callback was handed over in the turn in which its screen was left": 140,
  "Create token was sent": 346,
  "a revocation was sent": 213,
  "Create token or the confirmation of a revocation was handed over after its modal was cancelled or its screen was left": 171,
};

test(
  "I1, I2 and I3 hold for every order of clicks, late callbacks, held and lost answers, failed readings, Esc, navigation and the writes of the other screens",
  async () => {
    usesTheClockOfTheRun();
    const otherErrors = listensForOtherErrors();
    const runsThatReached = new Map<Reach, number>(REACHES.map((reach) => [reach, 0]));

    await fc.assert(
      fc.asyncProperty(scenario, async (drawn) => {
        const { breaches, reached } = await runOf(drawn);
        for (const reach of reached) {
          runsThatReached.set(reach, (runsThatReached.get(reach) ?? 0) + 1);
        }
        expect(breaches).toEqual([]);
      }),
      { ...RUNS, examples: FIXED_ORDERS.map((fixedOrder): [Scenario] => [fixedOrder.scenario]) },
    );

    expect(REACHES.filter((reach) => (runsThatReached.get(reach) ?? 0) < RUNS_THAT_REACH_AT_LEAST[reach])).toEqual([]);
    expect(otherErrors()).toEqual([]);
  },
  900_000,
);

// The modal of an import has two tabs, and an example draws the field of resources anew. Whatever
// the order in which typing, examples, changes of tab and the buttons of earlier documents are
// handed over, an import sends the text and the tab that the modal showed last. The reconciler gives
// every element that it creates a key of its own, so a field is told apart from the one that
// replaced it. An uncontrolled field shows its first text and then what was typed into it. The
// first call is answered after the last step, with a refusal, and the others never are, so a run
// sends at most one import. The refusal shows on the tab that sent, while that tab is shown and its
// text is the one that was sent, whatever the buttons of earlier documents did in the meantime.
function ImportOnItsOwn(): ReactElement {
  const { writes, underWay } = useWrites();
  return createElement(ImportBundle, { writes, writeUnderWay: underWay, onOpened: () => undefined });
}

const RESOURCES_TEXTS = [JSON.stringify(axid), JSON.stringify([axid, tylenol]), '{ "resourceType": ', JSON.stringify({ resourceType: "Patient", id: "synthetic-patient-1" }), ""];
const BUNDLE_TEXTS = ['{"name":"Synthetic"}', "{", ""];
const EXAMPLE_LABELS = ["Use example: Axid order", "Use example: Tylenol (self-prescribed)"];
// The texts that the preview shows as ready: the examples as their buttons put them, and two of the
// texts above.
const READY_TEXTS = new Set([JSON.stringify(axid, null, 2), JSON.stringify(tylenol, null, 2), JSON.stringify(axid), JSON.stringify([axid, tylenol])]);

type ImportStep =
  | { do: "TYPE_RESOURCES"; text: string; from: number }
  | { do: "TYPE_BUNDLE"; text: string; from: number }
  | { do: "EXAMPLE"; label: string; from: number }
  | { do: "PICK_TAB"; tab: number; from: number }
  | { do: "IMPORT_AND_CHECK"; from: number }
  | { do: "IMPORT"; from: number };

// from picks one of the documents that have the element, the newest among them or any earlier one.
// Import is only in documents of the bundle tab, so a change of tab and Import come up more often.
const importStep: fc.Arbitrary<ImportStep> = fc.oneof(
  { arbitrary: fc.record({ do: fc.constant("TYPE_RESOURCES" as const), text: fc.constantFrom(...RESOURCES_TEXTS), from: fc.nat() }), weight: 2 },
  { arbitrary: fc.record({ do: fc.constant("TYPE_BUNDLE" as const), text: fc.constantFrom(...BUNDLE_TEXTS), from: fc.nat() }), weight: 2 },
  { arbitrary: fc.record({ do: fc.constant("EXAMPLE" as const), label: fc.constantFrom(...EXAMPLE_LABELS), from: fc.nat() }), weight: 2 },
  { arbitrary: fc.record({ do: fc.constant("PICK_TAB" as const), tab: fc.constantFrom(0, 1), from: fc.nat() }), weight: 4 },
  { arbitrary: fc.record({ do: fc.constant("IMPORT_AND_CHECK" as const), from: fc.nat() }), weight: 2 },
  { arbitrary: fc.record({ do: fc.constant("IMPORT" as const), from: fc.nat() }), weight: 3 },
);

const ImportCallSchema = z.looseObject({ functionKey: z.enum(["importResources", "importBundle"]), payload: z.unknown() });
const KeyedSchema = z.looseObject({ key: z.string() });

const IMPORT_REACHES = [
  "a change of a field that an example replaced was handed over",
  "Import and check was handed over while the bundle tab is shown",
  "Import was handed over while the tab of resources is shown",
  "an example was handed over while the bundle tab is shown",
  "resources were sent",
  "resources of an example were sent",
  "a bundle was sent",
  "Import and check was handed over while a bundle was imported",
  "Import was handed over while resources were imported",
  "a refusal came while the tab that sent was shown",
  "a refusal came while the other tab was shown",
  "a refusal came after the text that was sent had changed",
] as const;
type ImportReach = (typeof IMPORT_REACHES)[number];

const REFUSAL = "The input failed validation.";

function errorsIn(doc: ForgeDoc): string[] {
  return elementsOf(doc, "SectionMessage")
    .filter((message) => message.props.appearance === "error")
    .map((message) => textsOf(message, "Text").join(" | "));
}

function fieldIn(doc: ForgeDoc, fieldId: string): ForgeDoc | undefined {
  return elementsOf(doc, "TextArea").find((element) => String(element.props.id).endsWith(`-${fieldId}`));
}

function buttonIn(doc: ForgeDoc, text: string): ForgeDoc | undefined {
  return elementsOf(doc, "Button").find((element) => ownText(element) === text);
}

function keyOf(element: ForgeDoc | undefined): string | undefined {
  return element === undefined ? undefined : KeyedSchema.parse(element).key;
}

async function settles(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

type Mismatch = { step: number; sent: unknown[]; expected: unknown[] } | { refusal: "WHEN_IT_CAME" | "ON_THE_TAB_THAT_SENT"; shown: string[]; expected: string[] };

// The tab of the import that was sent, and whether its text changed after the send.
type Sender = { tab: number; changed: boolean };

async function importRunOf(steps: readonly ImportStep[]): Promise<{ mismatches: Mismatch[]; reached: Set<ImportReach> }> {
  rootsOfEarlierRuns.add(rootOfThisRun);
  const docs: ForgeDoc[] = [];
  // What each field shows, by the key of its element.
  const shown = new Map<string, string>();
  const calls: unknown[] = [];
  const mismatches: Mismatch[] = [];
  const reached = new Set<ImportReach>();
  let sender: Sender | undefined = undefined;
  // The answer to the first call, which comes after the last step.
  const held: { refuses?: () => void } = {};
  host.command = (name, data) => {
    if (name === "reconcile") {
      const { forgeDoc } = z.looseObject({ forgeDoc: z.unknown() }).parse(data);
      if (!rootsOfEarlierRuns.has(forgeDoc)) {
        rootOfThisRun = forgeDoc;
        const doc = ForgeDocSchema.parse(forgeDoc);
        for (const field of [fieldIn(doc, "medication-requests"), fieldIn(doc, "assessment-bundle")]) {
          const key = keyOf(field);
          if (field !== undefined && key !== undefined && !shown.has(key)) {
            shown.set(key, typeof field.props.defaultValue === "string" ? field.props.defaultValue : "");
          }
        }
        docs.push(doc);
      }
      return undefined;
    }
    if (name !== "invoke") {
      throw new Error(`the host has no answer to ${name}`);
    }
    calls.push(data);
    if (calls.length > 1) {
      return new Promise(() => undefined);
    }
    return new Promise((resolve) => {
      held.refuses = () => {
        resolve({ ok: false, error: { code: "INPUT_INVALID", message: REFUSAL } });
      };
    });
  };

  ForgeReconciler.render(createElement(StrictMode, null, createElement(ImportOnItsOwn)));
  await settles();
  const opens = callbackOf(buttonIn(docs.at(-1) ?? { type: "None", props: {}, children: [] }, "Import your data") ?? { type: "None", props: {}, children: [] }, "onClick");
  if (opens === undefined) {
    throw new Error("there is no Import your data");
  }
  opens();
  await settles();

  for (const [index, step] of steps.entries()) {
    const latest = docs.at(-1);
    if (latest === undefined) {
      throw new Error("the modal drew nothing");
    }
    const tabNow = elementsOf(latest, "Tabs").at(0)?.props.selected;
    const resourcesNow = keyOf(fieldIn(latest, "medication-requests"));
    const bundleNow = keyOf(fieldIn(latest, "assessment-bundle"));
    const sentBefore = calls.length;
    const expected: unknown[] = [];

    // The document that the step hands over, and the element of it.
    const pick = (find: (doc: ForgeDoc) => ForgeDoc | undefined): ForgeDoc | undefined => {
      const having = docs.flatMap((doc) => find(doc) ?? []);
      return having.at(step.from % Math.max(having.length, 1));
    };

    switch (step.do) {
      case "TYPE_RESOURCES":
      case "TYPE_BUNDLE": {
        const field = pick((doc) => fieldIn(doc, step.do === "TYPE_RESOURCES" ? "medication-requests" : "assessment-bundle"));
        const key = keyOf(field);
        const types = field === undefined ? undefined : callbackOf(field, "onChange");
        if (key === undefined || types === undefined) {
          break;
        }
        if (key === resourcesNow || key === bundleNow) {
          shown.set(key, step.text);
          if (sender !== undefined && sender.tab === (key === resourcesNow ? 0 : 1)) {
            sender.changed = true;
          }
        } else if (step.do === "TYPE_RESOURCES") {
          reached.add("a change of a field that an example replaced was handed over");
        }
        types({ target: { value: step.text } });
        break;
      }
      case "EXAMPLE": {
        const clicks = callbackOf(pick((doc) => buttonIn(doc, step.label)) ?? latest, "onClick");
        if (clicks !== undefined && tabNow === 1) {
          reached.add("an example was handed over while the bundle tab is shown");
        }
        if (clicks !== undefined && tabNow === 0 && sender?.tab === 0) {
          sender.changed = true;
        }
        clicks?.();
        break;
      }
      case "PICK_TAB": {
        callbackOf(pick((doc) => elementsOf(doc, "Tabs").at(0)) ?? latest, "onChange")?.(step.tab);
        break;
      }
      case "IMPORT_AND_CHECK": {
        const clicks = callbackOf(pick((doc) => buttonIn(doc, "Import and check")) ?? latest, "onClick");
        if (clicks === undefined) {
          break;
        }
        const resourcesText = resourcesNow === undefined ? "" : (shown.get(resourcesNow) ?? "");
        if (tabNow === 1) {
          reached.add("Import and check was handed over while the bundle tab is shown");
        }
        if (tabNow === 0 && sender?.tab === 1) {
          reached.add("Import and check was handed over while a bundle was imported");
        }
        if (tabNow === 0 && sentBefore === 0 && READY_TEXTS.has(resourcesText)) {
          expected.push({ functionKey: "importResources", payload: { resourcesText, against: "TARGET" } });
          sender = { tab: 0, changed: false };
          reached.add("resources were sent");
          if (!RESOURCES_TEXTS.includes(resourcesText)) {
            reached.add("resources of an example were sent");
          }
        }
        clicks();
        break;
      }
      case "IMPORT": {
        const clicks = callbackOf(pick((doc) => buttonIn(doc, "Import")) ?? latest, "onClick");
        if (clicks === undefined) {
          break;
        }
        if (tabNow === 0) {
          reached.add("Import was handed over while the tab of resources is shown");
        }
        if (tabNow === 1 && sender?.tab === 0) {
          reached.add("Import was handed over while resources were imported");
        }
        if (tabNow === 1 && sentBefore === 0) {
          expected.push({ functionKey: "importBundle", payload: { bundleJson: bundleNow === undefined ? "" : (shown.get(bundleNow) ?? "") } });
          sender = { tab: 1, changed: false };
          reached.add("a bundle was sent");
        }
        clicks();
        break;
      }
    }
    await settles();
    const sent = calls.slice(sentBefore).map((call) => {
      const { functionKey, payload } = ImportCallSchema.parse(call);
      return { functionKey, payload };
    });
    if (JSON.stringify(sent) !== JSON.stringify(expected)) {
      mismatches.push({ step: index, sent, expected });
    }
  }
  if (sender !== undefined && held.refuses !== undefined) {
    mismatches.push(...(await mismatchesOfTheRefusal(docs, sender, held.refuses, reached)));
  }
  return { mismatches, reached };
}

// The refusal comes after the last step, and then the tab that sent is picked.
async function mismatchesOfTheRefusal(docs: ForgeDoc[], sender: Sender, refuses: () => void, reached: Set<ImportReach>): Promise<Mismatch[]> {
  const isShownOnItsTab = !sender.changed;
  reached.add(sender.changed ? "a refusal came after the text that was sent had changed" : sender.tab === tabShownIn(docs) ? "a refusal came while the tab that sent was shown" : "a refusal came while the other tab was shown");
  refuses();
  await settles();
  const mismatches: Mismatch[] = [];
  const whenItCame = { shown: errorsIn(lastOf(docs)), expected: isShownOnItsTab && tabShownIn(docs) === sender.tab ? [REFUSAL] : [] };
  if (JSON.stringify(whenItCame.shown) !== JSON.stringify(whenItCame.expected)) {
    mismatches.push({ refusal: "WHEN_IT_CAME", ...whenItCame });
  }
  if (tabShownIn(docs) !== sender.tab) {
    callbackOf(elementsOf(lastOf(docs), "Tabs").at(0) ?? lastOf(docs), "onChange")?.(sender.tab);
    await settles();
    const onItsTab = { shown: errorsIn(lastOf(docs)), expected: isShownOnItsTab ? [REFUSAL] : [] };
    if (JSON.stringify(onItsTab.shown) !== JSON.stringify(onItsTab.expected)) {
      mismatches.push({ refusal: "ON_THE_TAB_THAT_SENT", ...onItsTab });
    }
  }
  return mismatches;
}

function lastOf(docs: ForgeDoc[]): ForgeDoc {
  const latest = docs.at(-1);
  if (latest === undefined) {
    throw new Error("the modal drew nothing");
  }
  return latest;
}

function tabShownIn(docs: ForgeDoc[]): unknown {
  return elementsOf(lastOf(docs), "Tabs").at(0)?.props.selected;
}

// Half of the runs of the seed that reach each (21 Dec: 98, 130, 51, 150, 140, 101, 166, 11, 11, 140, 46
// and 120, in the order below), so that a change that takes the runs away from them shows.
const IMPORT_RUNS = { numRuns: 800, seed: 20261221 };
const IMPORT_RUNS_THAT_REACH_AT_LEAST: Record<ImportReach, number> = {
  "a change of a field that an example replaced was handed over": 49,
  "Import and check was handed over while the bundle tab is shown": 65,
  "Import was handed over while the tab of resources is shown": 25,
  "an example was handed over while the bundle tab is shown": 75,
  "resources were sent": 70,
  "resources of an example were sent": 50,
  "a bundle was sent": 83,
  "Import and check was handed over while a bundle was imported": 5,
  "Import was handed over while resources were imported": 5,
  "a refusal came while the tab that sent was shown": 70,
  "a refusal came while the other tab was shown": 23,
  "a refusal came after the text that was sent had changed": 60,
};

test("an import sends the text and the tab that the modal showed last, for every order of typing, examples, changes of tab and buttons of earlier documents", async () => {
  const runsThatReached = new Map<ImportReach, number>(IMPORT_REACHES.map((reach) => [reach, 0]));
  await fc.assert(
    fc.asyncProperty(fc.array(importStep, { minLength: 1, maxLength: 14 }), async (steps) => {
      const { mismatches, reached } = await importRunOf(steps);
      for (const reach of reached) {
        runsThatReached.set(reach, (runsThatReached.get(reach) ?? 0) + 1);
      }
      expect(mismatches).toEqual([]);
    }),
    IMPORT_RUNS,
  );
  expect(IMPORT_REACHES.filter((reach) => (runsThatReached.get(reach) ?? 0) < IMPORT_RUNS_THAT_REACH_AT_LEAST[reach])).toEqual([]);
}, 300_000);
