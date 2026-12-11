import { z } from "zod";

import type { JiraClient, Permission } from "../adapters/jira";
import type { KvLike } from "../adapters/kv-types";
import { StoredValueError } from "../adapters/kvs-repo";
import { InputError, NotFoundError, getAssessmentView, importBundle, type AppDeps } from "../app/assessment";
import { ConcurrencyError, ImmutableRecordError, LimitError, RepositoryError, type Repository } from "../app/repository";
import { closedByCheckAfterWorkItem, getFindingState, runCheck } from "../app/revalidate";
import type { Assessment, AssessmentView } from "../app/types";
import { CheckInputError } from "../engine/check";
import { SpecValidationError, assertJsonComplexity } from "../engine/snapshot";
import { buildSampleBundle } from "../sample/sample-bundle";
import { resolveCaller, type Caller } from "./auth";
import { fail, ok, type ErrorCode, type Result } from "./result";
import { recoveryOf, toFindingRow, type AssessmentListItem, type AssessmentPage, type FindingView } from "./views";

export type RequestLike = {
  payload: unknown;
  context: {
    accountId?: string;
    extension?: { project?: { id?: string; key?: string } };
  };
};

export async function pingHandler(
  deps: { kv: KvLike; now: () => string },
  req: RequestLike,
): Promise<Result<{ projectId: string; accountId: string; roundTrip: string }>> {
  // Only the Forge context names the project; a payload value could point at another project's keys.
  const projectId = req.context.extension?.project?.id;
  const accountId = req.context.accountId;
  if (!projectId || !accountId) {
    // The plan has one message for an unusable context and none for a
    // missing account, so both cases share it.
    return fail("FORBIDDEN", "Open ContextGuard from a Jira project.");
  }
  const key = `v1:p:${projectId}:ping`;
  await deps.kv.set(key, deps.now());
  const roundTrip = z.string().parse(await deps.kv.get(key));
  return ok({ projectId, accountId, roundTrip });
}

export type HandlerDeps = {
  repoFor: (projectId: string) => Promise<Repository>;
  // A reset writes the new generation without opening the repository, so it works
  // when the stored generation cannot be read.
  resetProject: (projectId: string) => Promise<void>;
  jira: JiraClient;
  now: () => string;
  newKey: () => string;
};

export type HandlerName = "loadSample" | "importBundle" | "listAssessments" | "getAssessment" | "getFinding" | "runCheck" | "createRemediation" | "resetDemo";

type Handler = (deps: HandlerDeps, req: RequestLike) => Promise<Result<unknown>>;

// The texts that a user is shown. The message of an error of the
// repository, and of any error without a mapping, is for the log only.
const SAVED_AT_THE_SAME_TIME = "Another change was saved at the same time. Refresh and try again.";
const RECORD_DOES_NOT_MATCH = "A saved record does not match what was expected. Refresh and try again.";
const STORED_DATA_UNREADABLE = "Stored data could not be read. A project admin can reset the demo data in Settings.";
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";
// A zod message and the message of JSON.parse can quote the input (AUD-15), so a
// payload that fails its schema and text that is no JSON get this text. The message of an
// InputError, a LimitError, a SpecValidationError and a CheckInputError holds nothing of the
// input and is passed on.
const INPUT_FAILED = "The input failed validation.";
const NOT_FOUND = "This item could not be found.";

// The message of the SyntaxError of JSON.parse quotes the text, so it is not kept.
class JsonTextError extends Error {
  constructor() {
    super("The text is not JSON.");
    this.name = "JsonTextError";
  }
}

// A bundle and a revision arrive as text. The complexity check also refuses a
// number that JSON.parse read as Infinity, before anything is hashed.
function parsedJsonOf(text: string): unknown {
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
  if (error instanceof ImmutableRecordError) {
    return { code: "CONFLICT", message: RECORD_DOES_NOT_MATCH };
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
type Call<P> = { deps: HandlerDeps; caller: Caller; payload: P };

async function answerTo<P>(deps: HandlerDeps, req: RequestLike, rules: Rules<P>, run: (call: Call<P>) => Promise<Result<unknown>>): Promise<Result<unknown>> {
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
  return run({ deps, caller: caller.data, payload: payload.data });
}

// Errors are mapped to a Result here and nowhere else.
// Every failure is logged once, with the name of the error and the key of a repository error, and
// never with anything of the payload or of a stored value.
function handlerOf<P>(name: HandlerName, rules: Rules<P>, run: (call: Call<P>) => Promise<Result<unknown>>): Handler {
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
      failure = failureOf(error);
      thrown = { error: error instanceof Error ? error.name : typeof error, key: error instanceof RepositoryError ? error.key : undefined };
    }
    console.error(JSON.stringify({ handler: name, code: failure.code, error: thrown?.error, key: thrown?.key }));
    return fail(failure.code, failure.message);
  };
}

