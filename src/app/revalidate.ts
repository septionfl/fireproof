import { hashJson } from "../engine/canonical";
import { runTargetedCheck } from "../engine/check";
import { constraintHash, resolveConstraint } from "../engine/constraint";
import { verdictGroup } from "../engine/group";
import { relate } from "../engine/relate";
import { isPlainObject } from "../engine/shapes";
import { SpecValidationError, assertJsonComplexity } from "../engine/snapshot";
import type { ElementConstraint, SpecSnapshot } from "../engine/types";
import { EVALUATOR_VERSION } from "../engine/versions";
import { InputError, MAX_REVISION_BYTES, NotFoundError, ownCopyOf, type Actor, type AppDeps } from "./assessment";
import { CURRENT_VERSIONS, evaluateFinding, isStale, wasMadeUnderTheCurrentRules, withVerdictRecorded } from "./evaluate";
import { evidenceIdFor } from "./ids";
import { ConcurrencyError, KEYS, LIMITS, assertBelowLimit, assertHistoryFits, assertStorable, type Repository } from "./repository";
import { KNOWN_EVALUATOR } from "./trust";
import {
  ArtifactRevisionSchema,
  AssessmentSchema,
  CheckRunSchema,
  EvidenceRecordSchema,
  FindingSchema,
  type ArtifactRevision,
  type Assessment,
  type AssessmentMapping,
  type CheckRun,
  type EvidenceRecord,
  type Finding,
  type FindingState,
  type HistoryEntry,
} from "./types";

type Claim = { finding: Finding; assessment: Assessment; mapping: AssessmentMapping };

async function claimOf(repo: Repository, findingId: string): Promise<Claim | undefined> {
  const finding = await repo.getFinding(findingId);
  if (finding === undefined) {
    return undefined;
  }
  const assessment = await repo.getAssessment(finding.assessmentId);
  const mapping = assessment?.mappings.find((candidate) => candidate.findingId === findingId);
  return assessment === undefined || mapping === undefined ? undefined : { finding, assessment, mapping };
}

type SpecPair = { source: SpecSnapshot; target: SpecSnapshot };

async function specPairOf(repo: Repository, assessment: Assessment, profileCanonical: string): Promise<SpecPair | undefined> {
  const pair = assessment.specPairs.find((candidate) => candidate.profileCanonical === profileCanonical);
  if (pair === undefined) {
    return undefined;
  }
  const [source, target] = await Promise.all([repo.getSpec(pair.sourceHash), repo.getSpec(pair.targetHash)]);
  return source === undefined || target === undefined ? undefined : { source, target };
}

// It reads only, and the verdict is the one that evaluateFinding computes now, as in the view of
// the assessment. What does not depend on each other is read at the same time.
export async function getFindingState(
  deps: AppDeps,
  findingId: string,
): Promise<{ state: FindingState; assessment: Assessment; mapping: AssessmentMapping; source: SpecSnapshot; target: SpecSnapshot } | undefined> {
  const { repo } = deps;
  const claim = await claimOf(repo, findingId);
  if (claim === undefined) {
    return undefined;
  }
  const { finding, assessment, mapping } = claim;
  const [pair, evidence] = await Promise.all([
    specPairOf(repo, assessment, mapping.profileCanonical),
    repo.listEvidence(assessment.id, mapping.artifactName),
  ]);
  if (pair === undefined) {
    return undefined;
  }
  const live = evaluateFinding({ mapping, source: pair.source, target: pair.target, evidence, versions: assessment.versions });
  return { state: { finding, live, stale: isStale(finding.recorded, live) }, assessment, mapping, source: pair.source, target: pair.target };
}

function passesTheComplexityCheck(input: unknown): boolean {
  try {
    assertJsonComplexity(input);
    return true;
  } catch (error) {
    if (error instanceof SpecValidationError) {
      return false;
    }
    throw error;
  }
}

