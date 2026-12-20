import { z } from "zod";

import { JiraError, isNeedsAuthenticationError, type IssueStatus, type JiraClient, type Permission } from "../adapters/jira";
import type { KvLike } from "../adapters/kv-types";
import { StoredValueError } from "../adapters/kvs-repo";
import { InputError, NotFoundError, getAssessmentView, importBundle, type AppDeps } from "../app/assessment";
import { RUN_CHECK_ENVELOPE_BYTES } from "../app/payload-bytes";
import { MultipleMatchesError, PENDING_TIMEOUT_MS, UncertainOutcomeError, createRemediation } from "../app/remediation";
import { remediationLabel } from "../app/remediation-label";
import { ConcurrencyError, ImmutableRecordError, LimitError, RepositoryError, type Repository } from "../app/repository";
import { closedByCheckAfterWorkItem, getFindingState, runCheck } from "../app/revalidate";
import type { Assessment, AssessmentView, Finding, FindingState } from "../app/types";
import { CheckInputError } from "../engine/check";
import { verdictGroup } from "../engine/group";
import { SpecValidationError, assertJsonComplexity } from "../engine/snapshot";
import { nextStepText } from "../frontend/labels";
import { TokenAlreadyActiveError, TokenIncompleteError, TokenUnreadableError, createToken, revokeToken, tokenStateOf } from "../ci/tokens";
import { buildSampleBundle } from "../sample/sample-bundle";
import { CONTEXT_CANNOT_BE_USED, resolveCaller, type Caller } from "./auth";
import { fail, ok, type ErrorCode, type Result } from "./result";
import {
  recoveryOf,
  toFindingRow,
  type AssessmentListItem,
  type AssessmentPage,
  type CiGateView,
  type CreatedCiToken,
  type FindingRow,
  type FindingView,
  type IssueFinding,
  type JiraLookup,
} from "./views";

export type RequestLike = {
  payload: unknown;
  context: {
    accountId?: string;
    // The context of the panel of an issue names the issue. No other module has one.
    extension?: { project?: { id?: string; key?: string }; issue?: { id?: string } };
  };
};

export type HandlerDeps = {
  repoFor: (projectId: string) => Promise<Repository>;
  // A reset writes the new generation without opening the repository, so it works
  // when the stored generation cannot be read.
  resetProject: (projectId: string) => Promise<void>;
  jira: JiraClient;
  now: () => string;
  newKey: () => string;
  // The keys of the token of the CI gate, outside the data of a project; the URL of its web
  // trigger; and a new token.
  ci: { kv: KvLike; gateUrl: () => Promise<string>; newToken: () => string };
};

// What a handler that reads only is given. The resolver of the panel of an issue gets this
// much, so it has no reset and draws no key.
export type ReadDeps = Pick<HandlerDeps, "repoFor" | "jira" | "now">;

export type HandlerName =
  | "loadSample"
  | "importBundle"
  | "listAssessments"
  | "getAssessment"
  | "getFinding"
  | "runCheck"
  | "createRemediation"
  | "resetDemo"
  | "getCiGate"
  | "createCiToken"
  | "revokeCiToken";

type Handler = (deps: HandlerDeps, req: RequestLike) => Promise<Result<unknown>>;

// The texts that a user is shown. The message of an error of the
// repository, and of any error without a mapping, is for the log only.
const SAVED_AT_THE_SAME_TIME = "Another change was saved at the same time. Refresh and try again.";
const RECORD_DOES_NOT_MATCH = "A saved record does not match what was expected. Refresh and try again.";
const STORED_DATA_UNREADABLE = "Stored data could not be read. A project admin can reset the demo data in Settings.";
// The action of the Rovo agent answers with this text too.
export const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";
// A zod message and the message of JSON.parse can quote the input, so a payload that
// fails its schema and text that is no JSON get this text. The message of an InputError, a
// LimitError, a SpecValidationError and a CheckInputError holds nothing of the input and is passed
// on.
const INPUT_FAILED = "The input failed validation.";
const NOT_FOUND = "This item could not be found.";

