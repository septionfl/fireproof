import ForgeReconciler from "@forge/react";
import fc from "fast-check";
import { StrictMode, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { VERDICT_LABELS } from "../../src/engine/explain";
import { VERDICTS } from "../../src/engine/types";
import { FindingDetail } from "../../src/frontend/screens/FindingDetail";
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
// Here the screen runs on the reconciler of @forge/react, in StrictMode as the app does, against
// the handlers of the resolver over a KVS in memory and the fake Jira. This file is the host: it
// decides when the handler of a call runs and when its answer is given, hands over the callbacks of
// documents that were replaced long ago, fails a reading, and checks the three at every document
// and at every call.
// The root of @forge/react 12.6.1 is a legacy root, where StrictMode renders twice and runs an
// effect once. So the screen reads the finding once when it is mounted, and with I2 it has one
// reading at a time; tests/frontend/screens.test.ts holds the rule of the newest reading
//  where the screen is given another finding.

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

const REVALIDATION_TITLE = "Update artifact and revalidate";
const QUESTION_TITLE = "Create anyway";

type Offered = { act: Act; callback: Callback };

function modalWithTitle(doc: ForgeDoc, title: string): ForgeDoc | undefined {
  return elementsOf(doc, "Modal").find((modal) => textsOf(modal, "ModalTitle").includes(title));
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
  const onPage = elementsOf(doc).filter((element) => !inModals.has(element));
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

const InvokeSchema = z.looseObject({ functionKey: z.enum(["getFinding", "runCheck", "createRemediation"]), payload: z.unknown() });
type Handler = z.infer<typeof InvokeSchema>["functionKey"];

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

// What a run came to. A run that sends nothing and hands over nothing late holds every rule, so
// the test counts how many runs came to each of these.
const REACHES = [
  "a check was sent",
  "a revalidation was sent",
  "a call for a work item was sent",
  "the question of Create anyway was asked",
  "the modal of a revalidation was closed while its check was under way",
  "a callback was handed over late while a write was under way",
  "a callback was handed over late while nothing was under way",
  "a reading failed",
] as const;
type Reach = (typeof REACHES)[number];

// What the host knows of the screen, from what it gave the screen and what the screen gave it.
type Known = {
  documents: ForgeDoc[];
  // Every act that a document offered, with the modal of a revalidation that was open then.
  offers: { act: Act; callback: Callback; session: number }[];
  inFlight: Sent[];
  newestReading: Sent | undefined;
  // The answer to the reading that began last: what the screen shows.
  view: { status: "loading" } | { status: "loaded"; data: View } | { status: "failed"; message: string };
  // A write was answered, and the reading that follows it was not sent yet.
  owesAReading: boolean;
  session: Session | undefined;
  sessionsOpened: number;
  // Whether the question of "Create anyway" was open when the step of now began.
  wasAsked: boolean;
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
// held back: of the newest document that offered the act, or of the oldest one.
type From = "NOW" | "LAST_OFFERED" | "FIRST_OFFERED";

type Step =
  | { do: "act"; act: Click; from: From }
  | { do: "type"; draft: Draft; from: From }
  // The handler of the nth call of this kind that has not run yet runs, and its answer is kept.
  | { do: "run"; handler: Handler; nth: number }
  // The answer of the nth call of this kind that was not answered is given.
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
  | { do: "checkInAnotherTab" };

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

// I2 for a document, and I1 for the modal of a revalidation: its field shows the
// artifact of the newest view from when it opens until it closes.
function noteDocument(known: Known, doc: ForgeDoc): void {
  const before = known.documents.at(-1);
  known.documents.push(doc);
  const offered = offeredIn(doc);
  const writesOffered = offered.filter(({ act }) => WRITES.includes(act)).map(({ act }) => act);
  if (isWriteUnderWay(known) && writesOffered.length > 0) {
    breach(known, `I2: a document has ${writesOffered.join(", ")} enabled while a write or the reading after it is under way`);
  }
  if (modalWithTitle(doc, QUESTION_TITLE) !== undefined && (before === undefined || modalWithTitle(before, QUESTION_TITLE) === undefined)) {
    known.reached.add("the question of Create anyway was asked");
    if (isWriteUnderWay(known)) {
      breach(known, "I2: the question of Create anyway opened while a write or the reading after it is under way");
    }
  }
  const modal = modalWithTitle(doc, REVALIDATION_TITLE);
  const shown = modal === undefined ? undefined : elementsOf(modal, "TextArea").at(0)?.props.defaultValue;
  if (modal === undefined) {
    known.session = undefined;
  } else if (known.session === undefined) {
    known.sessionsOpened += 1;
    known.session = { ordinal: known.sessionsOpened, startText: String(shown), typed: undefined };
    if (shown !== (known.view.status === "loaded" ? JSON.stringify(known.view.data.artifact.resource, null, 2) : undefined)) {
      breach(known, "I1: the modal of a revalidation opened with another text than the artifact of the newest view");
    }
    if (isWriteUnderWay(known)) {
      breach(known, "I2: the modal of a revalidation opened while a write or the reading after it is under way");
    }
  } else if (shown !== known.session.startText) {
    breach(known, "I1: the field of the modal of a revalidation changed its text while the modal was open");
  }
  for (const { act, callback } of offered) {
    known.offers.push({ act, callback, session: known.session?.ordinal ?? 0 });
  }
}

// I1, I2 and I3 for a call, at the moment at which the screen sends it.
function noteCall(known: Known, sent: Sent, findingId: string): void {
  if (sent.handler === "getFinding") {
    sent.endsAWrite = known.owesAReading;
    known.owesAReading = false;
    known.newestReading = sent;
    return;
  }
  if (isWriteUnderWay(known)) {
    breach(known, `I2: ${sent.handler} was sent while a write or the reading after it is under way`);
  }
  if (known.view.status !== "loaded") {
    breach(known, `I3: ${sent.handler} was sent while the screen has no finding`);
    return;
  }
  const shown = known.view.data;
  const hasItsTimeCome = shown.recovery !== undefined && new Date().toISOString() >= shown.recovery.retryNotBefore;
  if (sent.handler === "runCheck") {
    const payload = CheckPayloadSchema.safeParse(sent.payload);
    known.reached.add(payload.data?.revisionJson === undefined ? "a check was sent" : "a revalidation was sent");
    if (!payload.success || payload.data.findingId !== findingId) {
      breach(known, "a check was sent with a payload that is not one of a check of this finding");
    } else if (payload.data.revisionJson === undefined) {
      if (!shown.canEdit || shown.live.targetConstraint.kind !== "ELEMENT") {
        breach(known, "I3: Run check was sent for a view that does not offer it");
      }
    } else {
      if (!shown.canEdit) {
        breach(known, "I3: a revalidation was sent for a view that does not offer it");
      }
      if (known.session === undefined) {
        breach(known, "I1: a revalidation was sent while no modal of a revalidation is open");
      } else if (payload.data.revisionJson !== (known.session.typed ?? known.session.startText)) {
        breach(known, "I1: a revalidation sent another text than the one that the open modal shows");
      }
    }
    return;
  }
  const payload = WorkItemPayloadSchema.safeParse(sent.payload);
  known.reached.add("a call for a work item was sent");
  if (!payload.success || payload.data.findingId !== findingId || (payload.data.recoverOnly === true && payload.data.confirmCreateAnyway === true)) {
    breach(known, "a call for a work item was sent with a payload that is not one of this finding");
  } else if (payload.data.recoverOnly === true) {
    if (!shown.canCreateWorkItem || !hasItsTimeCome) {
      breach(known, "I3: Check again was sent for a view that does not offer it");
    }
  } else if (payload.data.confirmCreateAnyway === true) {
    if (!shown.canCreateWorkItem || !hasItsTimeCome || !needsAction(shown)) {
      breach(known, "I3: Create anyway was sent for a view that does not offer it");
    }
    if (!known.wasAsked) {
      breach(known, "I3: Create anyway was sent by a confirmation whose question was not open");
    }
  } else if (shown.row.workItem !== "NONE" || !needsAction(shown) || !shown.canCreateWorkItem) {
    breach(known, "I3: Create work item was sent for a view that does not offer it");
  }
}

// What the screen shows when everything is at rest: the answer to the reading that began last, and
// nothing of an answer to an earlier one. When nothing is under way and no modal is
// open, the buttons that depend on the view alone are there for it, and for no other.
function noteTheScreen(known: Known): void {
  const doc = known.documents.at(-1);
  if (doc === undefined) {
    breach(known, "the screen gave no document");
    return;
  }
  const buttons = textsOf(doc, "Button");
  if (known.view.status === "loading") {
    if (elementsOf(doc, "Spinner").length !== 1 || buttons.length > 0) {
      breach(known, "the screen shows more than that it is loading, before a reading was answered");
    }
    return;
  }
  if (known.view.status === "failed") {
    if (!textsOf(doc).includes(known.view.message) || buttons.length > 0) {
      breach(known, "the screen does not show the failure of the newest reading alone");
    }
    return;
  }
  const shown = known.view.data;
  if (!textsOf(doc).includes(`MedicationRequest.dosageInstruction on artifact revision ${shown.live.artifactHash.slice(0, 12)}`) || textsOf(doc, "Lozenge").at(0) !== VERDICT_LABELS[shown.row.verdict]) {
    breach(known, "the screen does not show the finding of the newest reading");
  }
  if (!isWriteUnderWay(known) && known.inFlight.length === 0 && elementsOf(doc, "Modal").length === 0) {
    const offered = new Set(offeredIn(doc).map(({ act }) => act));
    const expected: [Act, boolean][] = [
      ["RUN_CHECK", shown.canEdit && shown.live.targetConstraint.kind === "ELEMENT"],
      ["OPEN_REVALIDATION", shown.canEdit],
      ["CREATE", shown.row.workItem === "NONE" && needsAction(shown) && shown.canCreateWorkItem],
    ];
    for (const [act, isExpected] of expected) {
      if (offered.has(act) !== isExpected) {
        breach(known, `at rest, ${act} is ${offered.has(act) ? "" : "not "}offered for a view that does ${isExpected ? "" : "not "}offer it`);
      }
    }
  }
}

function isAsked(known: Known): boolean {
  const doc = known.documents.at(-1);
  return doc !== undefined && modalWithTitle(doc, QUESTION_TITLE) !== undefined;
}

function callbackFor(known: Known, act: Act, from: From): { callback: Callback; session: number } | undefined {
  if (from === "NOW") {
    const doc = known.documents.at(-1);
    const offeredNow = doc === undefined ? undefined : offeredIn(doc).find((offered) => offered.act === act);
    return offeredNow === undefined ? undefined : { callback: offeredNow.callback, session: known.session?.ordinal ?? 0 };
  }
  const held = known.offers.filter((offer) => offer.act === act);
  return from === "LAST_OFFERED" ? held.at(-1) : held.at(0);
}

const rootsOfEarlierRuns = new Set<unknown>();
let rootOfThisRun: unknown = undefined;

// Lets everything that was begun come to rest: the promises of the handlers, the calls that the
// screen sends some promises after a click, and the effects of the reconciler. When two turns of
// the event loop pass without anything that the host sees, nothing is on its way.
async function comesToRest(known: Known): Promise<void> {
  let seen = -1;
  let turnsWithoutProgress = 0;
  for (let turn = 0; turnsWithoutProgress < 2; turn += 1) {
    if (turn > 200) {
      throw new Error("the screen did not come to rest");
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    turnsWithoutProgress = known.progress === seen ? turnsWithoutProgress + 1 : 0;
    seen = known.progress;
  }
}

// One run: the finding in its beginning, the screen on it, and every step with its checks. What is
// given back are the breaches of I1, I2 and I3, and of what the screen shows, in their order, and
// what the run came to.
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
    newestReading: undefined,
    view: { status: "loading" },
    owesAReading: false,
    session: undefined,
    sessionsOpened: 0,
    wasAsked: false,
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
    return new Promise((resolve) => {
      const sent: Sent = { handler: functionKey, payload, answer: undefined, give: resolve, endsAWrite: false };
      noteCall(known, sent, findingId);
      known.inFlight.push(sent);
    });
  };

  function runs(sent: Sent): Promise<unknown> {
    sent.answer ??= HANDLERS[sent.handler](deps, request(sent.payload)).then((answer) => {
      known.progress += 1;
      return answer;
    });
    return sent.answer;
  }

  // The answer is given, and with it what the host knows of the screen changes first: the view of
  // the reading that began last, and the reading that a write is followed by (after every
  // answer to a call for a work item, and after a check that was done).
  async function answers(sent: Sent): Promise<void> {
    const answer = AnswerSchema.parse(await runs(sent));
    known.inFlight.splice(known.inFlight.indexOf(sent), 1);
    if (sent.handler !== "getFinding") {
      known.owesAReading = sent.handler === "createRemediation" || answer.ok;
    } else if (sent === known.newestReading) {
      known.view = answer.ok ? { status: "loaded", data: ViewSchema.parse(answer.data) } : { status: "failed", message: answer.error.message };
      if (!answer.ok) {
        known.reached.add("a reading failed");
      }
    }
    sent.give(answer);
  }

  function reachesByHandingOver(from: From): void {
    if (from !== "NOW") {
      known.reached.add(isWriteUnderWay(known) ? "a callback was handed over late while a write was under way" : "a callback was handed over late while nothing was under way");
    }
  }

  async function takes(step: Step): Promise<void> {
    known.wasAsked = isAsked(known);
    switch (step.do) {
      case "act": {
        const offered = callbackFor(known, step.act, step.from);
        if (offered !== undefined) {
          reachesByHandingOver(step.from);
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
          reachesByHandingOver(step.from);
          // The text counts for the modal that is open when it is typed into the field of that modal.
          if (known.session !== undefined && field.session === known.session.ordinal) {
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
          if (oldest === undefined || given > 50) {
            throw new Error("the calls of the screen do not end");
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
    }
  }

  ForgeReconciler.render(createElement(StrictMode, null, createElement(FindingDetail, { findingId, onFailedUnseen: () => undefined })));
  await comesToRest(known);
  noteTheScreen(known);
  // Every call is answered after the last step, so that every write comes to its end.
  for (const step of [...steps, { do: "answerAll" } as const]) {
    await takes(step);
    await comesToRest(known);
    noteTheScreen(known);
  }
  if (known.owesAReading) {
    breach(known, "a write was answered and the finding was not read again");
  }
  return { breaches: known.breaches, reached: known.reached };
}

const ANSWER_ALL: Step = { do: "answerAll" };

function act(which: Click, from: From = "NOW"): Step {
  return { do: "act", act: which, from };
}

const click = fc.constantFrom<Click>(...CLICKS);
const draft = fc.constantFrom<Draft>("FIXED", "MISSING", "NOTED", "NO_JSON");
const late = fc.constantFrom<From>("LAST_OFFERED", "FIRST_OFFERED");
const handler = fc.constantFrom<Handler>("getFinding", "runCheck", "createRemediation");
const nth = fc.constantFrom(0, 0, 0, 1);

function types(text: Draft, from: From = "NOW"): Step {
  return { do: "type", draft: text, from };
}

// What a run is made of. A step on its own is drawn as often as not for a moment at which the
// screen does not offer it, so the two ways of a user through a modal are drawn as wholes too: a
// revalidation with or without a change, whose modal is left open or closed with Esc while the
// check is under way, and the question of "Create anyway" with its answer. A click that arrives
// late is as likely as one on the document of now.
const phrase: fc.Arbitrary<Step[]> = fc.oneof(
  { weight: 8, arbitrary: click.map((which) => [act(which)]) },
  { weight: 8, arbitrary: fc.tuple(click, late).map(([which, whence]) => [act(which, whence)]) },
  { weight: 3, arbitrary: fc.tuple(draft, fc.constantFrom<From>("NOW", "LAST_OFFERED", "FIRST_OFFERED")).map(([text, whence]) => [types(text, whence)]) },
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
);
// How a run opens: the first reading of the screen is answered, or it is left to the steps.
const opening = fc.oneof({ weight: 7, arbitrary: fc.constant<Step[]>([ANSWER_ALL]) }, { weight: 1, arbitrary: fc.constant<Step[]>([]) });
const scenario: fc.Arbitrary<Scenario> = fc.record({
  beginning: fc.constantFrom<Beginning>(...BEGINNINGS),
  steps: fc.tuple(opening, fc.array(phrase, { minLength: 1, maxLength: 16 })).map(([first, rest]) => [...first, ...rest.flat()]),
});

// The three schedules of the review, as steps, and the
// one of finding 7 again in an order that has one operation at a time. A click that the reviewer
// made on a button that was enabled is LAST_OFFERED here: on the screen of the review that is the
// document of now, and on a screen that no longer offers the button it is a click that arrives
// late.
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
        { do: "type", draft: "FIXED", from: "NOW" },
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
        { do: "type", draft: "FIXED", from: "NOW" },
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
        { do: "type", draft: "MISSING", from: "NOW" },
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
      steps: [
        ANSWER_ALL,
        act("ASK_CREATE_ANYWAY"),
        act("CANCEL_QUESTION"),
        { do: "revoke", permission: "CREATE_ISSUES" },
        act("CHECK_AGAIN"),
        ANSWER_ALL,
        act("CONFIRM_CREATE_ANYWAY", "FIRST_OFFERED"),
        ANSWER_ALL,
      ],
    },
  },
];

// The clock of the screen is an interval of a second. It runs when a step lets it, and the
// time is the one that the run sets. Promises and setImmediate stay as they are.
function usesTheClockOfTheRun(): void {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
}

const LINE_OF_A_HANDLER = /^{"handler":"(getFinding|runCheck|createRemediation|loadSample)",/;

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

// Of the runs of that seed, about twice as many come to each of these (14 Dec: 100, 382, 121, 92,
// 215, 153, 226 and 61). A change that takes the runs away from what the rules are about, such as
// a button that the host no longer finds by its text, shows here.
const RUNS_THAT_REACH_AT_LEAST: Record<Reach, number> = {
  "a check was sent": 50,
  "a revalidation was sent": 190,
  "a call for a work item was sent": 60,
  "the question of Create anyway was asked": 45,
  "the modal of a revalidation was closed while its check was under way": 100,
  "a callback was handed over late while a write was under way": 75,
  "a callback was handed over late while nothing was under way": 110,
  "a reading failed": 30,
};

test(
  "I1, I2 and I3 hold for every order of clicks, late callbacks, held answers, failed readings and Esc",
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
  600_000,
);
