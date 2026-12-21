import ForgeReconciler from "@forge/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { JiraError, type Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { hashJson } from "../../src/engine/canonical";
import { IssuePanel } from "../../src/frontend/screens/IssuePanel";
import { HANDLERS, issueFinding, type HandlerDeps } from "../../src/resolvers/handlers";
import { CASE_T } from "../../src/sample/case-t";
import { ciDeps } from "../helpers/ci-deps";
import { SYNTHETIC, mapping, medicationRequest, syntheticPair } from "../helpers/bundles";
import { fakeJira, type FakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";

// The panel of a Jira issue runs as the screens of the project page do
// (tests/frontend/screens.test.ts): on the reconciler of @forge/react, over globalThis.__bridge.
// The host of this file keeps the document, and answers invoke with the one function of the panel's
// resolver over a KVS in memory and the fake Jira. It has no answer to any other call, so a panel
// that asked the host for more than its document and issueFinding would fail its test.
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
const PROJECT = { accountId: "synthetic-account-1", extension: { project: { id: "10000" } } };

afterEach(() => {
  vi.restoreAllMocks();
});

// Project 10000 of one Jira site: its storage, its Jira, and a clock that the test can move.
type Site = { deps: HandlerDeps; jira: FakeJira; setNow: (now: string) => void; as: (permissions: Permission[]) => HandlerDeps };

function site(): Site {
  const kv = fakeKv();
  const newGeneration = seqGen();
  let now = "2026-12-12T03:00:00.000Z";
  const jira = fakeJira({ permissions: ADMIN });
  const deps: HandlerDeps = {
    repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
    resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
    jira: jira.client,
    now: () => now,
    newKey: () => "000000000000",
    ci: ciDeps(kv),
  };
  return {
    deps,
    jira,
    setNow: (next) => {
      now = next;
    },
    as: (permissions) => ({ ...deps, jira: fakeJira({ permissions }).client }),
  };
}

// The sample, with the finding of case-t after a check of its current revision, which has no
// dosage instruction, and the work item of that finding: the first issue of the fake, 10000.
async function withWorkItemOfCaseT(at: Site): Promise<string> {
  expect(await HANDLERS.loadSample(at.deps, { payload: {}, context: PROJECT })).toMatchObject({ ok: true, data: { created: true } });
  const assessment = (await (await at.deps.repoFor("10000")).listAssessments()).at(0);
  const findingId = assessment?.mappings.find((mapping) => mapping.artifactName === "case-t")?.findingId;
  if (findingId === undefined) {
    throw new Error("the sample has no finding of case-t");
  }
  expect(await HANDLERS.runCheck(at.deps, { payload: { findingId }, context: PROJECT })).toMatchObject({ ok: true, data: { verdict: "CONFLICT" } });
  expect(await HANDLERS.createRemediation(at.deps, { payload: { findingId }, context: PROJECT })).toMatchObject({ ok: true });
  expect(at.jira.created.map((issue) => issue.id)).toEqual(["10000"]);
  return findingId;
}

// What invoke awaits when the host rejects a call. It is a thenable and no promise of its own
// making, because what the host rejects with need not be an Error.
function rejectingWith(reason: unknown): { then: (resolved: unknown, rejected: (reason: unknown) => void) => void } {
  return {
    then: (_resolved, rejected) => {
      rejected(reason);
    },
  };
}

type Panel = { doc: () => ForgeDoc; invoked: string[] };

// The reconciler keeps the panel of an earlier test. Every panel has one root, so the documents
// of the roots of earlier tests are left out.
const rootsOfEarlierPanels = new Set<unknown>();
let rootOfThisPanel: unknown = undefined;

// One user who opens the issue with this id in project 10000, and expands the panel. invoke is
// what the resolver of the panel would answer, or the rejection with the reason that is given.
function openPanel(deps: HandlerDeps, issueId: string, rejection?: { reason: unknown }): Panel {
  rootsOfEarlierPanels.add(rootOfThisPanel);
  let sent: unknown = undefined;
  const invoked: string[] = [];
  host.command = (name, data) => {
    if (name === "reconcile") {
      const { forgeDoc } = z.looseObject({ forgeDoc: z.unknown() }).parse(data);
      if (!rootsOfEarlierPanels.has(forgeDoc)) {
        rootOfThisPanel = forgeDoc;
        sent = forgeDoc;
      }
      return undefined;
    }
    if (name !== "invoke") {
      throw new Error(`the host has no answer to ${name}`);
    }
    const { functionKey, payload } = InvokeSchema.parse(data);
    invoked.push(functionKey);
    if (rejection !== undefined) {
      return rejectingWith(rejection.reason);
    }
    if (functionKey !== "issueFinding") {
      throw new Error(`the resolver of the panel has no ${functionKey}`);
    }
    // A call without a payload reaches the resolver with an empty object, as on the tenant.
    return issueFinding(deps, { payload: payload ?? {}, context: { ...PROJECT, extension: { ...PROJECT.extension, issue: { id: issueId } } } });
  };
  ForgeReconciler.render(createElement(IssuePanel));
  return { doc: () => ForgeDocSchema.parse(sent), invoked };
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

async function shows(panel: Panel, text: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(textsOf(panel.doc())).toContain(text);
    },
    { timeout: 10_000 },
  );
}

