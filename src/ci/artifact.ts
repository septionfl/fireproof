import { z } from "zod";

import type { KvLike } from "../adapters/kv-types";
import { openKvsRepository } from "../adapters/kvs-repo";
import { MAX_REVISION_BYTES, NotFoundError, getAssessmentView, type Actor, type AppDeps } from "../app/assessment";
import { CI_ACTOR_ID } from "../app/ci-actor";
import { wasMadeUnderTheCurrentRules } from "../app/evaluate";
import { RUN_CHECK_ENVELOPE_BYTES, utf8Bytes } from "../app/payload-bytes";
import { ConcurrencyError, KEYS, RepositoryError } from "../app/repository";
import { revisionOfType, runCheck } from "../app/revalidate";
import type { AssessmentView } from "../app/types";
import type { Verdict } from "../engine/types";
import { AssessmentIdSchema, parsedJsonOf } from "../resolvers/handlers";
import { readsOfOneMoment } from "./reads-of-one-moment";

// No check starts once this much time has gone by since the handler began.
const CHECKS_START_WITHIN_MS = 40_000;

// The pipeline never imports. It sends the content of an artifact of an assessment that was
// imported in the app, and nothing that could stand for a result.
const ArtifactRequestSchema = z.strictObject({
  assessmentId: AssessmentIdSchema,
  artifacts: z.tuple([z.strictObject({ name: z.string(), resource: z.unknown() })]),
});

const CI_ACTOR: Actor = { accountId: CI_ACTOR_ID };

class TimeForChecksIsOverError extends Error {
  constructor() {
    super(`No check starts ${String(CHECKS_START_WITHIN_MS)} ms after the call began.`);
    this.name = "TimeForChecksIsOverError";
  }
}

// Only a reset draws a generation, and the gate never resets. A GET writes nothing at all
// (withoutWrites in gate.ts).
export class GateDoesNotWrite extends RepositoryError {
  constructor(key: string) {
    super(key, `The CI gate does not write ${key}.`);
    this.name = "GateDoesNotWrite";
  }
}

// An import writes the findings of an assessment before the assessment, so a mapping without its
// finding is stored data that no write of the app leaves. The view leaves such a mapping out
// (getAssessmentView), and a gate without its verdict could pass a claim that blocks.
export class FindingNotStoredError extends Error {
  constructor(findingId: string) {
    super(`The assessment names the finding ${findingId}, which is not stored.`);
    this.name = "FindingNotStoredError";
  }
}

export function verdictsOfEveryMapping(view: AssessmentView): Verdict[] {
  const stored = new Set(view.findings.map(({ finding }) => finding.id));
  const missing = view.assessment.mappings.find((mapping) => !stored.has(mapping.findingId));
  if (missing !== undefined) {
    throw new FindingNotStoredError(missing.findingId);
  }
  return view.findings.map(({ live }) => live.verdict);
}

type ArtifactRefusal = "input-invalid" | "rules-changed" | "not-found" | "too-large";
type AfterTheArtifact = { refused: ArtifactRefusal } | { verdicts: Verdict[] };

async function viewOf(app: AppDeps, assessmentId: string): Promise<AssessmentView> {
  const view = await getAssessmentView(app, assessmentId);
  if (view === undefined) {
    throw new NotFoundError(`Assessment ${assessmentId} is not stored.`);
  }
  return view;
}