// The message of the SyntaxError of JSON.parse quotes the text, so it is not kept.
export class JsonTextError extends Error {
  constructor() {
    super("The text is not JSON.");
    this.name = "JsonTextError";
  }
}

// A bundle and a revision arrive as text. The complexity check also refuses a number that
// JSON.parse read as Infinity, before anything is hashed. The CI gate reads the body of a POST
// with it.
export function parsedJsonOf(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      throw new JsonTextError();
    }
    throw error;
  }
  assertJsonComplexity(value);
  return value;
}

function failureOf(error: unknown): { code: ErrorCode; message: string } {
  if (error instanceof JsonTextError) {
    return { code: "INPUT_INVALID", message: INPUT_FAILED };
  }
  if (error instanceof InputError || error instanceof SpecValidationError || error instanceof CheckInputError || error instanceof LimitError) {
    return { code: "INPUT_INVALID", message: error.message };
  }
  if (error instanceof NotFoundError) {
    return { code: "NOT_FOUND", message: NOT_FOUND };
  }
  if (error instanceof ConcurrencyError) {
    return { code: "CONFLICT", message: SAVED_AT_THE_SAME_TIME };
  }
  // The two outcomes of a create that is open have texts of the plan, which name the label of the
  // work item and never an issue, so they are shown as they are.
  if (error instanceof UncertainOutcomeError || error instanceof MultipleMatchesError) {
    return { code: "CONFLICT", message: error.message };
  }
  if (error instanceof ImmutableRecordError) {
    return { code: "CONFLICT", message: RECORD_DOES_NOT_MATCH };
  }
  // The text says what to do and holds nothing of the token.
  if (error instanceof TokenAlreadyActiveError || error instanceof TokenIncompleteError || error instanceof TokenUnreadableError) {
    return { code: "CONFLICT", message: error.message };
  }
  if (error instanceof StoredValueError) {
    return { code: "UPSTREAM", message: STORED_DATA_UNREADABLE };
  }
  // A JiraError, an UnstorableValueError, a StorageError and anything else.
  return { code: "UPSTREAM", message: COULD_NOT_COMPLETE };
}

// JSON.stringify gives undefined for a payload that is undefined, which its type does not say.
function envelopeOf(payload: unknown): string | undefined {
  return JSON.stringify(payload);
}

type Rules<P> = { needs: readonly Permission[]; maxBytes: number; tooLarge: string; payload: z.ZodType<P> };
type Call<P, D> = { deps: D; caller: Caller; payload: P; context: RequestLike["context"] };

async function answerTo<P, D extends ReadDeps>(deps: D, req: RequestLike, rules: Rules<P>, run: (call: Call<P, D>) => Promise<Result<unknown>>): Promise<Result<unknown>> {
  // Plan refinement 47: the size is checked before anything is parsed.
  const envelope = envelopeOf(req.payload);
  if (envelope !== undefined && Buffer.byteLength(envelope, "utf8") > rules.maxBytes) {
    return fail("INPUT_INVALID", rules.tooLarge);
  }
  const caller = await resolveCaller(deps.jira, req);
  if (!caller.ok) {
    return caller;
  }
  const missing = rules.needs.find((permission) => !caller.data.permissions.has(permission));
  if (missing !== undefined) {
    return fail("FORBIDDEN", `You need the ${missing} permission in this project.`);
  }
  const payload = rules.payload.safeParse(req.payload);
  if (!payload.success) {
    return fail("INPUT_INVALID", INPUT_FAILED);
  }
  return run({ deps, caller: caller.data, payload: payload.data, context: req.context });
}

