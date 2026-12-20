import { describe, expect, test } from "vitest";

import { JiraError, type JiraClient } from "../../src/adapters/jira";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { InputError, NotFoundError, importBundle, type Actor } from "../../src/app/assessment";
import { CI_ACTOR_ID } from "../../src/app/ci-actor";
import { CURRENT_VERSIONS } from "../../src/app/evaluate";
import { MemoryRepository } from "../helpers/memory-repo";
import { MultipleMatchesError, PENDING_TIMEOUT_MS, RETRY_NOT_BEFORE_MS, UncertainOutcomeError, createRemediation, type RemediationDeps } from "../../src/app/remediation";
import { ConcurrencyError, LimitError, type Repository } from "../../src/app/repository";
import { closedByCheckAfterWorkItem, getFindingState, runCheck } from "../../src/app/revalidate";
import type { Finding, HistoryEntry, Remediation } from "../../src/app/types";
import { hashJson } from "../../src/engine/canonical";
import { CASE_T } from "../../src/sample/case-t";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { medicationRequest } from "../helpers/bundles";
import { fakeJira, type FakeIssue, type FakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { seqGen } from "../helpers/generation-ids";
import { observedKv } from "../helpers/observed-kv";
import { failingOnce, observedRepo, repoWithWriteHook } from "../helpers/observed-repo";

const ACTOR: Actor = { accountId: "synthetic-account-1" };
const CI: Actor = { accountId: CI_ACTOR_ID };
const PROJECT_ID = "10000";
const MISSING_HASH = hashJson(CASE_T.artifactMissing);
const FIXED_HASH = hashJson(CASE_T.artifactFixed);

// The times of a test. A create begins at START, and the plan's tests go on 61 seconds later.
const START = "2026-12-12T03:00:00.000Z";
const JUST_BEFORE_A_MINUTE_LATER = "2026-12-12T03:00:59.999Z";
const A_MINUTE_LATER = "2026-12-12T03:01:00.000Z";
const SIXTY_ONE_SECONDS_LATER = "2026-12-12T03:01:01.000Z";

// Messages for createRemediation and recovery.
const ALREADY_BEING_CREATED = "A work item is already being created for this finding.";
const CHANGED_MEANWHILE = "The finding changed while the work item was being prepared. Reload and try again.";
const NEEDS_NO_ACTION = "Only findings that need action can get a work item.";
const OTHER_RULES = "Re-import this assessment to use the current rules.";
// For the log only; the resolver answers CONFLICT with the concurrency message.
const NO_WORK_ITEM_TO_CHECK = "This finding has no work item to check again.";
const stillWaiting = (retryNotBefore: string): string => `ContextGuard is still waiting for Jira search to catch up. Check again after ${retryNotBefore}.`;
const notConfirmed = (retryNotBefore: string): string => `We could not confirm whether a work item was created. Check again after ${retryNotBefore}.`;
const createdButNotLinked = (label: string, retryNotBefore: string): string =>
  `A work item with label ${label} was created, but ContextGuard could not save the link yet. Choose Check again after ${retryNotBefore}.`;
const noneFound = (label: string): string => `No work item with label ${label} was found. If you are sure none was created, choose Create anyway.`;
const moreThanOne = (label: string): string => `More than one work item has label ${label}. Delete the duplicates in Jira, then choose Check again.`;

test("a create that is under way, and one whose outcome is not known, may be tried again after 60 seconds", () => {
  expect(PENDING_TIMEOUT_MS).toBe(60_000);
  expect(RETRY_NOT_BEFORE_MS).toBe(60_000);
});

async function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
}

function uncertainOf(reason: unknown): { message: string; correlationKey: string; retryNotBefore: string | undefined } {
  if (!(reason instanceof UncertainOutcomeError)) {
    throw new Error(`not an UncertainOutcomeError: ${String(reason)}`);
  }
  return { message: reason.message, correlationKey: reason.correlationKey, retryNotBefore: reason.retryNotBefore };
}

function concurrencyMessageOf(reason: unknown): string {
  if (!(reason instanceof ConcurrencyError)) {
    throw new Error(`not a ConcurrencyError: ${String(reason)}`);
  }
  return reason.message;
}

type Scene = {
  repo: Repository;
  jira: FakeJira;
  deps: RemediationDeps;
  assessmentId: string;
  findingId: string;
  setNow: (now: string) => void;
};

type OpenRepository = () => Promise<Repository>;

// The sample, imported as the bundled sample is. keys gives 000000000001, 000000000002 and so on,
// so that a test can tell a key that was used again from a new one.
async function sampleIn(repo: Repository, versions = CURRENT_VERSIONS): Promise<Scene> {
  let now = START;
  let keys = 0;
  const jira = fakeJira({ permissions: ["BROWSE_PROJECTS", "CREATE_ISSUES"] });
  const deps: RemediationDeps = {
    repo,
    now: () => now,
    jira: jira.client,
    newKey: () => {
      keys += 1;
      return String(keys).padStart(12, "0");
    },
    // This case is tested through the resolver, which logs what is noted here.
    noteUnsavedOutcome: (failure) => {
      throw new Error(`no test of this file leaves an outcome unsaved: ${String(failure)}`);
    },
  };
  const { assessmentId } = await importBundle({ ...deps, versions }, buildSampleBundle(), ACTOR, "BUNDLED");
  const findingId = (await repo.getAssessment(assessmentId))?.mappings.find((candidate) => candidate.artifactName === "case-t")?.findingId;
  if (findingId === undefined) {
    throw new Error("the sample has no finding for case-t");
  }
  return {
    repo,
    jira,
    deps,
    assessmentId,
    findingId,
    setNow: (next) => {
      now = next;
    },
  };
}

// The finding of case-t after a check of its current revision, which has no
// dosage instruction: CONFLICT. wrapped stands between createRemediation and the repository.
async function conflictOfCaseT(open: OpenRepository, wrapped: (repo: Repository) => Repository = (repo) => repo): Promise<Scene> {
  const scene = await sampleIn(wrapped(await open()));
  const checked = await runCheck(scene.deps, scene.findingId, ACTOR);
  expect(checked.live.verdict).toBe("CONFLICT");
  return scene;
}

async function remediationOf({ repo, findingId }: Scene): Promise<Remediation | undefined> {
  return (await repo.getFinding(findingId))?.remediation;
}