async function appOf(deps: HandlerDeps, caller: Caller): Promise<AppDeps> {
  return { repo: await deps.repoFor(caller.projectId), now: deps.now };
}

const NoPayloadSchema = z.strictObject({});
const AssessmentIdSchema = z.string().regex(/^a_[0-9a-f]{32}$/);
const FindingIdSchema = z.string().regex(/^f_[0-9a-f]{32}$/);

// For an envelope that is too large. The two handlers that take a document keep the
// text that the plan has for theirs.
const SMALL_ENVELOPE = { maxBytes: 2_000, tooLarge: INPUT_FAILED };

// createdAt decides which assessment is the newest, not the order of the log.
// Both are in the canonical form, where a later instant is a greater text.
function newestFirst(left: AssessmentListItem, right: AssessmentListItem): number {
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

// At this stage no handler asks Jira about work items, so a created work item is UNAVAILABLE and
// its key stays on the server (plan refinement 31).
const JIRA_NOT_ASKED = undefined;

async function pageOf(app: AppDeps, assessmentId: string): Promise<AssessmentPage | undefined> {
  const view = await getAssessmentView(app, assessmentId);
  if (view === undefined) {
    return undefined;
  }
  return {
    assessment: view.assessment,
    summary: view.summary,
    specs: view.specs,
    changeGroups: view.changeGroups,
    findings: view.findings.map((state) => toFindingRow(state, JIRA_NOT_ASKED)),
    jiraDoneNotVerified: "UNAVAILABLE",
  };
}

// The view is formed from what is stored, and it reads only.
async function findingViewOf(app: AppDeps, caller: Caller, findingId: string): Promise<FindingView | undefined> {
  const found = await getFindingState(app, findingId);
  if (found === undefined) {
    return undefined;
  }
  const { state, assessment, mapping, source, target } = found;
  const pair = assessment.specPairs.find((candidate) => candidate.profileCanonical === mapping.profileCanonical);
  const [artifact, evidence, checkRuns] = await Promise.all([
    app.repo.getArtifact(state.live.artifactHash),
    app.repo.listEvidence(assessment.id, mapping.artifactName),
    app.repo.listCheckRuns(findingId),
  ]);
  if (pair === undefined || artifact === undefined) {
    return undefined;
  }
  const { remediation } = state.finding;
  const recovery = recoveryOf(remediation);
  const lastCheck = checkRuns.at(-1);
  return {
    row: toFindingRow(state, JIRA_NOT_ASKED),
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
  // Origin: the client never chooses the origin.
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
      const page = await pageOf(await appOf(deps, caller), payload.assessmentId);
      return page === undefined ? fail("NOT_FOUND", NOT_FOUND) : ok(page);
    },
  ),

  getFinding: handlerOf(
    "getFinding",
    { needs: ["BROWSE_PROJECTS"], ...SMALL_ENVELOPE, payload: z.strictObject({ findingId: FindingIdSchema }) },
    async ({ deps, caller, payload }) => {
      const view = await findingViewOf(await appOf(deps, caller), caller, payload.findingId);
      return view === undefined ? fail("NOT_FOUND", NOT_FOUND) : ok(view);
    },
  ),

  // IMP-10: a check writes evidence and a verdict, so it needs the permission of an import.
  // runCheck gives the state that it read back after its writes.
  runCheck: handlerOf(
    "runCheck",
    {
      needs: ["ADMINISTER_PROJECTS"],
      maxBytes: 110_000,
      tooLarge: "Too large. The limit is 100 KB.",
      payload: z.strictObject({ findingId: FindingIdSchema, revisionJson: z.string().optional() }),
    },
    async ({ deps, caller, payload }) => {
      const revision = payload.revisionJson === undefined ? undefined : parsedJsonOf(payload.revisionJson);
      const state = await runCheck(await appOf(deps, caller), payload.findingId, caller.actor, revision);
      return ok({ verdict: state.live.verdict, reasonCode: state.live.reasonCode });
    },
  ),

  // The next change writes this one. Its permissions and its payload hold already.
  createRemediation: handlerOf(
    "createRemediation",
    {
      needs: ["BROWSE_PROJECTS", "CREATE_ISSUES"],
      ...SMALL_ENVELOPE,
      payload: z.strictObject({ findingId: FindingIdSchema, confirmCreateAnyway: z.boolean().optional() }),
    },
    () => Promise.resolve(fail("INPUT_INVALID", "Not implemented")),
  ),

  resetDemo: handlerOf("resetDemo", { needs: ["ADMINISTER_PROJECTS"], ...SMALL_ENVELOPE, payload: NoPayloadSchema }, async ({ deps, caller }) => {
    await deps.resetProject(caller.projectId);
    return ok({ reset: true });
  }),
};