function lozengesOf(panel: Panel): unknown[] {
  return elementsOf(panel.doc(), "Lozenge").map((lozenge) => ({ appearance: lozenge.props.appearance, text: ownText(lozenge) }));
}

function messagesOf(panel: Panel): unknown[] {
  return elementsOf(panel.doc(), "SectionMessage").map((message) => ({ appearance: message.props.appearance, title: message.props.title, texts: textsOf(message, "Text") }));
}

// The panel has no button and writes nothing, and asks its resolver once.
function expectsAPanelThatOnlyReads(panel: Panel): void {
  expect(elementsOf(panel.doc(), "Button")).toEqual([]);
  expect(panel.invoked).toEqual(["issueFinding"]);
}

// A time as a screen shows it, which is the date and the time of the reader.
function shownTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

const NOT_LINKED = "This work item is not linked to a ContextGuard finding.";
// The claim has a name, and its path stands below the line that names it.
const CLAIM_OF_CASE_T = "Dosage instructions in case-t";
const PATH_OF_CASE_T = "MedicationRequest.dosageInstruction";
const ASSESSMENT_OF_CASE_T = "Assessment: Meridian sample migration";
const OPEN_CONTEXTGUARD = "Open ContextGuard on the project page to act on it.";
const DONE_NOT_VERIFIED =
  "No passing check has been recorded for the current artifact revision. Moving the work item to Done does not resolve this finding.";
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";

test("the panel of an issue that is the work item of no finding says so", async () => {
  const at = site();
  await withWorkItemOfCaseT(at);

  const panel = openPanel(at.deps, "10001");
  await shows(panel, NOT_LINKED);

  expect(textsOf(panel.doc())).toEqual([NOT_LINKED]);
  expect(lozengesOf(panel)).toEqual([]);
  expectsAPanelThatOnlyReads(panel);
});

test("the panel of a work item that is open shows the verdict, the claim, the assessment and the next step", async () => {
  const at = site();
  await withWorkItemOfCaseT(at);

  const panel = openPanel(at.deps, "10000");
  await shows(panel, OPEN_CONTEXTGUARD);

  expect(lozengesOf(panel)).toEqual([{ appearance: "removed", text: "Confirmed conflict" }]);
  expect(textsOf(panel.doc(), "Text")).toEqual([
    CLAIM_OF_CASE_T,
    PATH_OF_CASE_T,
    ASSESSMENT_OF_CASE_T,
    "Next step: Update the artifact with the fix, then revalidate.",
    OPEN_CONTEXTGUARD,
  ]);
  // The path is small and subtle, below the line that names the claim.
  expect(
    elementsOf(panel.doc(), "Text")
      .slice(0, 2)
      .map((text) => [ownText(text), text.props.size, text.props.color]),
  ).toEqual([
    [CLAIM_OF_CASE_T, undefined, undefined],
    [PATH_OF_CASE_T, "small", "color.text.subtle"],
  ]);
  expect(messagesOf(panel)).toEqual([]);
  expectsAPanelThatOnlyReads(panel);
});

// On the issue itself: Done in Jira is no verdict.
test("the panel of a work item that is Done in Jira while no check passed warns that the finding is not resolved", async () => {
  const at = site();
  await withWorkItemOfCaseT(at);
  at.jira.setStatus("10000", "done");

  const panel = openPanel(at.deps, "10000");
  await shows(panel, DONE_NOT_VERIFIED);

  expect(lozengesOf(panel)).toEqual([{ appearance: "removed", text: "Confirmed conflict" }]);
  expect(messagesOf(panel)).toEqual([{ appearance: "warning", title: "Done in Jira, not verified", texts: [DONE_NOT_VERIFIED] }]);
  expect(textsOf(panel.doc(), "Text")).toEqual([CLAIM_OF_CASE_T, PATH_OF_CASE_T, ASSESSMENT_OF_CASE_T, DONE_NOT_VERIFIED]);
  expectsAPanelThatOnlyReads(panel);
});

