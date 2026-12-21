import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { StoredValueError, openKvsRepository } from "../adapters/kvs-repo";
import { InputError, NotFoundError, getAssessmentView } from "../app/assessment";
import { ConcurrencyError, KEYS, LimitError, RepositoryError } from "../app/repository";
import type { AssessmentView } from "../app/types";
import { CheckInputError } from "../engine/check";
import { SpecValidationError } from "../engine/snapshot";
import type { Verdict } from "../engine/types";
import { AssessmentIdSchema, JsonTextError } from "../resolvers/handlers";
import { FindingNotStoredError, GateDoesNotWrite, verdictsAfterArtifact, verdictsOfEveryMapping } from "./artifact";
import { readsOfOneMoment } from "./reads-of-one-moment";
import { TokenNotAcceptedError, projectOfToken, tokenOfHeaders, type NotAcceptedReason, type UnreadableRecord } from "./tokens";

// The static outputs of the read-only gate and the artifact gate, which manifest.yml names under
// the web trigger. A failing gate's letters are its blocking verdicts in the order CONFLICT,
// REVALIDATE, UNKNOWN. Three outputs come only from an artifact's POST: rules-changed, too-large
// and limit-reached.
export const CI_GATE_OUTPUTS = [
  "gate-pass",
  "gate-fail-c",
  "gate-fail-r",
  "gate-fail-u",
  "gate-fail-cr",
  "gate-fail-cu",
  "gate-fail-ru",
  "gate-fail-cru",
  "input-invalid",
  "rules-changed",
  "unauthorized",
  "not-found",
  "method-not-allowed",
  "saved-at-the-same-time",
  "too-large",
  "limit-reached",
  "stored-data-unreadable",
  "could-not-complete",
] as const;

type CiGateOutput = (typeof CI_GATE_OUTPUTS)[number];

// What the platform sends back for a static web trigger is the output that the key names.
export type StaticAnswer = { outputKey: CiGateOutput };

export type GateLogLine = {
  handler: "ciGate";
  output: CiGateOutput;
  error?: string;
  reason?: NotAcceptedReason;
  record?: UnreadableRecord["record"];
  key?: string;
};

export type GateDeps = { kv: KvLike; now: () => string; log: (line: GateLogLine) => void };

// The verdicts of the groups NEEDS_ACTION and NEEDS_CONTEXT (src/engine/group.ts), in the order
// CONFLICT, REVALIDATE, UNKNOWN. A static output is fixed text, so every set of them has its own
// output.
const BLOCKING: { verdict: Verdict; letter: string }[] = [
  { verdict: "CONFLICT", letter: "c" },
  { verdict: "REVALIDATE", letter: "r" },
  { verdict: "UNKNOWN", letter: "u" },
];

const FAILING = new Map<string, CiGateOutput>([
  ["c", "gate-fail-c"],
  ["r", "gate-fail-r"],
  ["u", "gate-fail-u"],
  ["cr", "gate-fail-cr"],
  ["cu", "gate-fail-cu"],
  ["ru", "gate-fail-ru"],
  ["cru", "gate-fail-cru"],
]);

export function gateOutputOf(verdicts: readonly Verdict[]): CiGateOutput {
  const letters = BLOCKING.filter(({ verdict }) => verdicts.includes(verdict))
    .map(({ letter }) => letter)
    .join("");
  return FAILING.get(letters) ?? "gate-pass";
}

// A web trigger's request (@forge/api 8.6.1, WebTriggerRequest). Forge puts more fields on it than
// the type names. So the schema reads the fields that the gate uses and ignores the rest, as the
// connector does for its request. The query goes to the strict schemas below as Forge sends it. A
// zod record drops a "__proto__" key, so a parameter of that name would pass them.
const WebTriggerRequestSchema = z.object({
  method: z.string(),
  body: z.string().optional(),
  headers: z.record(z.string(), z.array(z.string())).optional(),
  queryParameters: z.unknown(),
});

// The project never comes from the query, so a query with anything but one assessment fails
// validation.
const QuerySchema = z.strictObject({ assessmentId: z.tuple([AssessmentIdSchema]) });
// A POST names its assessment in its body, and nothing in the query.
const NoQuerySchema = z.strictObject({});

class UnexpectedRequestError extends Error {
  constructor() {
    super("The request is not of the form of a web trigger request.");
    this.name = "UnexpectedRequestError";
  }
}

// A GET whose reads another writer changed reads again, twice at most, and then answers as a POST
// does.
const MORE_READS_OF_A_CHANGED_ASSESSMENT = 2;