// What the log says of an error is its name and, for an error of the repository, its
// key. Nothing of the payload or of a stored value.
export function namedOf(error: unknown): { error: string; key: string | undefined } {
  return { error: error instanceof Error ? error.name : typeof error, key: error instanceof RepositoryError ? error.key : undefined };
}

// The one place that writes to the log. code: the code of the Result that the caller gets; a line
// without one is a failure that the caller was not answered with. The
// function of the Rovo action logs here too, under its own name.
export function logFailure(line: { handler: HandlerName | "rovoGetAssessmentStatus" | "issueFinding"; code?: ErrorCode; error: string | undefined; key: string | undefined }): void {
  console.error(JSON.stringify(line));
}

// Errors are mapped to a Result here and nowhere else. Every failure is logged once.
function handlerOf<P, D extends ReadDeps>(
  name: HandlerName | "issueFinding",
  rules: Rules<P>,
  run: (call: Call<P, D>) => Promise<Result<unknown>>,
): (deps: D, req: RequestLike) => Promise<Result<unknown>> {
  return async (deps, req) => {
    let failure: { code: ErrorCode; message: string };
    let thrown: { error: string; key: string | undefined } | undefined;
    try {
      const answer = await answerTo(deps, req, rules, run);
      if (answer.ok) {
        return answer;
      }
      failure = answer.error;
    } catch (error: unknown) {
      // Forge asks the user to allow access when this error leaves the resolver. It is no
      // failure of the app, so it gets no Result and no log line.
      if (isNeedsAuthenticationError(error)) {
        throw error;
      }
      failure = failureOf(error);
      thrown = namedOf(error);
    }
    logFailure({ handler: name, code: failure.code, error: thrown?.error, key: thrown?.key });
    return fail(failure.code, failure.message);
  };
}

async function appOf(deps: ReadDeps, caller: Caller): Promise<AppDeps> {
  return { repo: await deps.repoFor(caller.projectId), now: deps.now };
}

const NoPayloadSchema = z.strictObject({});
// @forge/resolver gives a handler {} in the place of a payload that is false or
// missing, so only a payload that says so confirms a reset.
const ConfirmedSchema = z.strictObject({ confirm: z.literal(true) });
// The CI gate takes an assessment id of the same form.
export const AssessmentIdSchema = z.string().regex(/^a_[0-9a-f]{32}$/);
const FindingIdSchema = z.string().regex(/^f_[0-9a-f]{32}$/);
const ArtifactHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

// For an envelope that is too large. The two handlers that take a document keep the
// text that the plan has for theirs.
const SMALL_ENVELOPE = { maxBytes: 2_000, tooLarge: INPUT_FAILED };

// createdAt decides which assessment is the newest, not the order of the log.
// Both are in the canonical form, where a later instant is a greater text.
function newestFirst(left: { createdAt: string }, right: { createdAt: string }): number {
  if (left.createdAt === right.createdAt) {
    return 0;
  }
  return left.createdAt < right.createdAt ? 1 : -1;
}

async function specsOf(repo: Repository, assessment: Assessment): Promise<AssessmentView["specs"]> {
  return Promise.all(
    assessment.specPairs.map(async (pair) => {
      const [source, target] = await Promise.all([repo.getSpec(pair.sourceHash), repo.getSpec(pair.targetHash)]);
      if (source === undefined || target === undefined) {
        throw new NotFoundError(`A specification of assessment ${assessment.id} is not stored.`);
      }
      return { profileCanonical: pair.profileCanonical, sourceVersion: source.version, targetVersion: target.version, label: pair.label };
    }),
  );
}

// The list reads the records of the assessments and the specs that name their
// versions, and evaluates no finding. The repository reads a spec that two assessments
// share once.
async function listOf(app: AppDeps): Promise<AssessmentListItem[]> {
  const assessments = await app.repo.listAssessments();
  const items = await Promise.all(
    assessments.map(async (assessment) => ({
      id: assessment.id,
      name: assessment.name,
      origin: assessment.origin,
      createdAt: assessment.createdAt,
      specs: await specsOf(app.repo, assessment),
    })),
  );
  return items.sort(newestFirst);
}