// The check works on a copy of its own from its first step, so nothing that the
// caller does to its object while the check waits for the repository reaches what is hashed,
// checked or stored. A value that the complexity check refuses is not copied: it is no resource,
// and the error says so once the claim has been read and tells of which type it has to be.
function ownCopyOfRevision(input: unknown): unknown {
  return passesTheComplexityCheck(input) ? ownCopyOf(input) : undefined;
}

// The text is the plan's, and the type in it is the one that the element id of the claim begins
// with, so it holds nothing of the revision. The CI gate validates what it is sent with it before
// its first write.
export function revisionOfType(copy: unknown, resourceType: string): ArtifactRevision {
  if (!isPlainObject(copy) || copy.resourceType !== resourceType || new TextEncoder().encode(JSON.stringify(copy)).length > MAX_REVISION_BYTES) {
    throw new InputError(`Revision must be a ${resourceType} resource.`);
  }
  return { hash: hashJson(copy), resource: copy };
}

type Checked = { evidence: EvidenceRecord; run: CheckRun };
type CheckStamp = { actor: Actor; at: string };

// The observation is evidence of a server check by this evaluator, bound to the target spec and to
// the constraint it was made against. An observation of INVALID_SHAPE is stored too.
// The run says which evidence the execution gave, and how the observation relates to the target
// rule.
function checkOf(claim: Claim, target: SpecSnapshot, constraint: ElementConstraint, revision: ArtifactRevision, stamp: CheckStamp): Checked {
  const { assessment, mapping } = claim;
  const proven = runTargetedCheck(revision.resource, constraint);
  const content = {
    assessmentId: assessment.id,
    artifactName: mapping.artifactName,
    profileCanonical: mapping.profileCanonical,
    elementId: mapping.elementId,
    artifactHash: revision.hash,
    specHash: target.hash,
    constraintHash: constraintHash(constraint),
    proven,
    evaluator: { ...KNOWN_EVALUATOR },
    provenance: { origin: "SERVER_CHECK" as const },
  };
  const evidence = { ...content, id: evidenceIdFor(content), createdAt: stamp.at, createdBy: stamp.actor.accountId };
  return {
    evidence,
    run: {
      at: stamp.at,
      actor: stamp.actor.accountId,
      evidenceId: evidence.id,
      artifactHash: revision.hash,
      specHash: target.hash,
      constraintHash: content.constraintHash,
      evaluatorVersion: KNOWN_EVALUATOR.version,
      result: relate(proven, constraint),
    },
  };
}

type ChangedFinding = { before: Finding; recorded: Finding };

// The findings of the artifact whose verdict the check changes: the verdict is computed from the
// new revision and the evidence that will be stored, and where it is not the recorded one, the
// finding gets it recorded, at the revision that the repository will give it. A mapping whose
// finding is not stored is left out, as it is in the view.
function changedFindingsOf(
  assessment: Assessment,
  findings: (Finding | undefined)[],
  pairs: Map<string, SpecPair>,
  evidence: EvidenceRecord[],
  entry: Pick<HistoryEntry, "at" | "actor" | "versions" | "trigger">,
): ChangedFinding[] {
  return assessment.mappings.flatMap((mapping): ChangedFinding[] => {
    const before = findings.find((candidate) => candidate?.id === mapping.findingId);
    if (before === undefined) {
      return [];
    }
    const pair = pairs.get(mapping.profileCanonical);
    if (pair === undefined) {
      throw new NotFoundError(`A specification of assessment ${assessment.id} is not stored.`);
    }
    const live = evaluateFinding({ mapping, source: pair.source, target: pair.target, evidence, versions: assessment.versions });
    return isStale(before.recorded, live) ? [{ before, recorded: { ...withVerdictRecorded(before, live, entry), revision: before.revision + 1 } }] : [];
  });
}

