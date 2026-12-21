import { z } from "zod";

import { JiraError, isNeedsAuthenticationError, type IssueStatus, type JiraClient, type Permission } from "../adapters/jira";
import type { KvLike } from "../adapters/kv-types";
import { StoredValueError } from "../adapters/kvs-repo";
import { InputError, NotFoundError, getAssessmentView, importBundle, type AppDeps } from "../app/assessment";
import { RUN_CHECK_ENVELOPE_BYTES } from "../app/payload-bytes";
import { MultipleMatchesError, PENDING_TIMEOUT_MS, UncertainOutcomeError, createRemediation } from "../app/remediation";
import { remediationLabel } from "../app/remediation-label";
import { buildResourceBundle } from "../app/resource-bundle";
import { parseMedicationRequests } from "../app/resource-intake";
import { ConcurrencyError, ImmutableRecordError, LimitError, RepositoryError, type Repository } from "../app/repository";
import { closedByCheckAfterWorkItem, getFindingState, runCheck } from "../app/revalidate";
import type { Assessment, AssessmentView, Finding, FindingState } from "../app/types";
import { CheckInputError } from "../engine/check";
import { verdictGroup } from "../engine/group";
import { SpecValidationError, assertJsonComplexity } from "../engine/snapshot";
import { nextStepText } from "../frontend/labels";
import { viewOfTheLastRead } from "../ci/reads-of-one-moment";
import { TokenAlreadyActiveError, TokenIncompleteError, TokenUnreadableError, createToken, revokeToken, tokenStateOf } from "../ci/tokens";
import { buildSampleBundle } from "../sample/sample-bundle";
import { CONTEXT_CANNOT_BE_USED, resolveCaller, type Caller } from "./auth";
import { fail, ok, type ErrorCode, type Result } from "./result";
import {
  recoveryOf,
  toFindingRow,
  type AssessmentListItem,
  type AssessmentPage,
  type AssessmentScreenPage,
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
    // The issue panel's context names the issue. No other module has one.
    extension?: { project?: { id?: string; key?: string }; issue?: { id?: string } };
  };
};

export type HandlerDeps = {
  repoFor: (projectId: string) => Promise<Repository>;
  // A reset writes the new generation without opening the repository, so it works when the stored
  // generation cannot be read.
  resetProject: (projectId: string) => Promise<void>;
  jira: JiraClient;
  now: () => string;
  newKey: () => string;
  // The CI gate token's keys, outside a project's data; the URL of its web trigger; and a new
  // token.
  ci: { kv: KvLike; gateUrl: () => Promise<string>; newToken: () => string };
};

// What a read-only handler gets. The issue panel's resolver gets only this, so it has no reset and
// draws no key.
export type ReadDeps = Pick<HandlerDeps, "repoFor" | "jira" | "now">;

export type HandlerName =
  | "loadSample"
  | "importBundle"
  | "importResources"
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

// The texts that a user sees. The message of a repository error, or of any unmapped error, is for
// the log only.
const SAVED_AT_THE_SAME_TIME = "Another change was saved at the same time. Refresh and try again.";
const RECORD_DOES_NOT_MATCH = "A saved record does not match what was expected. Refresh and try again.";
const STORED_DATA_UNREADABLE = "Stored data could not be read. A project admin can reset the demo data in Settings.";
// The Rovo agent's action answers with this text too.
export const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";
// Zod and JSON.parse messages can quote the input, so a payload that fails its schema and text that
// is not JSON get this text. InputError, LimitError, SpecValidationError and CheckInputError
// messages hold nothing of the input, so they are passed on.
const INPUT_FAILED = "The input failed validation.";
const NOT_FOUND = "This item could not be found.";

// JSON.parse's SyntaxError message quotes the text, so it is not kept.
export class JsonTextError extends Error {
  constructor() {
    super("The text is not JSON.");
    this.name = "JsonTextError";
  }
}

// A bundle and a revision arrive as text. The complexity check also refuses a number that
// JSON.parse read as Infinity, before anything is hashed. The CI gate reads a POST body with it.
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
  // The two outcomes of an open create have fixed texts. They name the work item's label and never
  // an issue, so they are shown as they are.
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

// JSON.stringify returns undefined for an undefined payload, although its type does not say so. It
// throws a RangeError for a payload nested deeper than the call stack, and a TypeError for one that
// JSON cannot hold. Such a payload is the caller's fault.
function envelopeOf(payload: unknown): { ok: true; text: string | undefined } | { ok: false } {
  try {
    const text: string | undefined = JSON.stringify(payload);
    return { ok: true, text };
  } catch (error: unknown) {
    if (error instanceof RangeError || error instanceof TypeError) {
      return { ok: false };
    }
    throw error;
  }
}

type Rules<P> = { needs: readonly Permission[]; maxBytes: number; tooLarge: string; payload: z.ZodType<P> };
type Call<P, D> = { deps: D; caller: Caller; payload: P; context: RequestLike["context"] };