async function withRemediation({ repo, findingId }: Scene, remediation: Remediation): Promise<void> {
  const stored = await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error(`there is no finding ${findingId}`);
  }
  await repo.putFinding({ ...stored, remediation }, stored.revision);
}

function firstIssueOf(jira: FakeJira): FakeIssue {
  const issue = jira.created.at(0);
  if (issue === undefined) {
    throw new Error("the fake holds no issue");
  }
  return issue;
}

// An issue as createIssue makes it for this finding, put into Jira without createRemediation.
async function issueInJira({ jira, findingId }: Scene, correlationKey: string, artifactHash = MISSING_HASH): Promise<void> {
  await jira.client.createIssue({
    projectId: PROJECT_ID,
    issueTypeId: "10005",
    summary: "Resolve dosageInstruction conflict in case-t",
    description: { type: "doc", version: 1, content: [] },
    labels: ["contextguard", `cg-${correlationKey}`],
    binding: { findingId, correlationKey, artifactHash },
  });
  jira.calls.length = 0;
}

function forgetCalls(jira: FakeJira): void {
  jira.calls.length = 0;
}

// What a check of the fixed revision leaves when it stops before it writes the finding (R03): the
// artifact, the run, the evidence and the assessment are stored, and the record of the finding is
// as it was. The live verdict is then VERIFIED, for the fixed revision.
// Another revision of case-t that still has no dosage instruction, so the conflict stays.
const SECOND_DRAFT = medicationRequest({ intent: "order", note: [{ text: "Synthetic: second draft" }] });

async function checkThatStopsBeforeTheFinding({ deps, findingId }: Scene, repo: Repository, revision: unknown): Promise<void> {
  const stopping = { ...deps, repo: observedRepo(repo, failingOnce("putFinding")).repo };
  expect(await rejectionOf(runCheck(stopping, findingId, ACTOR, revision))).toEqual(new Error("synthetic crash"));
}

// IMP-08: every test runs with the repository in memory and with the one over KVS.
const REPOSITORIES: { name: string; open: OpenRepository }[] = [
  { name: "MemoryRepository", open: () => Promise.resolve(new MemoryRepository()) },
  { name: "KvsRepository", open: () => openKvsRepository(fakeKv(), PROJECT_ID, seqGen()) },
];