// The order of the writes keeps what is shown consistent: the verdict that is shown is computed
// from the committed assessment and the stored evidence, so the artifact, the run and the evidence
// are written before the assessment points at the new revision, and the history comes last. When
// the write of a finding fails, the view is still right and marks the finding as stale.
// Everything is read and computed before the first write, and every limit that this
// shows is checked there. That is why the findings are computed here and not by runAssessment after
// the writes; what is written is the same.
// What is returned is read again after the last write. Another request may have written
// between the reads of this one and its end, and the answer says what is stored, not what this
// request had planned.
// What was written and read is of the generation that this request began in, so the
// check asks at its end whether the project was reset meanwhile.
// The caller names the revision of the artifact that it read. When another writer
// has replaced it, nothing is written: a revision would replace, and a check would judge, an
// artifact that the caller did not read.
function assertHoldsTheArtifactRead(assessment: Assessment | undefined, assessmentId: string, findingId: string, expectedArtifactHash: string): void {
  if (assessment?.mappings.find((candidate) => candidate.findingId === findingId)?.artifactHash !== expectedArtifactHash) {
    const key = KEYS.assessment(assessmentId);
    throw new ConcurrencyError(key, `${key} holds another revision of the artifact than the one that the caller read`);
  }
}

export async function runCheck(deps: AppDeps, findingId: string, actor: Actor, newRevision?: unknown, expectedArtifactHash?: string): Promise<FindingState> {
  const { repo } = deps;
  const copy = newRevision === undefined ? undefined : ownCopyOfRevision(newRevision);
  const stamp = { actor, at: deps.now() };

  const claim = await claimOf(repo, findingId);
  if (claim === undefined) {
    throw new NotFoundError(`Finding ${findingId} is not stored.`);
  }
  const { finding, assessment, mapping } = claim;
  if (expectedArtifactHash !== undefined) {
    assertHoldsTheArtifactRead(assessment, assessment.id, findingId, expectedArtifactHash);
  }
  // A check would be recorded under rules that this assessment was not made with.
  if (!wasMadeUnderTheCurrentRules(assessment.versions)) {
    throw new InputError("Re-import this assessment to use the current rules.");
  }
  const { artifactName } = mapping;
  const ofArtifact = assessment.mappings.filter((candidate) => candidate.artifactName === artifactName);
  const profiles = [...new Set(ofArtifact.map((candidate) => candidate.profileCanonical))];
  const [storedArtifact, storedEvidence, checkRuns, findings, pairs] = await Promise.all([
    newRevision === undefined ? repo.getArtifact(mapping.artifactHash) : Promise.resolve(undefined),
    repo.listEvidence(assessment.id, artifactName),
    repo.listCheckRuns(findingId),
    Promise.all(ofArtifact.map((candidate) => (candidate.findingId === findingId ? Promise.resolve(finding) : repo.getFinding(candidate.findingId)))),
    Promise.all(profiles.map(async (profile): Promise<[string, SpecPair | undefined]> => [profile, await specPairOf(repo, assessment, profile)])),
  ]);
  const pairOf = new Map(pairs.flatMap(([profile, pair]): [string, SpecPair][] => (pair === undefined ? [] : [[profile, pair]])));
  const target = pairOf.get(mapping.profileCanonical)?.target;
  const revision = newRevision === undefined ? storedArtifact : revisionOfType(copy, mapping.elementId.split(".")[0]);
  if (target === undefined || revision === undefined) {
    throw new NotFoundError(`A specification or the artifact revision of finding ${findingId} is not stored.`);
  }

  // A check runs when the target rule is one that the engine evaluates. For a rule that it does not
  // evaluate, a new revision still becomes the revision of the artifact; without one there is
  // nothing to do.
  const constraint = resolveConstraint(target, mapping.elementId);
  if (constraint.kind !== "ELEMENT" && newRevision === undefined) {
    throw new InputError("This rule is not supported, so ContextGuard cannot check it.");
  }
  const checked = constraint.kind === "ELEMENT" ? checkOf(claim, target, constraint, revision, stamp) : undefined;
  // Evidence whose id is stored is used as it is.
  const newEvidence = checked === undefined || storedEvidence.some((record) => record.id === checked.evidence.id) ? undefined : checked.evidence;
  // A new revision is the revision of every claim about the artifact. The assessment is planned at
  // the revision that the repository will give it.
  const hashChanged = revision.hash !== mapping.artifactHash;
  const movedAssessment = {
    ...assessment,
    mappings: assessment.mappings.map((candidate) => (candidate.artifactName === artifactName ? { ...candidate, artifactHash: revision.hash } : candidate)),
    revision: assessment.revision + 1,
  };
  // The check made the history entry, also for a claim of the artifact that was not the one
  // checked. Only the findings of this artifact were read, so only they can be among the changed.
  const changed = changedFindingsOf(movedAssessment, findings, pairOf, newEvidence === undefined ? storedEvidence : [...storedEvidence, newEvidence], {
    at: stamp.at,
    actor: actor.accountId,
    versions: deps.versions ?? CURRENT_VERSIONS,
    trigger: "CHECK",
  });

  if (newRevision !== undefined) {
    assertStorable(KEYS.artifact(revision.hash), revision, ArtifactRevisionSchema);
  }
  if (newEvidence !== undefined) {
    // the repository knows the slots that the log of this artifact has left.
    await repo.assertRoomForEvidence(assessment.id, artifactName, [newEvidence.id]);
    assertStorable(KEYS.evidence(newEvidence.id), newEvidence, EvidenceRecordSchema);
  }
  if (checked !== undefined) {
    assertBelowLimit(KEYS.checkRunLog(findingId), checkRuns.length, LIMITS.maxCheckRunsPerFinding);
    assertStorable(KEYS.checkRunLog(findingId), checked.run, CheckRunSchema);
  }
  if (hashChanged) {
    assertBelowLimit(KEYS.assessment(assessment.id), assessment.revision, LIMITS.maxRevisionsPerRecord);
    assertStorable(KEYS.assessment(assessment.id), movedAssessment, AssessmentSchema);
  }
  for (const { before, recorded } of changed) {
    assertHistoryFits(recorded);
    assertBelowLimit(KEYS.finding(before.id), before.revision, LIMITS.maxRevisionsPerRecord);
    assertStorable(KEYS.finding(before.id), recorded, FindingSchema);
  }

  // And again right before the first write, for a writer that came during the reads
  // above.
  if (expectedArtifactHash !== undefined) {
    assertHoldsTheArtifactRead(await repo.getAssessment(assessment.id), assessment.id, findingId, expectedArtifactHash);
  }
  if (newRevision !== undefined) {
    await repo.putArtifact(revision);
  }
  // Every execution is recorded, also one whose evidence was stored already. The
  // run is written before its evidence. A check that stops between the two leaves a run without
  // evidence, which changes no verdict; the other order would leave evidence that can make a
  // finding VERIFIED or CONFLICT with no run to show for it.
  if (checked !== undefined) {
    await repo.appendCheckRun(findingId, checked.run);
  }
  if (newEvidence !== undefined) {
    await repo.putEvidence(newEvidence);
  }
  if (hashChanged) {
    await repo.putAssessment(movedAssessment, assessment.revision);
  }
  await Promise.all(changed.map(({ before, recorded }) => repo.putFinding(recorded, before.revision)));

  const stored = await getFindingState(deps, findingId);
  if (stored === undefined) {
    throw new NotFoundError(`Finding ${findingId} is not stored.`);
  }
  await repo.assertGenerationIsActive();
  return stored.state;
}

// A finding is resolved by a check, and not by the status of
// its work item in Jira, when a run that is later than the work item passed for the artifact
// revision, the target spec and the target constraint that the finding has now, with this version
// of the evaluator, and the finding is in the group "Evidence still valid". Both times are
// stored in the canonical form, where a later instant is a greater text and the same instant is
// the same text.
export function closedByCheckAfterWorkItem(state: FindingState, checkRuns: CheckRun[]): boolean {
  const { remediation } = state.finding;
  const { live } = state;
  if (remediation?.state !== "CREATED" || verdictGroup(live.verdict) !== "STILL_VALID") {
    return false;
  }
  return checkRuns.some(
    (run) =>
      run.at > remediation.createdAt &&
      run.result === "ENTAILS" &&
      run.artifactHash === live.artifactHash &&
      run.specHash === live.targetSpecHash &&
      run.constraintHash === live.constraintHash &&
      run.evaluatorVersion === EVALUATOR_VERSION,
  );
}