// One search gives the work items that Jira shows this caller. When Jira cannot be asked, the page
// is given without them, and says so (plan refinement 31): what the page shows of the assessment
// does not depend on Jira.
async function remediationIssuesOf(jira: JiraClient, projectId: string): Promise<JiraLookup> {
  try {
    return await jira.listRemediationIssues(projectId);
  } catch (error: unknown) {
    if (error instanceof JiraError) {
      return "UNAVAILABLE";
    }
    throw error;
  }
}

// Done in Jira is no verdict. A work item for an earlier revision of the
// artifact is not counted: neither is one that has duplicates, which has no status.
function isDoneAndNotVerified(state: FindingState, row: FindingRow): boolean {
  const { workItem } = row;
  return verdictGroup(state.live.verdict) === "NEEDS_ACTION" && typeof workItem === "object" && workItem.forCurrentRevision && workItem.status.category === "done";
}

// The page of an assessment, and the ids of the findings that its number "Done in Jira, not
// verified" counts. The action of the Rovo agent says of each finding whether it is
// counted, and reads that here, so the agent and the page have one predicate and one evaluation of
// it.
// The panel of an issue reads the state of one finding beside its row, so that what it says
// of the finding is of the one evaluation too.
export type CountedPage = { page: AssessmentPage; doneNotVerified: ReadonlySet<string>; rows: readonly { state: FindingState; row: FindingRow }[] };

// The view and the search do not depend on each other.
export async function countedPageOf(app: AppDeps, jira: JiraClient, projectId: string, assessmentId: string): Promise<CountedPage | undefined> {
  const [view, issues] = await Promise.all([getAssessmentView(app, assessmentId), remediationIssuesOf(jira, projectId)]);
  if (view === undefined) {
    return undefined;
  }
  const now = app.now();
  const rows = view.findings.map((state) => ({ state, row: toFindingRow(state, issues, now, PENDING_TIMEOUT_MS) }));
  const doneNotVerified = new Set(rows.filter(({ state, row }) => isDoneAndNotVerified(state, row)).map(({ row }) => row.id));
  return {
    page: {
      assessment: view.assessment,
      summary: view.summary,
      specs: view.specs,
      changeGroups: view.changeGroups,
      findings: rows.map(({ row }) => row),
      // Without an answer of Jira no row names an issue, so the set is empty and says nothing.
      jiraDoneNotVerified: issues === "UNAVAILABLE" ? "UNAVAILABLE" : doneNotVerified.size,
    },
    doneNotVerified,
    rows,
  };
}

// Jira is asked, as the caller, about the stored issue of a created work item. What it shows
// is given in the form of the search, with the binding that the create of that issue wrote, so that
// a row is made in one way. A status that Jira does not give, for any reason, is UNAVAILABLE, and
// the key stays on the server.
async function issueOfWorkItem(jira: JiraClient, state: FindingState): Promise<JiraLookup> {
  const { remediation } = state.finding;
  if (remediation?.state !== "CREATED") {
    return undefined;
  }
  let status: IssueStatus | "UNAVAILABLE";
  try {
    status = await jira.getIssueStatus(remediation.issueId);
  } catch (error: unknown) {
    if (error instanceof JiraError) {
      return "UNAVAILABLE";
    }
    throw error;
  }
  if (status === "UNAVAILABLE") {
    return "UNAVAILABLE";
  }
  const binding = { findingId: state.finding.id, correlationKey: remediation.correlationKey, artifactHash: remediation.forArtifactHash };
  return new Map([[remediationLabel(remediation.correlationKey), [{ id: remediation.issueId, key: remediation.issueKey, status, binding }]]]);
}