describe.each(REPOSITORIES)("with $name", ({ open }) => {
  test("creates one linked issue for a conflict", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;

    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });

    expect(jira.calls).toEqual(["pickIssueTypeId 10000", "createIssue 10000"]);
    expect(jira.created).toHaveLength(1);
    expect(firstIssueOf(jira)).toMatchObject({
      projectId: PROJECT_ID,
      summary: "Resolve dosageInstruction conflict in case-t",
      labels: ["contextguard", "cg-000000000001"],
      // The binding that the issue property holds.
      binding: { findingId, correlationKey: "000000000001", artifactHash: MISSING_HASH },
    });
    // createdAt. In the canonical form.
    expect(await remediationOf(scene)).toEqual({
      state: "CREATED",
      correlationKey: "000000000001",
      issueId: "10000",
      issueKey: "MHI-1",
      createdAt: START,
      forArtifactHash: MISSING_HASH,
    });
  });

  // A check closes a work item when it ran after the work item was created, so the time of
  // the work item is the one at which Jira had answered, not the one at which the create began.
  test("a work item is created at the time at which Jira had answered", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    const answeringLater: JiraClient = {
      ...jira.client,
      async createIssue(input) {
        const issue = await jira.client.createIssue(input);
        setNow("2026-12-12T03:00:02.000Z");
        return issue;
      },
    };

    await createRemediation({ ...deps, jira: answeringLater }, PROJECT_ID, findingId, ACTOR);

    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", createdAt: "2026-12-12T03:00:02.000Z" });
  });

  test("concurrent createRemediation creates one issue", async () => {
    const { jira, deps, findingId } = await conflictOfCaseT(open);

    const outcomes = await Promise.allSettled([createRemediation(deps, PROJECT_ID, findingId, ACTOR), createRemediation(deps, PROJECT_ID, findingId, ACTOR)]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const reasons = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome): unknown => outcome.reason);
    expect(reasons.at(0)).toBeInstanceOf(ConcurrencyError);
    expect(jira.created).toHaveLength(1);
  });

  // AT11.
  test("ambiguous create, issue exists", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));

    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toEqual({
      message: notConfirmed(A_MINUTE_LATER),
      correlationKey: "000000000001",
      retryNotBefore: A_MINUTE_LATER,
    });
    const uncertain = { state: "UNCERTAIN", correlationKey: "000000000001", since: START, retryNotBefore: A_MINUTE_LATER, forArtifactHash: MISSING_HASH };
    expect(await remediationOf(scene)).toEqual(uncertain);

    forgetCalls(jira);
    setNow(JUST_BEFORE_A_MINUTE_LATER);
    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toEqual({
      message: stillWaiting(A_MINUTE_LATER),
      correlationKey: "000000000001",
      retryNotBefore: A_MINUTE_LATER,
    });
    expect(jira.calls).toEqual([]);
    expect(await remediationOf(scene)).toEqual(uncertain);

    setNow(SIXTY_ONE_SECONDS_LATER);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001"]);
    expect(await remediationOf(scene)).toEqual({
      state: "CREATED",
      correlationKey: "000000000001",
      issueId: "10000",
      issueKey: "MHI-1",
      createdAt: SIXTY_ONE_SECONDS_LATER,
      forArtifactHash: MISSING_HASH,
    });
    expect(jira.created).toHaveLength(1);
  });

  test("ambiguous create, issue not found: requires explicit confirmation", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    jira.failNext("createIssue", new JiraError(504, "synthetic gateway timeout"));
    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);
    const uncertain = await remediationOf(scene);
    expect(uncertain).toMatchObject({ state: "UNCERTAIN", correlationKey: "000000000001" });

    forgetCalls(jira);
    setNow(SIXTY_ONE_SECONDS_LATER);
    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toEqual({
      message: noneFound("cg-000000000001"),
      correlationKey: "000000000001",
      retryNotBefore: undefined,
    });
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001"]);
    expect(await remediationOf(scene)).toEqual(uncertain);

    forgetCalls(jira);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true })).toEqual({ id: "10000", key: "MHI-1" });
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001", "pickIssueTypeId 10000", "createIssue 10000"]);
    // The label of the first try, so that an issue of that try stays findable beside this one.
    expect(firstIssueOf(jira)).toMatchObject({ labels: ["contextguard", "cg-000000000001"], binding: { findingId, correlationKey: "000000000001", artifactHash: MISSING_HASH } });
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey: "000000000001", issueKey: "MHI-1" });
    expect(jira.created).toHaveLength(1);
  });

  test("confirmation before retryNotBefore is refused", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    jira.failNext("createIssue", new JiraError(504, "synthetic gateway timeout"));
    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);

    forgetCalls(jira);
    setNow(JUST_BEFORE_A_MINUTE_LATER);
    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true })))).toEqual({
      message: stillWaiting(A_MINUTE_LATER),
      correlationKey: "000000000001",
      retryNotBefore: A_MINUTE_LATER,
    });
    expect(jira.calls).toEqual([]);
    expect(jira.created).toHaveLength(0);
  });

  // The plan's "t < retryNotBefore": at the time itself the search runs.
  test("at retryNotBefore itself the label is searched for", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);

    setNow(A_MINUTE_LATER);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
  });

  test.each([{ confirmCreateAnyway: false }, { confirmCreateAnyway: true }])("multiple matches are never auto-linked ($confirmCreateAnyway)", async (opts) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);
    const uncertain = await remediationOf(scene);
    await issueInJira(scene, "000000000001");
    expect(jira.created).toHaveLength(2);

    setNow(SIXTY_ONE_SECONDS_LATER);
    const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, opts));

    expect(refusal).toBeInstanceOf(MultipleMatchesError);
    expect(refusal).toHaveProperty("message", moreThanOne("cg-000000000001"));
    expect(refusal).toHaveProperty("label", "cg-000000000001");
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001"]);
    expect(await remediationOf(scene)).toEqual(uncertain);
    expect(jira.created).toHaveLength(2);
  });

  // A search that Jira could not answer in full links nothing and creates nothing.
  test.each([{ confirmCreateAnyway: false }, { confirmCreateAnyway: true }])(
    "a label search that fails links and creates nothing ($confirmCreateAnyway)",
    async (opts) => {
      const scene = await conflictOfCaseT(open);
      const { jira, deps, findingId, setNow } = scene;
      jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
      expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);
      const uncertain = await remediationOf(scene);
      const morePages = new JiraError(200, "Jira has more pages of issues than are read.");

      forgetCalls(jira);
      setNow(SIXTY_ONE_SECONDS_LATER);
      jira.failNext("findIssuesByLabel", morePages);

      expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, opts))).toBe(morePages);
      expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001"]);
      expect(await remediationOf(scene)).toEqual(uncertain);
      expect(jira.created).toHaveLength(1);
    },
  );

  test("definite rejection allows a clean retry", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, findingId } = scene;
    const deps = { ...scene.deps, rejectionStatuses: new Set([400]) };
    const refusal = new JiraError(400, "synthetic refusal");
    jira.failNext("createIssue", refusal);

    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBe(refusal);
    expect(await remediationOf(scene)).toBeUndefined();

    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(firstIssueOf(jira).labels).toEqual(["contextguard", "cg-000000000002"]);
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey: "000000000002" });
  });

  // A refusal says that the try that got it made no issue. It says nothing about an
  // earlier try with the same key, so the work item stays one whose outcome is not known, with its
  // key, and the issue of the earlier try is found by it.
  test.each<{ name: string; firstTry: (scene: Scene) => Promise<string> }>([
    {
      name: "a create that Jira answered with 504 after it made the issue",
      firstTry: async ({ jira, deps, findingId }) => {
        jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
        expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);
        return "000000000001";
      },
    },
    {
      name: "a create that stopped after Jira made the issue",
      firstTry: async (scene) => {
        await withRemediation(scene, { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: START, forArtifactHash: MISSING_HASH });
        await issueInJira(scene, "0123456789ab");
        return "0123456789ab";
      },
    },
    // The issue of the first try is bound to the revision
    // that the artifact had then, so that revision stays with the key.
    {
      name: "a create that Jira answered with 504 after it made the issue, for a revision that the artifact has left since",
      firstTry: async ({ jira, deps, findingId }) => {
        jira.failNextCreateAfterItStored(new JiraError(504, "synthetic gateway timeout"));
        expect(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(UncertainOutcomeError);
        const checked = await runCheck(deps, findingId, ACTOR, SECOND_DRAFT);
        expect(checked.live).toMatchObject({ verdict: "CONFLICT", artifactHash: hashJson(SECOND_DRAFT) });
        return "000000000001";
      },
    },
  ])("a second try that Jira refuses leaves the issue of the first try to be found: $name", async ({ firstTry }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId, setNow } = scene;
    const correlationKey = await firstTry(scene);
    const label = `cg-${correlationKey}`;
    expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);

    // Another caller, to whom Jira shows no issue, says that none was created, and is refused.
    const ofAnother = fakeJira({ permissions: ["BROWSE_PROJECTS", "CREATE_ISSUES"] });
    ofAnother.failNext("pickIssueTypeId", new JiraError(400, "synthetic refusal"));
    setNow(SIXTY_ONE_SECONDS_LATER);
    const refusal = await rejectionOf(createRemediation({ ...deps, jira: ofAnother.client }, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true }));

    const retryNotBefore = "2026-12-12T03:02:01.000Z";
    expect(uncertainOf(refusal)).toEqual({ message: notConfirmed(retryNotBefore), correlationKey, retryNotBefore });
    expect(ofAnother.calls).toEqual([`findIssuesByLabel 10000 ${label}`, "pickIssueTypeId 10000"]);
    expect(await remediationOf(scene)).toEqual({ state: "UNCERTAIN", correlationKey, since: SIXTY_ONE_SECONDS_LATER, retryNotBefore, forArtifactHash: MISSING_HASH });

    // The first caller again, with no confirmation, once the new time has come.
    forgetCalls(jira);
    setNow(retryNotBefore);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(jira.calls).toEqual([`findIssuesByLabel 10000 ${label}`]);
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey, issueId: "10000", issueKey: "MHI-1" });
    expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
    expect(ofAnother.created).toEqual([]);
  });

  test("other client errors are uncertain", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, findingId } = scene;
    const deps = { ...scene.deps, rejectionStatuses: new Set([400]) };
    jira.failNext("createIssue", new JiraError(409, "synthetic conflict"));

    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toEqual({
      message: notConfirmed(A_MINUTE_LATER),
      correlationKey: "000000000001",
      retryNotBefore: A_MINUTE_LATER,
    });
    expect(await remediationOf(scene)).toMatchObject({ state: "UNCERTAIN", correlationKey: "000000000001" });
  });

  // The set is DEFINITE_REJECTION_STATUSES ({400}) unless the
  // caller gives one. A failure that is no JiraError says nothing about what Jira did.
  test.each<{ name: string; rejectionStatuses: ReadonlySet<number> | undefined; failure: Error; state: string | undefined }>([
    { name: "status 400 and the set of the adapter", rejectionStatuses: undefined, failure: new JiraError(400, "synthetic refusal"), state: undefined },
    { name: "status 400 and a set without it", rejectionStatuses: new Set([422]), failure: new JiraError(400, "synthetic refusal"), state: "UNCERTAIN" },
    { name: "status 201 and a body that could not be read", rejectionStatuses: undefined, failure: new JiraError(201, "synthetic cut-off body"), state: "UNCERTAIN" },
    { name: "a failure that is no answer of Jira", rejectionStatuses: undefined, failure: new Error("synthetic network failure"), state: "UNCERTAIN" },
  ])("a create that fails with $name leaves the work item $state", async ({ rejectionStatuses, failure, state }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, findingId } = scene;
    jira.failNext("createIssue", failure);

    const refusal = await rejectionOf(createRemediation({ ...scene.deps, rejectionStatuses }, PROJECT_ID, findingId, ACTOR));

    expect((await remediationOf(scene))?.state).toBe(state);
    if (state === undefined) {
      expect(refusal).toBe(failure);
    } else {
      expect(refusal).toBeInstanceOf(UncertainOutcomeError);
    }
  });

  // A pickIssueTypeId that fails does so after PENDING_CREATE was written, and is
  // treated like any other failure of the create.
  test.each<{ status: number; state: string | undefined }>([
    { status: 400, state: undefined },
    { status: 503, state: "UNCERTAIN" },
  ])("an issue type that Jira does not give (status $status) leaves the work item $state", async ({ status, state }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    const failure = new JiraError(status, "synthetic failure");
    jira.failNext("pickIssueTypeId", failure);

    const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR));

    expect(jira.calls).toEqual(["pickIssueTypeId 10000"]);
    expect((await remediationOf(scene))?.state).toBe(state);
    if (state === undefined) {
      expect(refusal).toBe(failure);
    } else {
      expect(refusal).toBeInstanceOf(UncertainOutcomeError);
    }
  });

  test.each([
    { name: "10 seconds ago", startedAt: "2026-12-12T02:59:50.000Z" },
    { name: "a millisecond less than 60 seconds ago", startedAt: "2026-12-12T02:59:00.001Z" },
  ])("fresh pending is refused (begun $name)", async ({ startedAt }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    const pending: Remediation = { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt, forArtifactHash: MISSING_HASH };
    await withRemediation(scene, pending);

    expect(concurrencyMessageOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true })))).toBe(ALREADY_BEING_CREATED);
    expect(jira.calls).toEqual([]);
    expect(await remediationOf(scene)).toEqual(pending);
  });

  test.each([
    { name: "120 seconds ago", startedAt: "2026-12-12T02:58:00.000Z" },
    { name: "60 seconds ago", startedAt: "2026-12-12T02:59:00.000Z" },
  ])("stale pending is resolved by label (begun $name)", async ({ startedAt }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    await withRemediation(scene, { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt, forArtifactHash: MISSING_HASH });
    await issueInJira(scene, "0123456789ab");

    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });

    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
    expect(await remediationOf(scene)).toEqual({
      state: "CREATED",
      correlationKey: "0123456789ab",
      issueId: "10000",
      issueKey: "MHI-1",
      createdAt: START,
      forArtifactHash: MISSING_HASH,
    });
    expect(jira.created).toHaveLength(1);
  });

  // The search is for the binding of the stored work item, so an issue that has the label
  // and the binding of another artifact revision is not the issue of this create.
  test("stale pending is not linked to an issue with its label and another artifact revision", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    await withRemediation(scene, { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-12T02:58:00.000Z", forArtifactHash: MISSING_HASH });
    await issueInJira(scene, "0123456789ab", FIXED_HASH);

    expect(uncertainOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toEqual({
      message: noneFound("cg-0123456789ab"),
      correlationKey: "0123456789ab",
      retryNotBefore: undefined,
    });
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
  });

  // Decided 12 Dec : the call does not say that a
  // work item was created while the stored state says that the create is under way,
  // and it does not give the failure of the write as the outcome either. The outcome is open
  // until the label links the issue, from the time at which the create began and the timeout.
  // Who creates an issue cannot always see it (issue security), so
  // the text names the label and never the key.
  // The time moves while Jira creates the issue, so that the two times cannot be mistaken.
  test("CREATED persistence failure is recovered by label", async () => {
    let failed = false;
    const scene = await conflictOfCaseT(open, (repo) => ({
      ...repoWithWriteHook(repo, () => Promise.resolve()),
      putFinding(finding, expectedRevision) {
        if (finding.remediation?.state === "CREATED" && !failed) {
          failed = true;
          return Promise.reject(new Error("synthetic crash"));
        }
        return repo.putFinding(finding, expectedRevision);
      },
    }));
    const { jira, deps, findingId, setNow } = scene;
    const answeringLater: JiraClient = {
      ...jira.client,
      async createIssue(input) {
        const issue = await jira.client.createIssue(input);
        setNow("2026-12-12T03:00:02.000Z");
        return issue;
      },
    };

    const refusal = await rejectionOf(createRemediation({ ...deps, jira: answeringLater }, PROJECT_ID, findingId, ACTOR));

    expect(uncertainOf(refusal)).toEqual({ message: createdButNotLinked("cg-000000000001", A_MINUTE_LATER), correlationKey: "000000000001", retryNotBefore: A_MINUTE_LATER });
    expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
    expect(uncertainOf(refusal).message).not.toContain("MHI-");
    expect(refusal).toHaveProperty("cause", new Error("synthetic crash"));
    expect(jira.created).toHaveLength(1);
    expect(await remediationOf(scene)).toEqual({ state: "PENDING_CREATE", correlationKey: "000000000001", startedAt: START, forArtifactHash: MISSING_HASH });

    forgetCalls(jira);
    setNow(SIXTY_ONE_SECONDS_LATER);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-000000000001"]);
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey: "000000000001", issueId: "10000", issueKey: "MHI-1" });
    expect(jira.created).toHaveLength(1);
  });

  // The stored verdict is CONFLICT and the one that is computed now is VERIFIED: the state that a
  // check leaves when it stops before it writes the finding.
  test("live verdict is checked before create", async () => {
    const scene = await conflictOfCaseT(open);
    const { repo, jira, deps, findingId } = scene;
    await checkThatStopsBeforeTheFinding(scene, repo, CASE_T.artifactFixed);
    const state = (await getFindingState(deps, findingId))?.state;
    expect([state?.finding.recorded.verdict, state?.live.verdict]).toEqual(["CONFLICT", "VERIFIED"]);

    const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR));

    expect(refusal).toBeInstanceOf(InputError);
    expect(refusal).toHaveProperty("message", NEEDS_NO_ACTION);
    expect(jira.calls).toEqual([]);
    expect(await remediationOf(scene)).toBeUndefined();
  });

  test("existing remediation is returned", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    const created = await createRemediation(deps, PROJECT_ID, findingId, ACTOR);
    const stored = await remediationOf(scene);

    forgetCalls(jira);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true })).toEqual(created);
    expect(jira.calls).toEqual([]);
    expect(jira.created).toHaveLength(1);
    expect(await remediationOf(scene)).toEqual(stored);
  });

  // AT12.
  test("Done does not resolve the finding", async () => {
    const { jira, deps, findingId } = await conflictOfCaseT(open);
    const issue = await createRemediation(deps, PROJECT_ID, findingId, ACTOR);

    jira.setStatus(issue.id, "done");

    const state = (await getFindingState(deps, findingId))?.state;
    expect(state?.live.verdict).toBe("CONFLICT");
    expect(state?.finding.remediation?.state).toBe("CREATED");
  });

  // The finding is read again after PENDING_CREATE is written and
  // before Jira is asked for anything.
  test.each<{ name: string; change: (scene: Scene, repo: Repository) => Promise<void> }>([
    {
      name: "the artifact has another revision, which still conflicts",
      change: (scene, repo) => checkThatStopsBeforeTheFinding(scene, repo, SECOND_DRAFT),
    },
    {
      name: "the artifact has a revision that passes",
      change: (scene, repo) => checkThatStopsBeforeTheFinding(scene, repo, CASE_T.artifactFixed),
    },
    {
      name: "the claim is no longer one that needs action, for the same revision",
      change: async ({ assessmentId }, repo) => {
        const assessment = await repo.getAssessment(assessmentId);
        if (assessment === undefined) {
          throw new Error("the assessment is not stored");
        }
        const mappings = assessment.mappings.map((candidate) => (candidate.artifactName === "case-t" ? { ...candidate, applicability: "UNRESOLVED" as const } : candidate));
        await repo.putAssessment({ ...assessment, mappings }, assessment.revision);
      },
    },
  ])("a work item is not created when $name between PENDING_CREATE and the create", async ({ change }) => {
    let afterPending: () => Promise<void> = () => Promise.resolve();
    const scene = await conflictOfCaseT(open, (repo) => ({
      ...repoWithWriteHook(repo, () => Promise.resolve()),
      async putFinding(finding, expectedRevision) {
        const stored = await repo.putFinding(finding, expectedRevision);
        if (finding.remediation?.state === "PENDING_CREATE") {
          await afterPending();
        }
        return stored;
      },
    }));
    const { repo, jira, deps, findingId } = scene;
    const before = await repo.getFinding(findingId);
    afterPending = () => change(scene, repo);

    expect(concurrencyMessageOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toBe(CHANGED_MEANWHILE);

    expect(jira.calls).toEqual([]);
    expect(jira.created).toHaveLength(0);
    // A new revision without the work item: one for PENDING_CREATE, and one that takes it away.
    const after = await repo.getFinding(findingId);
    expect(after?.remediation).toBeUndefined();
    expect(after?.revision).toBe((before?.revision ?? 0) + 2);
  });

  // A try with the key of an earlier one never takes the work
  // item away, whatever ends it. The earlier try may have made an issue, so when the guard cancels the
  // second try the outcome is open again, with the key and the revision of the first.
  test.each<{ name: string; earlier: Remediation }>([
    {
      name: "a work item whose outcome is not known",
      earlier: { state: "UNCERTAIN", correlationKey: "0123456789ab", since: START, retryNotBefore: A_MINUTE_LATER, forArtifactHash: MISSING_HASH },
    },
    { name: "a create that stopped", earlier: { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: START, forArtifactHash: MISSING_HASH } },
  ])("a confirmed second try for $name that the artifact changes under leaves the outcome open with the key of the first", async ({ earlier }) => {
    let afterPending: () => Promise<void> = () => Promise.resolve();
    const scene = await conflictOfCaseT(open, (repo) => ({
      ...repoWithWriteHook(repo, () => Promise.resolve()),
      async putFinding(finding, expectedRevision) {
        const stored = await repo.putFinding(finding, expectedRevision);
        if (finding.remediation?.state === "PENDING_CREATE") {
          await afterPending();
        }
        return stored;
      },
    }));
    const { repo, jira, deps, findingId, setNow } = scene;
    await withRemediation(scene, earlier);
    await issueInJira(scene, "0123456789ab");
    const before = await repo.getFinding(findingId);

    // Another caller, to whom Jira shows no issue, says that none was created.
    const ofAnother = fakeJira({ permissions: ["BROWSE_PROJECTS", "CREATE_ISSUES"] });
    afterPending = () => checkThatStopsBeforeTheFinding(scene, repo, SECOND_DRAFT);
    setNow(SIXTY_ONE_SECONDS_LATER);
    const cancelled = await rejectionOf(createRemediation({ ...deps, jira: ofAnother.client }, PROJECT_ID, findingId, ACTOR, { confirmCreateAnyway: true }));

    expect(concurrencyMessageOf(cancelled)).toBe(CHANGED_MEANWHILE);
    expect(ofAnother.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
    expect(ofAnother.created).toEqual([]);
    const retryNotBefore = "2026-12-12T03:02:01.000Z";
    const after = await repo.getFinding(findingId);
    expect(after?.remediation).toEqual({ state: "UNCERTAIN", correlationKey: "0123456789ab", since: SIXTY_ONE_SECONDS_LATER, retryNotBefore, forArtifactHash: MISSING_HASH });
    expect(after?.revision).toBe((before?.revision ?? 0) + 2);

    // The first caller, once the new time has come: the issue of the first try is found and linked.
    afterPending = () => Promise.resolve();
    setNow(retryNotBefore);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey: "0123456789ab", issueKey: "MHI-1", forArtifactHash: MISSING_HASH });
    expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  });

  // A change while Jira creates the issue ends in CREATED for the
  // revision that the work item was prepared for.
  test("a change of the artifact while Jira creates the issue leaves a work item for the earlier revision", async () => {
    const scene = await conflictOfCaseT(open);
    const { repo, jira, deps, findingId } = scene;
    const changingMeanwhile: JiraClient = {
      ...jira.client,
      async createIssue(input) {
        await checkThatStopsBeforeTheFinding(scene, repo, CASE_T.artifactFixed);
        return jira.client.createIssue(input);
      },
    };

    expect(await createRemediation({ ...deps, jira: changingMeanwhile }, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });

    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", issueKey: "MHI-1", forArtifactHash: MISSING_HASH });
    expect((await getFindingState(deps, findingId))?.state.live.artifactHash).toBe(FIXED_HASH);
  });

  // A check by the CI gate writes a new revision of the finding, with its
  // verdict and history, and keeps the remediation that it found. The outcome of the try is then
  // written onto that revision, while it still holds this try, and the check stays as it is.
  test("a check by the CI pipeline between PENDING_CREATE and the create takes the try away on the revision of the check, and keeps its verdict and history", async () => {
    let afterPending: () => Promise<void> = () => Promise.resolve();
    const scene = await conflictOfCaseT(open, (repo) => ({
      ...repoWithWriteHook(repo, () => Promise.resolve()),
      async putFinding(finding, expectedRevision) {
        const stored = await repo.putFinding(finding, expectedRevision);
        if (finding.remediation?.state === "PENDING_CREATE") {
          await afterPending();
        }
        return stored;
      },
    }));
    const { repo, jira, deps, findingId } = scene;
    const before = await repo.getFinding(findingId);
    afterPending = async () => {
      afterPending = () => Promise.resolve();
      await runCheck(deps, findingId, CI, CASE_T.artifactFixed);
    };

    expect(concurrencyMessageOf(await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR)))).toBe(CHANGED_MEANWHILE);

    expect(jira.created).toHaveLength(0);
    const after = await repo.getFinding(findingId);
    expect(after?.remediation).toBeUndefined();
    // PENDING_CREATE, the check, and the revision that takes the try away.
    expect(after?.revision).toBe((before?.revision ?? 0) + 3);
    expect(after?.history.at(-1)).toMatchObject({ actor: CI.accountId, verdict: "VERIFIED", trigger: "CHECK" });
    expect((await getFindingState(deps, findingId))?.state.live).toMatchObject({ verdict: "VERIFIED", artifactHash: FIXED_HASH });
  });

  test("a check by the CI pipeline while Jira creates the issue leaves CREATED for the earlier revision on the revision of the check", async () => {
    const scene = await conflictOfCaseT(open);
    const { repo, jira, deps, findingId } = scene;
    const before = await repo.getFinding(findingId);
    const checkingMeanwhile: JiraClient = {
      ...jira.client,
      async createIssue(input) {
        await runCheck(deps, findingId, CI, CASE_T.artifactFixed);
        return jira.client.createIssue(input);
      },
    };

    expect(await createRemediation({ ...deps, jira: checkingMeanwhile }, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });

    const after = await repo.getFinding(findingId);
    expect(after?.remediation).toMatchObject({ state: "CREATED", issueKey: "MHI-1", forArtifactHash: MISSING_HASH });
    expect(after?.revision).toBe((before?.revision ?? 0) + 3);
    expect(after?.history.at(-1)).toMatchObject({ actor: CI.accountId, verdict: "VERIFIED", trigger: "CHECK" });
  });

  // The same for a create that Jira did not answer with an issue: the outcome is open, or (a
  // definite rejection of a first try) there is no work item, on the revision of the check.
  test.each<{ name: string; status: number; remediation: Partial<Remediation> | undefined }>([
    { name: "a gateway timeout", status: 504, remediation: { state: "UNCERTAIN", correlationKey: "000000000001", forArtifactHash: MISSING_HASH } },
    { name: "a definite rejection", status: 400, remediation: undefined },
  ])("a check by the CI pipeline while Jira answers the create with $name leaves the outcome of the try on the revision of the check", async ({ status, remediation }) => {
    const scene = await conflictOfCaseT(open);
    const { repo, jira, deps, findingId } = scene;
    const before = await repo.getFinding(findingId);
    const checkingMeanwhile: JiraClient = {
      ...jira.client,
      async createIssue() {
        await runCheck(deps, findingId, CI, CASE_T.artifactFixed);
        throw new JiraError(status, `Jira answered with status ${String(status)}.`);
      },
    };

    expect(await rejectionOf(createRemediation({ ...deps, jira: checkingMeanwhile }, PROJECT_ID, findingId, ACTOR))).toBeInstanceOf(status === 400 ? JiraError : UncertainOutcomeError);

    const after = await repo.getFinding(findingId);
    if (remediation === undefined) {
      expect(after?.remediation).toBeUndefined();
    } else {
      expect(after?.remediation).toMatchObject(remediation);
    }
    expect(after?.revision).toBe((before?.revision ?? 0) + 3);
    expect(after?.history.at(-1)).toMatchObject({ actor: CI.accountId, verdict: "VERIFIED", trigger: "CHECK" });
  });

  // a create writes the finding twice, as PENDING_CREATE and as CREATED. A finding
  // that has one revision left is refused before Jira is asked, because the issue would exist
  // and no revision would be left to name it.
  test.each<{ revision: number; outcome: string }>([
    { revision: 298, outcome: "CREATED" },
    { revision: 299, outcome: "refused" },
  ])("a finding at revision $revision of 300: the work item is $outcome", async ({ revision, outcome }) => {
    const scene = await conflictOfCaseT(open);
    const { repo, jira, deps, findingId } = scene;
    let stored = await repo.getFinding(findingId);
    while (stored !== undefined && stored.revision < revision) {
      stored = await repo.putFinding(stored, stored.revision);
    }

    const attempt = createRemediation(deps, PROJECT_ID, findingId, ACTOR);

    if (outcome === "CREATED") {
      expect(await attempt).toEqual({ id: "10000", key: "MHI-1" });
      expect(await repo.getFinding(findingId)).toMatchObject({ revision: 300, remediation: { state: "CREATED" } });
    } else {
      const refusal = await rejectionOf(attempt);
      expect(refusal).toBeInstanceOf(LimitError);
      expect(refusal).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
      expect(jira.calls).toEqual([]);
      expect(await repo.getFinding(findingId)).toEqual(stored);
    }
  });

  // "Check again" asks with recoverOnly. Such a call never creates an issue, whatever
  // else it says: a finding that has no work item is refused, as one that changed under the caller
  // is.
  test.each([{ recoverOnly: true }, { recoverOnly: true, confirmCreateAnyway: true }])(
    "a call that only recovers refuses a finding without a work item, and asks Jira for nothing ($confirmCreateAnyway)",
    async (opts) => {
      const scene = await conflictOfCaseT(open);
      const { jira, deps, findingId } = scene;

      const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, opts));

      expect(concurrencyMessageOf(refusal)).toBe(NO_WORK_ITEM_TO_CHECK);
      expect(refusal).toHaveProperty("key", `finding:${findingId}`);
      expect(jira.calls).toEqual([]);
      expect(await remediationOf(scene)).toBeUndefined();
    },
  );

  test("a call that only recovers gives the issue of a work item that is stored", async () => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    const created = await createRemediation(deps, PROJECT_ID, findingId, ACTOR);
    const stored = await remediationOf(scene);

    forgetCalls(jira);
    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR, { recoverOnly: true })).toEqual(created);
    expect(jira.calls).toEqual([]);
    expect(await remediationOf(scene)).toEqual(stored);
  });

  const OPEN_OUTCOMES: { name: string; earlier: Remediation }[] = [
    {
      name: "a work item whose outcome is not known",
      earlier: { state: "UNCERTAIN", correlationKey: "0123456789ab", since: "2026-12-12T02:58:00.000Z", retryNotBefore: "2026-12-12T02:59:00.000Z", forArtifactHash: MISSING_HASH },
    },
    { name: "a create that stopped", earlier: { state: "PENDING_CREATE", correlationKey: "0123456789ab", startedAt: "2026-12-12T02:58:00.000Z", forArtifactHash: MISSING_HASH } },
  ];

  test.each(OPEN_OUTCOMES)("a call that only recovers links the one issue of $name", async ({ earlier }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    await withRemediation(scene, earlier);
    await issueInJira(scene, "0123456789ab");

    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR, { recoverOnly: true })).toEqual({ id: "10000", key: "MHI-1" });

    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
    expect(await remediationOf(scene)).toMatchObject({ state: "CREATED", correlationKey: "0123456789ab", issueKey: "MHI-1" });
  });

  // "Create anyway" is another call, without recoverOnly. A call that says both creates nothing.
  test.each(OPEN_OUTCOMES.flatMap((outcome) => [{ ...outcome, confirmCreateAnyway: false }, { ...outcome, confirmCreateAnyway: true }]))(
    "a call that only recovers creates nothing for $name when no issue is found ($confirmCreateAnyway)",
    async ({ earlier, confirmCreateAnyway }) => {
      const scene = await conflictOfCaseT(open);
      const { jira, deps, findingId } = scene;
      await withRemediation(scene, earlier);

      const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, { recoverOnly: true, confirmCreateAnyway }));

      expect(uncertainOf(refusal)).toEqual({ message: noneFound("cg-0123456789ab"), correlationKey: "0123456789ab", retryNotBefore: undefined });
      expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
      expect(jira.created).toEqual([]);
      expect(await remediationOf(scene)).toEqual(earlier);
    },
  );

  test.each(OPEN_OUTCOMES)("a call that only recovers links none of two issues of $name", async ({ earlier }) => {
    const scene = await conflictOfCaseT(open);
    const { jira, deps, findingId } = scene;
    await withRemediation(scene, earlier);
    await issueInJira(scene, "0123456789ab");
    await issueInJira(scene, "0123456789ab");

    const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR, { recoverOnly: true }));

    expect(refusal).toBeInstanceOf(MultipleMatchesError);
    expect(refusal).toHaveProperty("message", moreThanOne("cg-0123456789ab"));
    expect(jira.calls).toEqual(["findIssuesByLabel 10000 cg-0123456789ab"]);
    expect(await remediationOf(scene)).toEqual(earlier);
    expect(jira.created).toHaveLength(2);
  });


  test("an assessment that was made under other rules gets no work item", async () => {
    const scene = await sampleIn(await open(), { ...CURRENT_VERSIONS, registry: "0.9.0" });
    const { jira, deps, findingId } = scene;

    const refusal = await rejectionOf(createRemediation(deps, PROJECT_ID, findingId, ACTOR));

    expect(refusal).toBeInstanceOf(InputError);
    expect(refusal).toHaveProperty("message", OTHER_RULES);
    expect(jira.calls).toEqual([]);
    expect(await remediationOf(scene)).toBeUndefined();
  });

  test("a finding that is not stored is not found", async () => {
    const { jira, deps } = await conflictOfCaseT(open);

    expect(await rejectionOf(createRemediation(deps, PROJECT_ID, `f_${"0".repeat(32)}`, ACTOR))).toBeInstanceOf(NotFoundError);
    expect(jira.calls).toEqual([]);
  });
});

function bytesOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

// The record that a create would store if Jira named the issue with the longest id
// and key that the adapter takes, 19 digits and a project key of 10 characters with 19 digits.
function createdWithTheLongestIssue(finding: Finding): Finding {
  const longest: Remediation = {
    state: "CREATED",
    correlationKey: "000000000001",
    issueId: "9".repeat(19),
    issueKey: `${"Z".repeat(10)}-${"9".repeat(19)}`,
    createdAt: START,
    forArtifactHash: MISSING_HASH,
  };
  return { ...finding, remediation: longest, revision: finding.revision + 2 };
}

// A history entry that names 18 evidence records, which the earlier limits let one artifact
// have. The repository holds a finding to its schema and to the size of a value, not to the limits
// of an import.
function largeEntryOf(finding: Finding, index: number): HistoryEntry {
  const minute = String(Math.floor(index / 60)).padStart(2, "0");
  const second = String(index % 60).padStart(2, "0");
  return {
    ...finding.recorded,
    evidenceIds: Array.from({ length: 18 }, (_, evidence) => `e_${String(evidence).padStart(32, "0")}`),
    at: `2026-12-11T04:${minute}:${second}.000Z`,
    actor: ACTOR.accountId,
    versions: CURRENT_VERSIONS,
    trigger: "REASSESS",
  };
}