async function answerTo<P, D extends ReadDeps>(deps: D, req: RequestLike, rules: Rules<P>, run: (call: Call<P, D>) => Promise<Result<unknown>>): Promise<Result<unknown>> {
  // The size is checked before anything is parsed.
  const envelope = envelopeOf(req.payload);
  if (!envelope.ok) {
    return fail("INPUT_INVALID", INPUT_FAILED);
  }
  if (envelope.text !== undefined && Buffer.byteLength(envelope.text, "utf8") > rules.maxBytes) {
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

// The log records an error's name and, for a repository error, its key. Nothing from the payload or
// a stored value.
export function namedOf(error: unknown): { error: string; key: string | undefined } {
  return { error: error instanceof Error ? error.name : typeof error, key: error instanceof RepositoryError ? error.key : undefined };
}

// The one place that writes to the log. code is the code of the Result that the caller gets. A line
// without one is a failure that the caller was not answered with. The Rovo action's function logs
// here too, under its own name.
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
      // Forge asks the user to allow access when this error leaves the resolver. It is not an app
      // failure, so it gets no Result and no log line.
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
// The @forge/resolver library passes {} to a handler in place of a false or missing payload, so
// only a payload that says so confirms a reset.
const ConfirmedSchema = z.strictObject({ confirm: z.literal(true) });
// The CI gate takes an assessment id of the same form.
export const AssessmentIdSchema = z.string().regex(/^a_[0-9a-f]{32}$/);
const FindingIdSchema = z.string().regex(/^f_[0-9a-f]{32}$/);
const ArtifactHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

// The text for an envelope that is too large. The two handlers that take a document keep their own
// text.
const SMALL_ENVELOPE = { maxBytes: 2_000, tooLarge: INPUT_FAILED };

// The field createdAt decides which assessment is newest, not the log order. Both are in the
// canonical form, where a later instant is a greater text.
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

// The list reads the assessment records and the specs that name their versions, and evaluates no
// finding. The repository reads a spec shared by two assessments only once.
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

// One search returns the work items that Jira shows this caller. If Jira cannot be asked, the page
// comes without them and says so. What the page shows of the assessment does not depend on Jira.
export async function remediationIssuesOf(jira: JiraClient, projectId: string): Promise<JiraLookup> {
  try {
    return await jira.listRemediationIssues(projectId);
  } catch (error: unknown) {
    if (error instanceof JiraError) {
      return "UNAVAILABLE";
    }
    throw error;
  }
}

// Done in Jira is not a verdict. A work item for an earlier revision of the artifact is not
// counted. Neither is one with duplicates, which has no status.
function isDoneAndNotVerified(state: FindingState, row: FindingRow): boolean {
  const { workItem } = row;
  return verdictGroup(state.live.verdict) === "NEEDS_ACTION" && typeof workItem === "object" && workItem.forCurrentRevision && workItem.status.category === "done";
}

// An assessment page, and the ids of the findings that its "Done in Jira, not verified" number
// counts. The Rovo agent's action says for each finding whether it is counted, and reads that here.
// So the agent and the page share one predicate and one evaluation of it. The issue panel reads one
// finding's state beside its row, so what it says about the finding comes from the same evaluation.
export type CountedPage = { page: AssessmentPage; doneNotVerified: ReadonlySet<string>; rows: readonly { state: FindingState; row: FindingRow }[] };

// The view and the search do not depend on each other.
export async function countedPageOf(app: AppDeps, jira: JiraClient, projectId: string, assessmentId: string): Promise<CountedPage | undefined> {
  const [view, issues] = await Promise.all([getAssessmentView(app, assessmentId), remediationIssuesOf(jira, projectId)]);
  return view === undefined ? undefined : countedPageFrom(view, issues, app.now());
}

// The release-gate tool reads its view at one moment, as the CI gate does (src/rovo/gate-tool.ts),
// and builds its page from that view.
export function countedPageFrom(view: AssessmentView, issues: JiraLookup, now: string): CountedPage {
  const rows = view.findings.map((state) => ({ state, row: toFindingRow(state, issues, now, PENDING_TIMEOUT_MS) }));
  const doneNotVerified = new Set(rows.filter(({ state, row }) => isDoneAndNotVerified(state, row)).map(({ row }) => row.id));
  return {
    page: {
      assessment: view.assessment,
      summary: view.summary,
      specs: view.specs,
      changeGroups: view.changeGroups,
      findings: rows.map(({ row }) => row),
      // Without an answer from Jira no row names an issue, so the set is empty and says nothing.
      jiraDoneNotVerified: issues === "UNAVAILABLE" ? "UNAVAILABLE" : doneNotVerified.size,
    },
    doneNotVerified,
    rows,
  };
}

// Jira is asked, as the caller, about a created work item's stored issue. Its answer takes the
// search's form, with the binding that the issue's create wrote, so every row is built one way. A
// status that Jira does not give, for any reason, is UNAVAILABLE, and the key stays on the server.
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

// The view is built from what is stored, and only reads.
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

  // The origin is BUNDLED because the definitions are the published HL7 ones that the app carries.
  // CUSTOM would label them as the user's own. The import holds server checks only, and a BUNDLED
  // import marks only imported runs as simulated, so nothing here is.
  importResources: handlerOf(
    "importResources",
    {
      needs: ["ADMINISTER_PROJECTS"],
      maxBytes: 400_000,
      tooLarge: "Too large to import. The limit is 400 KB.",
      payload: z.strictObject({ resourcesText: z.string(), against: z.enum(["SOURCE", "TARGET"]) }),
    },
    async ({ deps, caller, payload }) => {
      const intake = parseMedicationRequests(payload.resourcesText);
      if (!intake.ok) {
        throw new InputError(intake.message);
      }
      // Each resource is measured alone first, so its limits leave out the two definitions that the
      // bundle adds.
      for (const resource of intake.resources) {
        assertJsonComplexity(resource);
      }
      const bundle = buildResourceBundle(intake.resources, payload.against);
      return ok(await importBundle(await appOf(deps, caller), bundle, caller.actor, "BUNDLED"));
    },
  ),

  listAssessments: handlerOf("listAssessments", { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) =>
    ok(await listOf(await appOf(deps, caller))),
  ),

  getAssessment: handlerOf(
    "getAssessment",
    { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: z.strictObject({ assessmentId: AssessmentIdSchema }) },
    // The page reads the view as the CI gate reads it, so its gate is the CI gate's answer. When the
    // reads never held at one moment, the CI gate refuses the assessment, and the page shows its last
    // read without a gate.
    async ({ deps, caller, payload }) => {
      const [read, issues] = await Promise.all([
        viewOfTheLastRead({ kv: deps.ci.kv, now: deps.now }, caller.projectId, payload.assessmentId),
        remediationIssuesOf(deps.jira, caller.projectId),
      ]);
      if (read === undefined) {
        return fail("NOT_FOUND", NOT_FOUND);
      }
      const page: AssessmentScreenPage = { ...countedPageFrom(read.view, issues, deps.now()).page, gateConsistent: read.heldAtOneMoment };
      return ok(page);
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

  // A check writes evidence and a verdict, so it needs the same permission as an import. The
  // runCheck handler returns the state that it read back after its writes.
  runCheck: handlerOf(
    "runCheck",
    {
      needs: ["ADMINISTER_PROJECTS"],
      maxBytes: RUN_CHECK_ENVELOPE_BYTES,
      tooLarge: "Too large. The limit is 100 KB.",
      // A revision names the artifact it replaces: the one in the view that opened the modal.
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

  // The stored reference never leaves the server. However the work item became known, the answer is
  // what Jira shows this caller about it. It is built from the state stored after the call.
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

  // The web trigger URL is treated as a secret, because whoever has it can call the gate. Only
  // those who may manage the token get it. Everyone who can browse the project sees whether there
  // is one.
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

// A finding's work item is the issue whose id the finding stores. A work item with an open outcome
// names no issue.
function isWorkItemOf(issueId: string, finding: Finding): boolean {
  return finding.remediation?.state === "CREATED" && finding.remediation.issueId === issueId;
}

// Nothing is stored by issue id, and the panel writes nothing, so it reads the active dataset's
// findings. That is at most 10 assessments of 16 findings (LIMITS), and independent reads run
// together. If more than one finding names the issue, the newest assessment's finding is taken.
async function findingOfIssue(repo: Repository, issueId: string): Promise<Finding | undefined> {
  const assessments = [...(await repo.listAssessments())].sort(newestFirst);
  const linked = await Promise.all(assessments.map(async (assessment) => (await repo.listFindings(assessment.id)).find((finding) => isWorkItemOf(issueId, finding))));
  return linked.find((finding) => finding !== undefined);
}

// The panel has no rule of its own:
// - doneInJiraNotVerified is what the assessment page counts and the agent says (countedPageOf).
// - resolvedAt is the time of the check that resolved the finding, as the finding screen gives it.
// - nextStep is that screen's text.
// A work item that the page shows as unavailable is UNAVAILABLE here too. That happens when Jira
// did not answer the search, or the search did not show its issue. The panel does not claim that
// such a work item is not Done.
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
    // A CREATED work item has no recovery. What the caller may do decides the finding screen's
    // buttons, never its text.
    nextStep: nextStepText({ verdict: row.verdict, workItem: row.workItem, hasRecovery: false, offersCreate: false, offersCheck: false }),
    doneInJiraNotVerified: row.workItem === "UNAVAILABLE" ? "UNAVAILABLE" : counted.doneNotVerified.has(row.id),
    ...(lastCheck !== undefined && closedByCheckAfterWorkItem(state, checkRuns) ? { resolvedAt: lastCheck.at } : {}),
  };
}

// The only function of the Jira issue panel's resolver; it is not a project page handler. It only
// reads: nothing is written to storage or to Jira. The project and the issue come from the Forge
// context, and the payload is the empty object.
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