// The gate's storage enforces "no write", not the choice of methods it calls. The connector has the
// same storage (src/connector/read.ts), which is not exported, and its code is frozen.
function withoutWrites(kv: KvLike): KvLike {
  return {
    get: (key) => kv.get(key),
    set: (key) => Promise.reject(new GateDoesNotWrite(key)),
    delete: (key) => Promise.reject(new GateDoesNotWrite(key)),
  };
}

async function gateOf(deps: GateDeps, request: unknown, startedAt: string): Promise<CiGateOutput> {
  const parsed = WebTriggerRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw new UnexpectedRequestError();
  }
  const { method } = parsed.data;
  if (method !== "GET" && method !== "POST") {
    return "method-not-allowed";
  }
  const projectId = await projectOfToken(deps.kv, tokenOfHeaders(parsed.data.headers ?? {}));
  if (method === "POST") {
    if (!NoQuerySchema.safeParse(parsed.data.queryParameters ?? {}).success) {
      return "input-invalid";
    }
    const after = await verdictsAfterArtifact(deps, projectId, parsed.data.body ?? "", startedAt);
    return "refused" in after ? after.refused : gateOutputOf(after.verdicts);
  }
  const query = QuerySchema.safeParse(parsed.data.queryParameters ?? {});
  if (!query.success) {
    return "input-invalid";
  }
  const [assessmentId] = query.data.assessmentId;
  const view = await viewOfOneMoment(deps, projectId, assessmentId);
  return view === undefined ? "not-found" : gateOutputOf(verdictsOfEveryMapping(view));
}

// An assessment's view whose verdicts hold at one moment, or undefined when the assessment is not
// stored. A GET reads it so, and so does the MCP server's release-gate tool (src/rovo/gate-tool.ts),
// so the two never give different answers for one assessment. It writes nothing.
export async function viewOfOneMoment(deps: { kv: KvLike; now: () => string }, projectId: string, assessmentId: string): Promise<AssessmentView | undefined> {
  const reads = readsOfOneMoment(withoutWrites(deps.kv));
  const repo = await openKvsRepository(reads.kv, projectId, () => {
    throw new GateDoesNotWrite(`v1:p:${projectId}:generation`);
  });
  for (let read = 0; ; read += 1) {
    reads.begin();
    // The verdict that the page shows now, not the recorded one.
    const view = await getAssessmentView({ repo, now: deps.now }, assessmentId);
    if (view === undefined) {
      return undefined;
    }
    if (await reads.heldAtOneMoment(view.assessment)) {
      // What was read belongs to the generation the call began in, and a reset during the reads
      // dropped it. That is a ConcurrencyError, which a GET answers with saved-at-the-same-time, as
      // a POST does.
      await repo.assertGenerationIsActive();
      return view;
    }
    if (read === MORE_READS_OF_A_CHANGED_ASSESSMENT) {
      const key = KEYS.assessment(assessmentId);
      throw new ConcurrencyError(key, `${key} changed during each of ${String(read + 1)} reads`);
    }
  }
}

function outputOfError(error: unknown): CiGateOutput {
  if (error instanceof TokenNotAcceptedError) {
    return "unauthorized";
  }
  if (error instanceof NotFoundError) {
    return "not-found";
  }
  // What a POST sends. Each of these messages holds nothing of the body, and a static output has
  // none of it anyway.
  if (error instanceof JsonTextError || error instanceof InputError || error instanceof SpecValidationError || error instanceof CheckInputError) {
    return "input-invalid";
  }
  if (error instanceof LimitError) {
    return "limit-reached";
  }
  if (error instanceof ConcurrencyError) {
    return "saved-at-the-same-time";
  }
  // Stored data that the gate needs is not there, and trying again finds the same.
  if (error instanceof StoredValueError || error instanceof FindingNotStoredError) {
    return "stored-data-unreadable";
  }
  return "could-not-complete";
}

// Errors are mapped to an output here and nowhere else, and every failure is logged once. The line
// holds its output, its error's name, and a key. The key is a repository error's key, under v1:p:,
// or that of an unreadable token's project record. Nothing of the token.
export async function answerGate(deps: GateDeps, request: unknown): Promise<StaticAnswer> {
  // The time from which no new check starts after 40 seconds.
  const startedAt = deps.now();
  let output: CiGateOutput;
  try {
    output = await gateOf(deps, request, startedAt);
  } catch (error: unknown) {
    output = outputOfError(error);
    deps.log({
      handler: "ciGate",
      output,
      error: error instanceof Error ? error.name : typeof error,
      ...(error instanceof TokenNotAcceptedError ? { reason: error.reason, ...error.unreadable } : {}),
      ...(error instanceof RepositoryError ? { key: error.key } : {}),
    });
    return { outputKey: output };
  }
  if (!output.startsWith("gate-")) {
    deps.log({ handler: "ciGate", output });
  }
  return { outputKey: output };
}