// The view is formed from what is stored, and it reads only.
async function findingViewOf(app: AppDeps, jira: JiraClient, caller: Caller, findingId: string): Promise<FindingView | undefined> {
  const found = await getFindingState(app, findingId);
  if (found === undefined) {
    return undefined;
  }
  const { state, assessment, mapping, source, target } = found;
  const pair = assessment.specPairs.find((candidate) => candidate.profileCanonical === mapping.profileCanonical);
  const [artifact, evidence, checkRuns, issue] = await Promise.all([
    app.repo.getArtifact(state.live.artifactHash),
    app.repo.listEvidence(assessment.id, mapping.artifactName),
    app.repo.listCheckRuns(findingId),
    issueOfWorkItem(jira, state),
  ]);
  if (pair === undefined || artifact === undefined) {
    return undefined;
  }
  const { remediation } = state.finding;
  const recovery = recoveryOf(remediation, PENDING_TIMEOUT_MS);
  const lastCheck = checkRuns.at(-1);
  return {
    row: toFindingRow(state, issue, app.now(), PENDING_TIMEOUT_MS),
    live: state.live,
    history: state.finding.history.slice(-20).reverse(),
    // The evidence of this claim, as evaluateFinding selects it.
    evidence: evidence.filter((record) => record.profileCanonical === mapping.profileCanonical && record.elementId === mapping.elementId),
    artifact,
    spec: { label: pair.label, sourceVersion: source.version, targetVersion: target.version, targetHash: target.hash },
    canEdit: caller.permissions.has("ADMINISTER_PROJECTS"),
    canCreateWorkItem: caller.permissions.has("BROWSE_PROJECTS") && caller.permissions.has("CREATE_ISSUES"),
    ...(recovery === undefined ? {} : { recovery }),

    ...(lastCheck === undefined ? {} : { lastCheck: { at: lastCheck.at, actor: lastCheck.actor } }),
    ...(remediation?.state === "CREATED" ? { closedByCheckAfterWorkItem: closedByCheckAfterWorkItem(state, checkRuns) } : {}),
  };
}