// The whole request is validated before the first write; the checks are those of runCheck, on the
// server, as the page runs them. A new revision is checked with the first finding of its artifact
// and becomes the revision of every claim about it; then every finding of the artifact that needs
// revalidation is checked, so an artifact that did not change adds no run to a finding that was
// checked already. The checks run one after the other, since each one moves the record of the
// assessment. The answer judges the artifact that this call sent, and what was read is of the
// generation that the call began in.
export async function verdictsAfterArtifact(deps: { kv: KvLike; now: () => string }, projectId: string, body: string, startedAt: string): Promise<AfterTheArtifact> {
  // One artifact a POST, so the request has the limits of "Update artifact and revalidate": the
  // envelope of runCheck and the revision (MAX_REVISION_BYTES).
  if (utf8Bytes(body) > RUN_CHECK_ENVELOPE_BYTES) {
    return { refused: "too-large" };
  }
  const request = ArtifactRequestSchema.safeParse(parsedJsonOf(body));
  if (!request.success) {
    return { refused: "input-invalid" };
  }
  const {
    assessmentId,
    artifacts: [artifact],
  } = request.data;
  if (utf8Bytes(JSON.stringify(artifact.resource)) > MAX_REVISION_BYTES) {
    return { refused: "too-large" };
  }
  const reads = readsOfOneMoment(deps.kv);
  const repo = await openKvsRepository(reads.kv, projectId, () => {
    throw new GateDoesNotWrite(`v1:p:${projectId}:generation`);
  });
  const app: AppDeps = { repo, now: deps.now };
  const assessment = await repo.getAssessment(assessmentId);
  if (assessment === undefined) {
    return { refused: "not-found" };
  }
  // A check would be recorded under rules that this assessment was not made with.
  if (!wasMadeUnderTheCurrentRules(assessment.versions)) {
    return { refused: "rules-changed" };
  }
  const first = assessment.mappings.find((mapping) => mapping.artifactName === artifact.name);
  if (first === undefined) {
    return { refused: "input-invalid" };
  }
  // The type is the one that the element id of the claim begins with, as runCheck takes it.
  const revision = revisionOfType(artifact.resource, first.elementId.split(".")[0]);

  const startedMs = Date.parse(startedAt);
  // Each check names the revision of the artifact that it may judge: the one that the call read
  // first, for the check of a new revision, and the one that the call sent, for the others. A check
  // is refused, before it runs and before its first write, when another writer has replaced that
  // revision; the call then answers saved-at-the-same-time.
  const check = async (findingId: string, expectedArtifactHash: string, newRevision?: unknown): Promise<void> => {
    if (Date.parse(deps.now()) - startedMs >= CHECKS_START_WITHIN_MS) {
      throw new TimeForChecksIsOverError();
    }
    try {
      await runCheck(app, findingId, CI_ACTOR, newRevision, expectedArtifactHash);
    } catch (error: unknown) {
      // The function runCheck reads the finding before anything else and writes nothing then. A
      // finding that the assessment names and that is not stored is the state of a mapping without
      // its finding, as the gate answers it after the checks; any other record that is not stored
      // stays not-found.
      if (error instanceof NotFoundError && (await repo.getFinding(findingId)) === undefined) {
        throw new FindingNotStoredError(findingId);
      }
      throw error;
    }
  };
  if (revision.hash !== first.artifactHash) {
    await check(first.findingId, first.artifactHash, revision.resource);
  }
  const viewOfOneMoment = (): Promise<AssessmentView> => {
    reads.begin();
    return viewOf(app, assessmentId);
  };
  const before = await viewOfOneMoment();
  const ofArtifact = new Set(before.assessment.mappings.filter((mapping) => mapping.artifactName === artifact.name).map((mapping) => mapping.findingId));
  const toCheck = before.findings.filter(({ finding, live }) => ofArtifact.has(finding.id) && live.verdict === "REVALIDATE");
  for (const { finding } of toCheck) {
    await check(finding.id, revision.hash);
  }
  const after = toCheck.length === 0 ? before : await viewOfOneMoment();

  const key = KEYS.assessment(assessmentId);
  if (after.assessment.mappings.some((mapping) => mapping.artifactName === artifact.name && mapping.artifactHash !== revision.hash)) {
    throw new ConcurrencyError(key, `${key} holds another revision of the artifact than the one that this call sent`);
  }
  // The view held at one moment after the last check, so the revision above is the one that the
  // assessment had then.
  if (!(await reads.heldAtOneMoment(after.assessment))) {
    throw new ConcurrencyError(key, `${key} or the evidence of its artifacts changed while the gate read them`);
  }
  await repo.assertGenerationIsActive();
  return { verdicts: verdictsOfEveryMapping(after) };
}
