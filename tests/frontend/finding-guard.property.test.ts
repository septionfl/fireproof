import ForgeReconciler from "@forge/react";
import fc from "fast-check";
import { StrictMode, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { VERDICT_LABELS } from "../../src/engine/explain";
import { VERDICTS } from "../../src/engine/types";
import { App } from "../../src/frontend/App";
import { HANDLERS, type HandlerDeps } from "../../src/resolvers/handlers";
import { CASE_T } from "../../src/sample/case-t";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// The screen of a finding has one guard for its operations, and three things hold whatever
// the order in which clicks, answers and failures arrive:
//   I1  a revalidation sends the artifact that the modal session that is open shows, and nothing
//       else sends one;
//   I2  at most one write of the screen is under way: from when a call is sent until the reading
//       after it was answered, no other write is sent, and no document has a button of a write
//       enabled;
//   I3  no call is sent by a callback whose condition the newest view no longer meets.
// The three hold for one session of the app, so also when the user leaves the finding and
// comes back to it, which mounts its screen anew.
// Here the app runs on the reconciler of @forge/react, in StrictMode as src/frontend/index.tsx has
// it, against the handlers of the resolver over a KVS in memory and the fake Jira. This file is the
// host: it decides when the handler of a call runs and when its answer is given, hands over the
// callbacks of documents that were replaced long ago and of screens that were taken away, goes to
// the other screens of the app and back, fails a reading, and checks the three at every document
// and at every call.
// A rule about a callback is checked by where the callback
// comes from, and not by what its call carries. Every mounting of the screen and every session of
// the two modals has a number here, and every callback that a document offers is kept with the
// numbers of its document. A call counts as sent by the callback that the step handed over.
// The root of @forge/react 12.6.1 is a legacy root, where StrictMode renders twice and runs an
// effect once. So the screen reads the finding once when it is mounted.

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

// The elements of the screen that is shown, without the dev panel below it, which has buttons with
// the texts of the screen until the UI update.
function screenOf(doc: ForgeDoc): ForgeDoc[] {
  const all = elementsOf(doc);
  const devPanel = all.findIndex((element) => element.type === "Heading" && ownText(element) === "Dev panel");
  return devPanel === -1 ? all : all.slice(0, devPanel);
}

function textsOnScreen(doc: ForgeDoc, type?: string): string[] {
  return screenOf(doc).flatMap((element) => (type === undefined || element.type === type ? (ownText(element) ?? []) : []));
}

type Callback = (...given: unknown[]) => unknown;

function isCallback(value: unknown): value is Callback {
  return typeof value === "function";
}

function callbackOf(element: ForgeDoc, name: string): Callback | undefined {
  const prop = element.props[name];
  return isCallback(prop) ? prop : undefined;
}

// What a user, or the host for the user, can do on the screen: the buttons that send a write or
// open a modal, the two buttons that close one, Esc, and the field of the revalidation.
const CLICKS = [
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
type Click = (typeof CLICKS)[number];
type Act = Click | "TYPE";

// The buttons that begin a write, or the modal of one. None of them is
// enabled while a write or the reading after it is under way.
const WRITES: readonly Act[] = ["RUN_CHECK", "OPEN_REVALIDATION", "REVALIDATE", "CREATE", "CHECK_AGAIN", "ASK_CREATE_ANYWAY", "CONFIRM_CREATE_ANYWAY"];

// The acts of the modal of a revalidation, and the ones of the question of "Create anyway". The
// others are buttons of the page.
const OF_THE_REVALIDATION: readonly Act[] = ["REVALIDATE", "CANCEL_REVALIDATION", "CLOSE_REVALIDATION", "TYPE"];
const OF_THE_QUESTION: readonly Act[] = ["CONFIRM_CREATE_ANYWAY", "CANCEL_QUESTION", "CLOSE_QUESTION"];

const REVALIDATION_TITLE = "Update artifact and revalidate";
const QUESTION_TITLE = "Create anyway";

type Offered = { act: Act; callback: Callback };

function modalWithTitle(doc: ForgeDoc, title: string): ForgeDoc | undefined {
  return screenOf(doc).find((element) => element.type === "Modal" && textsOf(element, "ModalTitle").includes(title));
}

function enabledButton(within: ForgeDoc[], text: string): Callback | undefined {
  const button = within.find((element) => element.type === "Button" && ownText(element) === text && element.props.isDisabled !== true);
  return button === undefined ? undefined : callbackOf(button, "onClick");
}

// Every act that this document offers: a button that is enabled, a modal that can be closed, and
// the field of the modal of a revalidation.
function offeredIn(doc: ForgeDoc): Offered[] {
  const revalidation = modalWithTitle(doc, REVALIDATION_TITLE);
  const question = modalWithTitle(doc, QUESTION_TITLE);
  const ofRevalidation = revalidation === undefined ? [] : elementsOf(revalidation);
  const ofQuestion = question === undefined ? [] : elementsOf(question);
  const inModals = new Set([...ofRevalidation, ...ofQuestion]);
  const onPage = screenOf(doc).filter((element) => !inModals.has(element));
  const field = ofRevalidation.find((element) => element.type === "TextArea");
  const candidates: [Act, Callback | undefined][] = [
    ["RUN_CHECK", enabledButton(onPage, "Run check")],
    ["OPEN_REVALIDATION", enabledButton(onPage, REVALIDATION_TITLE)],
    ["REVALIDATE", enabledButton(ofRevalidation, "Revalidate")],
    ["CANCEL_REVALIDATION", enabledButton(ofRevalidation, "Cancel")],
    ["CLOSE_REVALIDATION", revalidation === undefined ? undefined : callbackOf(revalidation, "onClose")],
    ["TYPE", field === undefined ? undefined : callbackOf(field, "onChange")],
    ["CREATE", enabledButton(onPage, "Create work item")],
    ["CHECK_AGAIN", enabledButton(onPage, "Check again")],
    ["ASK_CREATE_ANYWAY", enabledButton(onPage, QUESTION_TITLE)],
    ["CONFIRM_CREATE_ANYWAY", enabledButton(ofQuestion, QUESTION_TITLE)],
    ["CANCEL_QUESTION", enabledButton(ofQuestion, "Cancel")],
    ["CLOSE_QUESTION", question === undefined ? undefined : callbackOf(question, "onClose")],
  ];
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

// What the screen needs of a finding to decide what it offers. The bridge gives more.
const ViewSchema = z.looseObject({
  row: z.looseObject({ id: z.string(), verdict: z.enum(VERDICTS), workItem: z.unknown() }),
  live: z.looseObject({ artifactHash: z.string(), targetConstraint: z.looseObject({ kind: z.string() }) }),
  artifact: z.looseObject({ resource: z.unknown() }),
  canEdit: z.boolean(),
  canCreateWorkItem: z.boolean(),
  recovery: z.looseObject({ retryNotBefore: z.string() }).optional(),
});
type View = z.infer<typeof ViewSchema>;

const AnswerSchema = z.union([z.looseObject({ ok: z.literal(true), data: z.unknown() }), z.looseObject({ ok: z.literal(false), error: z.looseObject({ message: z.string() }) })]);

// The calls of the screen of a finding, which the host holds, and the two readings of the screen
// of the assessment, which it answers at once.
const InvokeSchema = z.looseObject({ functionKey: z.enum(["getFinding", "runCheck", "createRemediation", "listAssessments", "getAssessment"]), payload: z.unknown() });
type Handler = "getFinding" | "runCheck" | "createRemediation";

const CheckPayloadSchema = z.strictObject({ findingId: z.string(), revisionJson: z.string().optional() });
const WorkItemPayloadSchema = z.strictObject({ findingId: z.string(), recoverOnly: z.literal(true).optional(), confirmCreateAnyway: z.literal(true).optional() });

// The two verdicts of the group "Needs action".
function needsAction(view: View): boolean {
  return view.row.verdict === "REVALIDATE" || view.row.verdict === "CONFLICT";
}

// A call that the screen sent. Its handler runs when the host lets it, and its answer is given
// when the host gives it.
type Sent = {
  handler: Handler;
  payload: unknown;
  // What the handler answers, from when it runs: the store has what it wrote.
  answer: Promise<unknown> | undefined;
  give: (answer: unknown) => void;
  // A reading that the screen owed after a write: with its answer the write is over.
  endsAWrite: boolean;
};

// The modal of a revalidation, from the document that has it first to the one that has it no more.
type Session = { ordinal: number; startText: string; typed: string | undefined };

// Where a callback comes from: the mounting of the screen whose document offered it, the
// turn of that document, and for a callback of a modal the session of that modal. A turn ends
// when a modal opens and when a write is sent: the buttons of the page before it are of the past.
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
] as const;
type Reach = (typeof REACHES)[number];

// What the host knows of the app, from what it gave the app and what the app gave it.
type Known = {
  documents: ForgeDoc[];
  // Every act that a document offered, with where it comes from.
  offers: Offer[];
  inFlight: Sent[];
  // The readings of the screen of the assessment that are not answered yet.
  elsewhere: number;
  // The mounting of the screen of the finding that is shown: 0 while another screen is.
  mount: number;
  mountsBegun: number;
  permissionsWhenLeft: string;
  turn: number;
  // The reading of the mounting that is shown that began last, and its answer: what the screen shows.
  newestReading: Sent | undefined;
  view: { status: "loading" } | { status: "loaded"; data: View } | { status: "failed"; message: string };
  // A write was answered, and the reading that follows it was not sent yet.
  owesAReading: boolean;
  session: Session | undefined;
  // The number of the question of "Create anyway" that is open.
  question: number | undefined;
  // Counts the sessions of both modals, so that each has a number of its own.
  sessionsOpened: number;
  // The callback that the step of now handed over, and the modals that were open when it began.
  handed: Offer | undefined;
  atStep: { session: number; question: number };
  // Everything that the host saw: a document, a call, an answer of a handler.
  progress: number;
  breaches: string[];
  reached: Set<Reach>;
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

// Which callback of an act is handed over: the one of the document of now, or one that the host
// held back. LAST_OFFERED and FIRST_OFFERED are the newest and the oldest that any document
// offered. STALE_HERE is the newest one of the mounting that is shown that is of the past: of a
// modal that is not the open one, or of a document of the page that a modal or a write has
// replaced. OF_ANOTHER_MOUNT is the newest one of a screen that was taken away.
type From = "NOW" | "LAST_OFFERED" | "FIRST_OFFERED" | "STALE_HERE" | "OF_ANOTHER_MOUNT";

type Step =
  | { do: "act"; act: Click; from: From }
  | { do: "type"; draft: Draft; from: From }
  // The handler of the nth call of this kind that has not run yet runs, and its answer is kept.
  | { do: "run"; handler: Handler; nth: number }
  // The answer of the nth call of this kind that was not answered is given; -1 is the newest one.
  | { do: "answer"; handler: Handler; nth: number }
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
  // The user goes to another screen of the app, which takes the screen of the finding away.
  | { do: "go"; to: Place }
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
  if (OF_THE_REVALIDATION.includes(act)) {
    return known.session?.ordinal ?? 0;
  }
  return OF_THE_QUESTION.includes(act) ? (known.question ?? 0) : 0;
}

// A modal opens by the click of now on its button of the page, while nothing is under way (I2:
// an opener of the past is ignored). It is a session with a number of its own,
// and the turn of the buttons of the page before it is over.
function noteOpening(known: Known, opener: Act, what: string): number {
  if (isWriteUnderWay(known)) {
    breach(known, `I2: ${what} opened while a write or the reading after it is under way`);
  }
  const from = known.handed;
  if (from?.act !== opener || from.mount !== known.mount || from.turn !== known.turn) {
    breach(known, `I3: ${what} was opened by something else than its button of the document of now`);
  }
  known.sessionsOpened += 1;
  known.turn += 1;
  return known.sessionsOpened;
}

// I2 for a document, and I1 for the modal of a revalidation: its field shows the
// artifact of the newest view from when it opens until it closes.
function noteDocument(known: Known, doc: ForgeDoc): void {
  known.documents.push(doc);
  const offered = offeredIn(doc);
  const writesOffered = offered.filter(({ act }) => WRITES.includes(act)).map(({ act }) => act);
  if (isWriteUnderWay(known) && writesOffered.length > 0) {
    breach(known, `I2: a document has ${writesOffered.join(", ")} enabled while a write or the reading after it is under way`);
  }
  if (modalWithTitle(doc, QUESTION_TITLE) === undefined) {
    known.question = undefined;
  } else if (known.question === undefined) {
    known.reached.add("the question of Create anyway was asked");
    known.question = noteOpening(known, "ASK_CREATE_ANYWAY", "the question of Create anyway");
  }
  const modal = modalWithTitle(doc, REVALIDATION_TITLE);
  const shown = modal === undefined ? undefined : elementsOf(modal, "TextArea").at(0)?.props.defaultValue;
  if (modal === undefined) {
    known.session = undefined;
  } else if (known.session === undefined) {
    known.session = { ordinal: noteOpening(known, "OPEN_REVALIDATION", "the modal of a revalidation"), startText: String(shown), typed: undefined };
    if (shown !== (known.view.status === "loaded" ? JSON.stringify(known.view.data.artifact.resource, null, 2) : undefined)) {
      breach(known, "I1: the modal of a revalidation opened with another text than the artifact of the newest view");
    }
  } else if (shown !== known.session.startText) {
    breach(known, "I1: the field of the modal of a revalidation changed its text while the modal was open");
  }
  for (const { act, callback } of offered) {
    known.offers.push({ act, callback, document: known.documents.length - 1, mount: known.mount, turn: known.turn, session: sessionNowOf(known, act) });
  }
}

// I3 by where the callback comes from: a write is sent by the callback that
// the step handed over, which is the one of its kind, of the screen that is shown, and of now: of
// the modal that was open when the step began, or of a document of the page of this turn.
function noteOrigin(known: Known, sentBy: Act): void {
  const from = known.handed;
  if (from?.act !== sentBy) {
    breach(known, `I3: the call of ${sentBy} was sent, and the callback that was handed over is ${from?.act ?? "none"}`);
  } else if (known.mount === 0 || from.mount !== known.mount) {
    breach(known, `I3: ${sentBy} was sent by a callback of a screen that was taken away`);
  } else if (sentBy === "REVALIDATE") {
    if (known.atStep.session === 0 || from.session !== known.atStep.session) {
      breach(known, "I1: a revalidation was sent by a callback of another modal than the one that is open");
    }
  } else if (sentBy === "CONFIRM_CREATE_ANYWAY") {
    if (known.atStep.question === 0 || from.session !== known.atStep.question) {
      breach(known, "I3: Create anyway was sent by a confirmation of another question than the one that is open");
    }
  } else if (from.turn !== known.turn) {
    breach(known, `I3: ${sentBy} was sent by a callback of a document that a modal or a write has replaced`);
  }
}

// The button whose call this is, by the handler and the payload: the call of a write says which
// of the five sent it.
function senderOf(sent: Sent, findingId: string): Act | undefined {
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

// I1, I2 and I3 for a call, at the moment at which the app sends it.
function noteCall(known: Known, sent: Sent, findingId: string): void {
  if (sent.handler === "getFinding") {
    if (known.mount === 0) {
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
  known.reached.add(sentBy === "RUN_CHECK" ? "a check was sent" : sentBy === "REVALIDATE" ? "a revalidation was sent" : "a call for a work item was sent");
  noteOrigin(known, sentBy);
  known.turn += 1;
  if (known.mount === 0) {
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
      if (known.session === undefined) {
        breach(known, "I1: a revalidation was sent while no modal of a revalidation is open");
      } else if (CheckPayloadSchema.parse(sent.payload).revisionJson !== (known.session.typed ?? known.session.startText)) {
        breach(known, "I1: a revalidation sent another text than the one that the open modal shows");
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
// began last, and nothing of an answer to an earlier one. When nothing is under way
// and no modal is open, the buttons that depend on the view alone are there for it, and for no
// other.
function noteTheScreen(known: Known): void {
  const doc = known.documents.at(-1);
  if (doc === undefined) {
    breach(known, "the app gave no document");
    return;
  }
  if (known.mount === 0) {
    return;
  }
  const offered = new Set(offeredIn(doc).map(({ act }) => act));
  if (known.view.status === "loading") {
    if (screenOf(doc).filter((element) => element.type === "Spinner").length !== 1 || offered.size > 0) {
      breach(known, "the screen shows more than that it is loading, before a reading was answered");
    }
    return;
  }
  if (known.view.status === "failed") {
    if (!textsOnScreen(doc).includes(known.view.message) || offered.size > 0) {
      breach(known, "the screen does not show the failure of the newest reading alone");
    }
    return;
  }
  const shown = known.view.data;
  if (!textsOnScreen(doc).includes(`MedicationRequest.dosageInstruction on artifact revision ${shown.live.artifactHash.slice(0, 12)}`) || textsOnScreen(doc, "Lozenge").at(0) !== VERDICT_LABELS[shown.row.verdict]) {
    breach(known, "the screen does not show the finding of the newest reading");
  }
  if (!isWriteUnderWay(known) && known.session === undefined && known.question === undefined) {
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
  return OF_THE_REVALIDATION.includes(offer.act) || OF_THE_QUESTION.includes(offer.act) ? offer.session !== sessionNowOf(known, offer.act) : offer.turn !== known.turn;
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

// The user leaves the finding: its screen is taken away. A reading of it that is under way holds
// no button any more, and the screen that is mounted next reads for itself.
function leaves(known: Known, permissionsNow: string): void {
  known.mount = 0;
  known.permissionsWhenLeft = permissionsNow;
  known.owesAReading = false;
  known.newestReading = undefined;
  for (const sent of known.inFlight) {
    sent.endsAWrite = false;
  }
}

// The screen of the finding is mounted: it has a number of its own, and it begins as loading.
function mounts(known: Known, permissionsNow: string): void {
  known.mountsBegun += 1;
  known.mount = known.mountsBegun;
  known.turn += 1;
  known.view = { status: "loading" };
  known.newestReading = undefined;
  if (known.mountsBegun === 1) {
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
  };

  // The beginning is made with the handlers, as a user of another tab would have made it.
  await HANDLERS.loadSample(deps, request({}));
  const findingId = (await (await deps.repoFor("10000")).listAssessments()).at(0)?.mappings.find((candidate) => candidate.artifactName === "case-t")?.findingId;
  if (findingId === undefined) {
    throw new Error("the sample has no finding of case-t");
  }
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
    mount: 0,
    mountsBegun: 0,
    permissionsWhenLeft: "",
    turn: 0,
    newestReading: undefined,
    view: { status: "loading" },
    owesAReading: false,
    session: undefined,
    question: undefined,
    sessionsOpened: 0,
    handed: undefined,
    atStep: { session: 0, question: 0 },
    progress: 0,
    breaches: [],
    reached: new Set(),
  };

  host.command = (name, data) => {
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
    if (functionKey === "listAssessments" || functionKey === "getAssessment") {
      // The screen of the assessment is no part of the rules, so its readings are answered at once.
      // A call without a payload reaches the resolver with an empty object.
      known.elsewhere += 1;
      return HANDLERS[functionKey](deps, request(payload ?? {})).then((answer) => {
        known.elsewhere -= 1;
        known.progress += 1;
        return answer;
      });
    }
    return new Promise((resolve) => {
      const sent: Sent = { handler: functionKey, payload, answer: undefined, give: resolve, endsAWrite: false };
      noteCall(known, sent, findingId);
      known.inFlight.push(sent);
    });
  };

  function permissionsNow(): string {
    return [...permissions].sort().join(" ");
  }

  function runs(sent: Sent): Promise<unknown> {
    sent.answer ??= HANDLERS[sent.handler](deps, request(sent.payload)).then((answer) => {
      known.progress += 1;
      return answer;
    });
    return sent.answer;
  }

  // The answer is given, and with it what the host knows of the screen changes first: the view of
  // the reading that began last, and the reading that a write is followed by (after every
  // answer to a call for a work item, and after a check that was done). The screen that is
  // shown reads, also when the one before it sent the write; when none is shown, the write is over
  // with its answer.
  async function answers(sent: Sent): Promise<void> {
    const answer = AnswerSchema.parse(await runs(sent));
    known.inFlight.splice(known.inFlight.indexOf(sent), 1);
    if (sent.handler !== "getFinding") {
      known.owesAReading = known.mount !== 0 && (sent.handler === "createRemediation" || answer.ok);
    } else if (sent === known.newestReading) {
      known.view = answer.ok ? { status: "loaded", data: ViewSchema.parse(answer.data) } : { status: "failed", message: answer.error.message };
      if (!answer.ok) {
        known.reached.add("a reading failed");
      }
    }
    sent.give(answer);
  }

  // The callback is the one of this step, and what the run comes to by it is counted. One that the
  // host held back counts as of the past where it is: by its mounting, its modal or its turn. One
  // that does what the callback of the document of now does is not counted (review of the fix,
  // part B: 226 runs were counted as late there, and in 78 of them the callback was another one).
  function hands(offer: Offer): void {
    known.handed = offer;
    const isOfAnotherMount = offer.mount !== known.mount;
    if (!isOfAnotherMount && !isStaleHere(known, offer)) {
      return;
    }
    known.reached.add(isWriteUnderWay(known) ? "a callback of the past was handed over while a write was under way" : "a callback of the past was handed over while nothing was under way");
    if (isOfAnotherMount) {
      known.reached.add(
        known.mount === 0 ? "a callback of a screen that was left was handed over while no finding is shown" : "a callback of an earlier mounting was handed over while the finding is shown again",
      );
    } else if (offer.act === "REVALIDATE" && known.session !== undefined) {
      known.reached.add("Revalidate of an earlier modal was handed over while another one is open");
    } else if (offer.act === "CONFIRM_CREATE_ANYWAY" && known.question !== undefined) {
      known.reached.add("the confirmation of an earlier question was handed over while another one is open");
    } else if (!OF_THE_REVALIDATION.includes(offer.act) && !OF_THE_QUESTION.includes(offer.act)) {
      known.reached.add("a click of a document that a modal or a write has replaced was handed over");
    }
  }

  async function takes(step: Step): Promise<void> {
    known.handed = undefined;
    known.atStep = { session: known.session?.ordinal ?? 0, question: known.question ?? 0 };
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
      case "type": {
        const field = callbackFor(known, "TYPE", step.from);
        if (field !== undefined) {
          hands(field);
          // The text counts for the modal that is open when it is typed into the field of that modal.
          if (known.session !== undefined && field.mount === known.mount && field.session === known.session.ordinal) {
            known.session.typed = DRAFTS[step.draft];
          }
          field.callback({ target: { value: DRAFTS[step.draft] } });
        }
        return;
      }
      case "run": {
        const sent = known.inFlight.filter((candidate) => candidate.handler === step.handler && candidate.answer === undefined).at(step.nth);
        if (sent !== undefined) {
          await runs(sent);
        }
        return;
      }
      case "answer": {
        const sent = known.inFlight.filter((candidate) => candidate.handler === step.handler).at(step.nth);
        if (sent !== undefined) {
          await answers(sent);
        }
        return;
      }
      case "answerAll":
        for (let given = 0; known.inFlight.length > 0; given += 1) {
          const oldest = known.inFlight.at(0);
          if (oldest === undefined || given > 200) {
            throw new Error("the calls of the app do not end");
          }
          await answers(oldest);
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
      case "go": {
        const button = doc === undefined ? undefined : enabledButton(screenOf(doc), PLACES[step.to]);
        if (button === undefined) {
          throw new Error(`the app has no button ${PLACES[step.to]}`);
        }
        if (known.mount !== 0) {
          known.reached.add(step.to === "SETTINGS" ? "the finding was left for Settings" : "the finding was left for Assessments");
          // Before the click: the documents that it brings are of the screen that it goes to.
          leaves(known, permissionsNow());
        }
        button();
        return;
      }
      case "inspect": {
        const inspect = doc === undefined ? undefined : inspectOfCaseT(doc);
        if (inspect !== undefined) {
          mounts(known, permissionsNow());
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
    if (known.mountsBegun === 0) {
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

function go(to: Place): Step {
  return { do: "go", to };
}

// The reading of the screen that was mounted last is answered.
const READS_FIRST: Step = { do: "answer", handler: "getFinding", nth: -1 };

const click = fc.constantFrom<Click>(...CLICKS);
const draft = fc.constantFrom<Draft>("FIXED", "MISSING", "NOTED", "NO_JSON");
const late = fc.constantFrom<From>("LAST_OFFERED", "FIRST_OFFERED", "STALE_HERE", "OF_ANOTHER_MOUNT");
const handler = fc.constantFrom<Handler>("getFinding", "runCheck", "createRemediation");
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

// What a run is made of. A step on its own is drawn as often as not for a moment at which the
// screen does not offer it, so the ways of a user through the app are drawn as wholes too: a
// revalidation with or without a change, whose modal is left open or closed with Esc while the
// check is under way, the question of "Create anyway" with its answer, and the way out of
// the finding and back, at once or after a write was sent or the permissions changed. A click that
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
  { weight: 2, arbitrary: fc.boolean().map((confirms) => [act("ASK_CREATE_ANYWAY"), act(confirms ? "CONFIRM_CREATE_ANYWAY" : "CANCEL_QUESTION")]) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("run" as const), handler, nth }).map((run): Step[] => [run]) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant("answer" as const), handler, nth }).map((answer): Step[] => [answer]) },
  { weight: 5, arbitrary: fc.constant<Step[]>([ANSWER_ALL]) },
  { weight: 1, arbitrary: fc.constant<Step[]>([{ do: "failNextPermissions" }]) },
  // A write is answered, and the reading after it fails.
  {
    weight: 2,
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
  { weight: 2, arbitrary: fc.constant<Step[]>([act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), act("ASK_CREATE_ANYWAY"), act("CONFIRM_CREATE_ANYWAY", "STALE_HERE")]) },
);
// How a run opens: the first reading of the screen is answered, or it is left to the steps.
const opening = fc.oneof({ weight: 7, arbitrary: fc.constant<Step[]>([ANSWER_ALL]) }, { weight: 1, arbitrary: fc.constant<Step[]>([]) });
// size "max": without it fast-check 4.11 draws at most 2 * minLength + 10 phrases, whatever
// maxLength says (maxLengthFromMinLength, size "small"). So the intended 16 were 12.
const scenario: fc.Arbitrary<Scenario> = fc.record({
  beginning: fc.constantFrom<Beginning>(...BEGINNINGS),
  steps: fc.tuple(opening, fc.array(phrase, { minLength: 1, maxLength: 20, size: "max" })).map(([first, rest]) => [...first, ...rest.flat()]),
});

// The schedules of the reviews, as steps. The first four are of the review,
// with the one of finding 7 again in an order that has one operation at a
// time. A click that the reviewer made on a button that was enabled is LAST_OFFERED here: on the
// screen of the review that is the document of now, and on a screen that no longer offers the
// button it is a click that arrives late. The others are of the review of the fix,
// and the last one is the mutation of that review that only a test of the
// screen had caught.
const REVIEWED: { name: string; scenario: Scenario }[] = [
  {
    // Finding 5: the reading after Create work item fails while a revalidation and a Run check are
    // under way, and the reading after it succeeds. The screen forgot the revalidation, let its
    // modal open on the artifact of before, and a revalidation without a change sent that one.
    name: "finding 5: a reading that fails while a revalidation is under way",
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
    // Finding 6: the button that opens the modal is pressed late, while the revalidation of a modal
    // that was closed with Esc is under way, and Revalidate of that modal is pressed a second time
    // after its answer.
    name: "finding 6: the callbacks of a modal that was closed, handed over late",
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
    // Finding 7: the question of "Create anyway" is asked while a revalidation is under way, the
    // user loses the permission to create issues, and the confirmation is pressed late.
    name: "finding 7: a confirmation of Create anyway that arrives after the permission is gone",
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
    name: "finding 7, one operation at a time: the confirmation of a question that was cancelled",
    scenario: {
      beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE",
      steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), { do: "revoke", permission: "CREATE_ISSUES" }, act("CHECK_AGAIN"), ANSWER_ALL, act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // Finding A1: a revalidation is sent and held, Esc closes its modal, and the finding is left
    // and opened again. On the screen that was mounted anew the reviewer opened the modal and
    // pressed Revalidate without a change, which sent a second check beside the first. Then both
    // are answered, and a revalidation without a change has to keep the newest artifact.
    name: "finding A1: the finding is opened again while a revalidation is under way",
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
    // Finding A2, the main schedule: the click on "Create work item" is kept, the user opens
    // Settings, and the click is handed over. It created MHI-1.
    name: "finding A2: Create work item of a screen that was left for Settings",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, go("SETTINGS"), act("CREATE", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    name: "finding A2: Revalidate of a modal whose screen was taken away",
    scenario: { beginning: "CONFLICT", steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), types("FIXED"), go("SETTINGS"), act("REVALIDATE", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    name: "finding A2: the confirmation of Create anyway after the user went to another screen",
    scenario: { beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE", steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), go("ASSESSMENTS"), act("CONFIRM_CREATE_ANYWAY", "LAST_OFFERED"), ANSWER_ALL] },
  },
  {
    // The screen that is shown now is of a user who cannot create issues, and has no such button.
    name: "finding A2: Create work item of the screen before, after the finding was opened again without CREATE_ISSUES",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, go("ASSESSMENTS"), { do: "revoke", permission: "CREATE_ISSUES" }, INSPECT, ANSWER_ALL, act("CREATE", "OF_ANOTHER_MOUNT"), ANSWER_ALL],
    },
  },
  {
    // Finding A3: question A is asked and cancelled, question B is asked, and the confirmation of
    // A is handed over.
    name: "finding A3: the confirmation of a question that was cancelled, while the next question is open",
    scenario: {
      beginning: "OUTCOME_OPEN_WITHOUT_AN_ISSUE",
      steps: [ANSWER_ALL, act("ASK_CREATE_ANYWAY"), act("CANCEL_QUESTION"), act("ASK_CREATE_ANYWAY"), act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // The same with two modals of a revalidation: B has another text when Revalidate of A arrives.
    name: "finding A3: Revalidate of a modal that was cancelled, while the next modal is open with another text",
    scenario: {
      beginning: "CONFLICT",
      steps: [ANSWER_ALL, act("OPEN_REVALIDATION"), act("CANCEL_REVALIDATION"), act("OPEN_REVALIDATION"), types("FIXED"), act("REVALIDATE", "FIRST_OFFERED"), ANSWER_ALL],
    },
  },
  {
    // A button of the page belongs to the document that drew it. The click on "Run
    // check" is of before the check, and arrives after the reading that followed it.
    name: "a click on Run check of the document before a check, handed over after the finding was read again",
    scenario: { beginning: "REVALIDATION_REQUIRED", steps: [ANSWER_ALL, act("RUN_CHECK"), ANSWER_ALL, act("RUN_CHECK", "FIRST_OFFERED"), ANSWER_ALL] },
  },
];

// The clock of the screen is an interval of a second. It runs when a step lets it, and the
// time is the one that the run sets. Promises and setImmediate stay as they are.
function usesTheClockOfTheRun(): void {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
}

const LINE_OF_A_HANDLER = /^{"handler":"(getFinding|runCheck|createRemediation|loadSample|listAssessments|getAssessment)",/;

// The runs make handlers fail, and a handler logs each failure in one line.
// Those lines are kept out of the output of the test. What is given back is everything
// else that was written as an error, such as a warning of React about the screen.
function listensForOtherErrors(): () => unknown[][] {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  return () => logged.mock.calls.filter((written) => written.length !== 1 || typeof written[0] !== "string" || !LINE_OF_A_HANDLER.test(written[0]));
}

test.each(REVIEWED)("I1, I2 and I3 hold in $name", async ({ scenario: reviewed }) => {
  usesTheClockOfTheRun();
  const otherErrors = listensForOtherErrors();

  expect((await runOf(reviewed)).breaches).toEqual([]);
  expect(otherErrors()).toEqual([]);
});

// The seed and the number of runs are fixed, so that a run of the suite is the same every time.
const RUNS = { numRuns: 1000, seed: 20261214 };

// Of the runs of that seed, about twice as many come to each of these (16 Dec, in the order below:
// 135, 343, 136, 109, 158, 202, 471, 57, 568, 583, 678, 293, 308, 264, 285, 122, 102 and 36). A change
// that takes the runs away from what the rules are about, such as a button that the host no longer
// finds by its text, shows here.
const RUNS_THAT_REACH_AT_LEAST: Record<Reach, number> = {
  "a check was sent": 65,
  "a revalidation was sent": 170,
  "a call for a work item was sent": 65,
  "the question of Create anyway was asked": 50,
  "the modal of a revalidation was closed while its check was under way": 75,
  "a callback of the past was handed over while a write was under way": 100,
  "a callback of the past was handed over while nothing was under way": 235,
  "a reading failed": 28,
  "the finding was left for Assessments": 280,
  "the finding was left for Settings": 290,
  "the finding was opened again": 335,
  "the finding was opened again while a write was under way": 145,
  "the finding was opened again after its permissions changed": 150,
  "a callback of a screen that was left was handed over while no finding is shown": 130,
  "a callback of an earlier mounting was handed over while the finding is shown again": 140,
  "a click of a document that a modal or a write has replaced was handed over": 60,
  "Revalidate of an earlier modal was handed over while another one is open": 50,
  "the confirmation of an earlier question was handed over while another one is open": 18,
};

test(
  "I1, I2 and I3 hold for every order of clicks, late callbacks, held answers, failed readings, Esc and navigation",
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
      { ...RUNS, examples: REVIEWED.map((reviewed): [Scenario] => [reviewed.scenario]) },
    );

    expect(REACHES.filter((reach) => (runsThatReached.get(reach) ?? 0) < RUNS_THAT_REACH_AT_LEAST[reach])).toEqual([]);
    expect(otherErrors()).toEqual([]);
  },
  900_000,
);