export const HANDLERS: Record<HandlerName, Handler> = {
  // The client never chooses the origin.
  loadSample: handlerOf("loadSample", { needs: ["ADMINISTER_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) =>
    ok(await importBundle(await appOf(deps, caller), buildSampleBundle(), caller.actor, "BUNDLED")),
  ),

  importBundle: handlerOf(
    "importBundle",
    { needs: ["ADMINISTER_PROJECTS"], maxBytes: 400_000, tooLarge: "Too large to import. The limit is 400 KB.", payload: z.strictObject({ bundleJson: z.string() }) },
    async ({ deps, caller, payload }) => {
      const bundle = parsedJsonOf(payload.bundleJson);
      return ok(await importBundle(await appOf(deps, caller), bundle, caller.actor, "CUSTOM"));
    },
  ),

  listAssessments: handlerOf("listAssessments", { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) =>
    ok(await listOf(await appOf(deps, caller))),
  ),

  getAssessment: handlerOf(
    "getAssessment",
    { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: z.strictObject({ assessmentId: AssessmentIdSchema }) },
    async ({ deps, caller, payload }) => {
      const counted = await countedPageOf(await appOf(deps, caller), deps.jira, caller.projectId, payload.assessmentId);
      return counted === undefined ? fail("NOT_FOUND", NOT_FOUND) : ok(counted.page);
    },
  ),

  getFinding: handlerOf(
    "getFinding",
    { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: z.strictObject({ findingId: FindingIdSchema }) },
    async ({ deps, caller, payload }) => {
      const view = await findingViewOf(await appOf(deps, caller), deps.jira, caller, payload.findingId);
      return view === undefined ? fail("NOT_FOUND", NOT_FOUND) : ok(view);
    },
  ),

  // A check writes evidence and a verdict, so it needs the permission of an import.
  // runCheck gives the state that it read back after its writes.
  runCheck: handlerOf(
    "runCheck",
    {
      needs: ["ADMINISTER_PROJECTS"],
      maxBytes: RUN_CHECK_ENVELOPE_BYTES,
      tooLarge: "Too large. The limit is 100 KB.",
      // A revision names the artifact that it replaces, the one of the view that
      // opened the modal.
      payload: z.union([
        z.strictObject({ findingId: FindingIdSchema }),
        z.strictObject({ findingId: FindingIdSchema, revisionJson: z.string(), expectedArtifactHash: ArtifactHashSchema }),
      ]),
    },
    async ({ deps, caller, payload }) => {
      const app = await appOf(deps, caller);
      const state =
        "revisionJson" in payload
          ? await runCheck(app, payload.findingId, caller.actor, parsedJsonOf(payload.revisionJson), payload.expectedArtifactHash)
          : await runCheck(app, payload.findingId, caller.actor);
      return ok({ verdict: state.live.verdict, reasonCode: state.live.reasonCode });
    },
  ),

  // The stored reference never leaves the server. Whichever way the work item came to be
  // known, the answer is what Jira shows this caller of it. It is formed from the
  // state that is stored after the call.
  createRemediation: handlerOf(
    "createRemediation",
    {
      needs: ["BROWSE_PROJECTS", "CREATE_ISSUES"],
      ...SMALL_ENVELOPE,
      // "Check again" sends recoverOnly, and "Create anyway" confirmCreateAnyway.
      payload: z.strictObject({ findingId: FindingIdSchema, confirmCreateAnyway: z.boolean().optional(), recoverOnly: z.boolean().optional() }),
    },
    async ({ deps, caller, payload }) => {
      const app = await appOf(deps, caller);
      // The error that asks for access left in the place of this failure.
      const noteUnsavedOutcome = (failure: unknown): void => {
        logFailure({ handler: "createRemediation", ...namedOf(failure) });
      };
      await createRemediation({ ...app, jira: deps.jira, newKey: deps.newKey, noteUnsavedOutcome }, caller.projectId, payload.findingId, caller.actor, {
        confirmCreateAnyway: payload.confirmCreateAnyway,
        recoverOnly: payload.recoverOnly,
      });
      const stored = await getFindingState(app, payload.findingId);
      if (stored === undefined) {
        return fail("NOT_FOUND", NOT_FOUND);
      }
      return ok({ workItem: toFindingRow(stored.state, await issueOfWorkItem(deps.jira, stored.state), app.now(), PENDING_TIMEOUT_MS).workItem });
    },
  ),

  resetDemo: handlerOf("resetDemo", { needs: ["ADMINISTER_PROJECTS"], ...SMALL_ENVELOPE, payload: ConfirmedSchema }, async ({ deps, caller }) => {
    await deps.resetProject(caller.projectId);
    return ok({ reset: true });
  }),

  // The URL of the web trigger is treated as a secret, because whoever has it can call
  // the gate, so it is given only to those who may manage the token. Everyone who can browse the
  // project sees whether there is one.
  getCiGate: handlerOf("getCiGate", { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) => {
    const token = await tokenStateOf(deps.ci.kv, caller.projectId);
    if (!caller.permissions.has("ADMINISTER_PROJECTS")) {
      return ok<CiGateView>({ canManage: false, token });
    }
    return ok<CiGateView>({ canManage: true, url: await deps.ci.gateUrl(), token });
  }),

  // The one answer that holds the token. Only its hash is stored.
  createCiToken: handlerOf("createCiToken", { needs: ["ADMINISTER_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) => {
    const token = deps.ci.newToken();
    const createdAt = deps.now();
    await createToken(deps.ci.kv, caller.projectId, token, createdAt);
    return ok<CreatedCiToken>({ token, createdAt });
  }),

  // Confirmed as a reset is. Revoking without a token succeeds.
  revokeCiToken: handlerOf("revokeCiToken", { needs: ["ADMINISTER_PROJECTS"], ...SMALL_ENVELOPE, payload: ConfirmedSchema }, async ({ deps, caller }) => {
    await revokeToken(deps.ci.kv, caller.projectId);
    return ok({ revoked: true });
  }),
};

// The work item of a finding is the issue whose id the finding stores. A work item whose
// outcome is open names no issue.
function isWorkItemOf(issueId: string, finding: Finding): boolean {
  return finding.remediation?.state === "CREATED" && finding.remediation.issueId === issueId;
}

// Nothing is stored by the id of an issue, and the panel writes nothing, so the findings of
// the active dataset are read: at most 10 assessments of 16 findings (LIMITS), and The read policy has reads
// that do not depend on each other run together. Of more than one finding that names the issue,
// the one of the newest assessment is taken.
async function findingOfIssue(repo: Repository, issueId: string): Promise<Finding | undefined> {
  const assessments = [...(await repo.listAssessments())].sort(newestFirst);
  const linked = await Promise.all(assessments.map(async (assessment) => (await repo.listFindings(assessment.id)).find((finding) => isWorkItemOf(issueId, finding))));
  return linked.find((finding) => finding !== undefined);
}

// The panel has no rule of its own. doneInJiraNotVerified is what the page of the assessment
// counts and the agent says, resolvedAt uses the time that
// the screen of the finding gives, and nextStep is the text of that screen. A work item that the
// page shows as unavailable, because Jira did not answer the search or the search did not show
// its issue, is UNAVAILABLE here: the panel does not say of it that it is not Done.
async function issueFindingOf(app: AppDeps, jira: JiraClient, projectId: string, linked: Finding): Promise<IssueFinding | undefined> {
  const [counted, checkRuns] = await Promise.all([countedPageOf(app, jira, projectId, linked.assessmentId), app.repo.listCheckRuns(linked.id)]);
  const found = counted?.rows.find(({ row }) => row.id === linked.id);
  if (counted === undefined || found === undefined) {
    return undefined;
  }
  const { state, row } = found;
  const lastCheck = checkRuns.at(-1);
  return {
    assessmentName: counted.page.assessment.name,
    artifactName: row.artifactName,
    elementId: row.elementId,
    verdict: row.verdict,
    // A work item that is CREATED has no recovery, and what the caller may do decides the buttons
    // of the screen of the finding, never its text.
    nextStep: nextStepText({ verdict: row.verdict, workItem: row.workItem, hasRecovery: false, offersCreate: false, offersCheck: false }),
    doneInJiraNotVerified: row.workItem === "UNAVAILABLE" ? "UNAVAILABLE" : counted.doneNotVerified.has(row.id),
    ...(lastCheck !== undefined && closedByCheckAfterWorkItem(state, checkRuns) ? { resolvedAt: lastCheck.at } : {}),
  };
}

// The one function of the resolver of the panel of a Jira issue, which is no handler of the
// project page. It reads only: nothing is written to the storage or to Jira. The project and the
// issue come from the Forge context, and the payload is the empty object.
export const issueFinding: (deps: ReadDeps, req: RequestLike) => Promise<Result<unknown>> = handlerOf(
  "issueFinding",
  { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema },
  async ({ deps, caller, context }) => {
    const issueId = context.extension?.issue?.id;
    if (typeof issueId !== "string" || issueId === "") {
      return fail("FORBIDDEN", CONTEXT_CANNOT_BE_USED);
    }
    const app = await appOf(deps, caller);
    const linked = await findingOfIssue(app.repo, issueId);
    if (linked === undefined) {
      return ok<IssueFinding>("NOT_LINKED");
    }
    const finding = await issueFindingOf(app, deps.jira, caller.projectId, linked);
    return finding === undefined ? fail("NOT_FOUND", NOT_FOUND) : ok(finding);
  },
);