// The finding of case-t with as much history as makes sizeOf give this number of bytes for it.
// The name of the actor of the last entry takes up what a whole entry would overshoot.
async function caseTGrownTo({ repo, findingId }: Scene, bytes: number, sizeOf: (finding: Finding) => number): Promise<Finding> {
  const stored = await repo.getFinding(findingId);
  if (stored === undefined) {
    throw new Error(`there is no finding ${findingId}`);
  }
  const withHistory = (history: HistoryEntry[]): Finding => ({ ...stored, history, revision: stored.revision + 1 });
  let history = stored.history;
  for (let next = [...history, largeEntryOf(stored, history.length)]; sizeOf(withHistory(next)) <= bytes; next = [...history, largeEntryOf(stored, history.length)]) {
    history = next;
  }
  const last = history.at(-1);
  if (last === undefined) {
    throw new Error("the finding has no history");
  }
  const padding = "x".repeat(bytes - sizeOf(withHistory(history)));
  const grown = await repo.putFinding({ ...stored, history: [...history.slice(0, -1), { ...last, actor: `${last.actor}${padding}` }] }, stored.revision);
  expect(sizeOf(grown)).toBe(bytes);
  return grown;
}

// What the create writes last is the largest record of the three, and
// its size is known but for the id and the key of the issue. So the record is measured with the
// longest of both before the first write and before Jira is asked: an issue that the finding can
// never name is not created.
test.each<{ name: string; bytes: number; sizeOf: (finding: Finding) => number; outcome: "CREATED" | "refused" }>([
  // PENDING_CREATE fits, and CREATED does not with any id.
  { name: "a finding of 229,791 bytes", bytes: 229_791, sizeOf: bytesOf, outcome: "refused" },
  {
    name: "a finding whose CREATED record with the longest id and key has 230,001 bytes",
    bytes: 230_001,
    sizeOf: (finding) => bytesOf(createdWithTheLongestIssue(finding)),
    outcome: "refused",
  },
  {
    name: "a finding whose CREATED record with the longest id and key has 230,000 bytes",
    bytes: 230_000,
    sizeOf: (finding) => bytesOf(createdWithTheLongestIssue(finding)),
    outcome: "CREATED",
  },
])("$name: the work item is $outcome", async ({ bytes, sizeOf, outcome }) => {
  const observed = observedKv(fakeKv());
  const scene = await conflictOfCaseT(() => openKvsRepository(observed.kv, PROJECT_ID, seqGen()));
  const { repo, jira, deps, findingId } = scene;
  const grown = await caseTGrownTo(scene, bytes, sizeOf);
  observed.sets.length = 0;

  const attempt = createRemediation(deps, PROJECT_ID, findingId, ACTOR);

  if (outcome === "CREATED") {
    expect(await attempt).toEqual({ id: "10000", key: "MHI-1" });
    expect(await repo.getFinding(findingId)).toMatchObject({ revision: grown.revision + 2, remediation: { state: "CREATED", issueKey: "MHI-1" } });
  } else {
    const refusal = await rejectionOf(attempt);
    expect(refusal).toBeInstanceOf(LimitError);
    expect(refusal).toHaveProperty("message", "Too large to store.");
    expect(observed.sets).toEqual([]);
    expect(jira.calls).toEqual([]);
    expect(jira.created).toEqual([]);
    expect(await repo.getFinding(findingId)).toEqual(grown);
  }
});