// The text of the screen of the finding.
test("the panel of a work item whose finding a check resolved says when, and that Jira keeps its status", async () => {
  const at = site();
  const findingId = await withWorkItemOfCaseT(at);
  at.jira.setStatus("10000", "done");
  at.setNow("2026-12-12T03:40:00.000Z");
  const expectedArtifactHash = hashJson(CASE_T.artifactMissing);
  expect(await HANDLERS.runCheck(at.deps, { payload: { findingId, revisionJson: JSON.stringify(CASE_T.artifactFixed), expectedArtifactHash }, context: PROJECT })).toMatchObject({
    ok: true,
    data: { verdict: "VERIFIED" },
  });
  const resolved = `Finding resolved by a check run on ${shownTime("2026-12-12T03:40:00.000Z")}. ContextGuard doesn’t change the work item’s status in Jira.`;

  const panel = openPanel(at.deps, "10000");
  await shows(panel, resolved);

  expect(lozengesOf(panel)).toEqual([{ appearance: "success", text: "Selected check passed" }]);
  expect(textsOf(panel.doc(), "Text")).toEqual([CLAIM_OF_CASE_T, PATH_OF_CASE_T, ASSESSMENT_OF_CASE_T, resolved]);
  expect(messagesOf(panel)).toEqual([]);
  expect(at.jira.created.map((issue) => issue.status.category)).toEqual(["done"]);
  expectsAPanelThatOnlyReads(panel);
});

// As the page of an assessment says it when Jira gave no status.
test("the panel says that the Jira status is unavailable when Jira does not answer, and still gives the next step", async () => {
  const at = site();
  await withWorkItemOfCaseT(at);
  at.jira.setStatus("10000", "done");
  at.jira.failNext("listRemediationIssues", new JiraError(503, "Jira answered with status 503."));

  const panel = openPanel(at.deps, "10000");
  await shows(panel, OPEN_CONTEXTGUARD);

  expect(textsOf(panel.doc(), "Text")).toEqual([
    CLAIM_OF_CASE_T,
    PATH_OF_CASE_T,
    ASSESSMENT_OF_CASE_T,
    "Jira status unavailable",
    "Next step: Update the artifact with the fix, then revalidate.",
    OPEN_CONTEXTGUARD,
  ]);
  expect(messagesOf(panel)).toEqual([]);
  expectsAPanelThatOnlyReads(panel);
});

test("the panel shows what the resolver refused with its text", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const at = site();
  await withWorkItemOfCaseT(at);

  const panel = openPanel(at.as([]), "10000");
  await shows(panel, "You need the BROWSE_PROJECTS permission in this project.");

  expect(messagesOf(panel)).toEqual([{ appearance: "error", title: undefined, texts: ["You need the BROWSE_PROJECTS permission in this project."] }]);
  expect(lozengesOf(panel)).toEqual([]);
  expectsAPanelThatOnlyReads(panel);
});

// What invoke rejects with is no text for a user.
test("the panel shows the fixed text when invoke is rejected, and the reason goes to the console", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const reason = { message: "synthetic rejection of the runtime" };
  const at = site();

  const panel = openPanel(at.deps, "10000", { reason });
  await shows(panel, COULD_NOT_COMPLETE);

  expect(messagesOf(panel)).toEqual([{ appearance: "error", title: undefined, texts: [COULD_NOT_COMPLETE] }]);
  expect(consoleError.mock.calls).toEqual([["invoke issueFinding was rejected:", reason]]);
  expectsAPanelThatOnlyReads(panel);
});

// MedicationRequest.intent has no name, so the first line is the one of before the names,
// "<elementId> in <artifactName>". The finding is given a work item as
// tests/resolvers/handlers.test.ts gives one, because no work item is created for its verdict.
test("the panel of a finding whose claim has no name shows the path in its first line, and no line of the path below it", async () => {
  const at = site();
  const revision = medicationRequest({ intent: "order" });
  const bundle = { name: "Synthetic unsupported claim", specPairs: [syntheticPair()], artifacts: [{ name: "x", revisions: [revision] }], evidence: [], mappings: [mapping("x", SYNTHETIC, "MedicationRequest.intent")] };
  expect(await HANDLERS.importBundle(at.deps, { payload: { bundleJson: JSON.stringify(bundle) }, context: PROJECT })).toMatchObject({ ok: true, data: { created: true } });
  const repo = await at.deps.repoFor("10000");
  const findingId = (await repo.listAssessments()).at(0)?.mappings.at(0)?.findingId;
  const stored = findingId === undefined ? undefined : await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error("the bundle has no finding");
  }
  await repo.putFinding(
    { ...stored, remediation: { state: "CREATED", correlationKey: "0123456789ab", issueId: "10005", issueKey: "MHI-5", createdAt: "2026-12-12T03:10:00.000Z", forArtifactHash: hashJson(revision) } },
    stored.revision,
  );

  const panel = openPanel(at.deps, "10005");
  await shows(panel, OPEN_CONTEXTGUARD);

  expect(textsOf(panel.doc(), "Text").slice(0, 2)).toEqual(["MedicationRequest.intent in x", "Assessment: Synthetic unsupported claim"]);
  expect(elementsOf(panel.doc(), "Text").filter((text) => text.props.size === "small")).toEqual([]);
  expectsAPanelThatOnlyReads(panel);
});