// A clock that moves one second at every reading, so that what happens later has a later time.
function tickingClock(): () => string {
  let seconds = 0;
  return () => {
    seconds += 1;
    const minute = String(Math.floor(seconds / 60)).padStart(2, "0");
    const second = String(seconds % 60).padStart(2, "0");
    return `2026-12-12T04:${minute}:${second}.000Z`;
  };
}

// F49, with the work item that createRemediation makes.
// tests/app/revalidate.test.ts has the same run with a CREATED remediation that the test wrote
// through the repository.
describe.each(REPOSITORIES)("with $name", ({ open }) => {
  test("F49: fixed, missing, createRemediation, fixed again: the third run uses the evidence of the first, is a run of its own, and closes the work item", async () => {
    const scene = await sampleIn(await open());
    const { repo, jira, assessmentId, findingId } = scene;
    const deps = { ...scene.deps, now: tickingClock() };

    const first = await runCheck(deps, findingId, ACTOR, CASE_T.artifactFixed);
    expect(first.live.verdict).toBe("VERIFIED");
    const [firstEvidenceId] = first.live.evidenceIds;
    expect(first.live.evidenceIds).toHaveLength(1);

    const second = await runCheck(deps, findingId, ACTOR, CASE_T.artifactMissing);
    expect(second.live.verdict).toBe("CONFLICT");
    const evidenceBefore = (await repo.listEvidence(assessmentId, "case-t")).map((record) => record.id);

    expect(await createRemediation(deps, PROJECT_ID, findingId, ACTOR)).toEqual({ id: "10000", key: "MHI-1" });
    expect(firstIssueOf(jira).binding.artifactHash).toBe(MISSING_HASH);

    const third = await runCheck(deps, findingId, ACTOR, CASE_T.artifactFixed);

    expect(third.live.verdict).toBe("VERIFIED");
    expect(third.live.evidenceIds).toEqual([firstEvidenceId]);
    expect((await repo.listEvidence(assessmentId, "case-t")).map((record) => record.id)).toEqual(evidenceBefore);
    const runs = await repo.listCheckRuns(findingId);
    expect(runs.map((run) => [run.result, run.artifactHash, run.evidenceId === firstEvidenceId])).toEqual([
      ["ENTAILS", FIXED_HASH, true],
      ["DISJOINT", MISSING_HASH, false],
      ["ENTAILS", FIXED_HASH, true],
    ]);
    expect(third.finding.remediation).toMatchObject({ state: "CREATED", issueKey: "MHI-1", forArtifactHash: MISSING_HASH });
    expect(closedByCheckAfterWorkItem(third, runs)).toBe(true);
  });
});
