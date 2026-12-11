import { z } from "zod";

import { hashJson } from "../engine/canonical";
import { canonicalJson } from "../engine/canonical-json";
import { CheckInputError, runTargetedCheck } from "../engine/check";
import { classifyChange } from "../engine/classify";
import { constraintHash, resolveConstraint } from "../engine/constraint";
import { diffSnapshots } from "../engine/diff";
import { summarize } from "../engine/group";
import { isPlainObject } from "../engine/shapes";
import { SpecValidationError, assertJsonComplexity, normalizeSnapshot } from "../engine/snapshot";
import type { ElementConstraint, Proven, SpecSnapshot } from "../engine/types";
import { CURRENT_VERSIONS, evaluateFinding, isStale, recordedOf, withVerdictRecorded } from "./evaluate";
import { assessmentIdFor, evidenceIdFor, findingIdFor } from "./ids";
import { canonicalInstantOf, isCalendarDate } from "./instant";
import { KEYS, LIMITS, assertStorable, type Repository } from "./repository";
import { KNOWN_EVALUATOR } from "./trust";
import {
  ArtifactRevisionSchema,
  AssessmentSchema,
  EvidenceRecordSchema,
  FindingSchema,
  SpecSnapshotSchema,
  type ArtifactRevision,
  type Assessment,
  type AssessmentMapping,
  type AssessmentView,
  type EvidenceProvenance,
  type EvidenceRecord,
  type Finding,
  type FindingState,
  type LiveVerdict,
  type SpecLabel,
  type SpecProvenance,
  type Versions,
} from "./types";

// Versions is for a test that imports as an earlier version of the rules did. The resolver
// leaves it out, and the versions of this code are used.
export type AppDeps = { repo: Repository; now: () => string; versions?: Versions };
export type Actor = { accountId: string };

// The message of an InputError reaches the user as INPUT_INVALID, so it holds
// nothing of the input but the path of a field, a canonical that passed its pattern, or a text of
// the plan.
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export type EvidenceSeed =
  | { kind: "CHECK"; artifactName: string; revision: number; against: "SOURCE" | "TARGET"; profileCanonical: string; elementId: string }
  | {
      kind: "IMPORT";
      artifactName: string;
      revision: number;
      profileCanonical: string;
      elementId: string;
      result: "PASS";
      evaluator: { name: string; version: string };
      executionRef: string;
      executedAt: string;
      approved: boolean;
    };

type SpecSide = { structureDefinition: unknown; sourceUrl: string; accessedAt?: string };

export type AssessmentBundle = {
  name: string;
  // synthetic is a hint that is honoured only when the origin is BUNDLED (AUD-12).
  specPairs: { synthetic: boolean; source: SpecSide; target: SpecSide }[];
  artifacts: { name: string; revisions: unknown[] }[];
  evidence: EvidenceSeed[];
  mappings: { artifactName: string; profileCanonical: string; elementId: string; applicability: "APPLICABLE" | "UNRESOLVED" }[];
};

const ArtifactNameSchema = z.string().regex(/^[a-z0-9-]{1,40}$/);
// A canonical that is in the bundle passed the pattern of normalizeSnapshot. The length is
// limited so that one that is not in the bundle cannot be of any size.
const ProfileCanonicalSchema = z.string().min(1).max(300);
// The pattern of an element id in normalizeSnapshot: the id of a mapping is
// shown in the UI also when no definition has it.
const ElementIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9.[\]:_-]{0,199}$/);
const RevisionIndexSchema = z.int().nonnegative();

const SpecSideSchema = z.strictObject({
  structureDefinition: z.unknown(),
  sourceUrl: z.string().min(1).max(300),
  // A calendar date, YYYY-MM-DD, and no instant.
  accessedAt: z.string().refine(isCalendarDate).optional(),
});

// An artifact keeps 25 evidence records, and its test bundle (R13) has 20 artifacts with 25
// each, so the bundle takes that many seeds, where the plan has 200.
const MAX_SEEDS = LIMITS.maxArtifactsPerBundle * LIMITS.maxEvidencePerArtifact;

// The time of a run is a valid ISO instant, with Z or with a zone, that
// is no finer than a millisecond. The parsed bundle has it in the canonical form, so the ids that
// are made of the bundle and what is stored do not depend on how the instant was written.
const ExecutedAtSchema = z
  .string()
  .refine((text) => canonicalInstantOf(text) !== undefined)
  .transform((text) => canonicalInstantOf(text) ?? text);

// Zod 4, strict objects throughout.
export const AssessmentBundleSchema: z.ZodType<AssessmentBundle> = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9 ._()-]{1,80}$/),
  specPairs: z
    .array(z.strictObject({ synthetic: z.boolean(), source: SpecSideSchema, target: SpecSideSchema }))
    .min(1)
    .max(3),
  artifacts: z
    .array(z.strictObject({ name: ArtifactNameSchema, revisions: z.array(z.unknown()).min(1).max(5) }))
    .min(1)
    .max(LIMITS.maxArtifactsPerBundle),
  evidence: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("CHECK"),
          artifactName: ArtifactNameSchema,
          revision: RevisionIndexSchema,
          against: z.enum(["SOURCE", "TARGET"]),
          profileCanonical: ProfileCanonicalSchema,
          elementId: ElementIdSchema,
        }),
        z.strictObject({
          kind: z.literal("IMPORT"),
          artifactName: ArtifactNameSchema,
          revision: RevisionIndexSchema,
          profileCanonical: ProfileCanonicalSchema,
          elementId: ElementIdSchema,
          result: z.literal("PASS"),
          evaluator: z.strictObject({ name: z.string().min(1).max(100), version: z.string().min(1).max(40) }),
          executionRef: z.string().regex(/^[A-Za-z0-9._:/#-]{1,200}$/),
          executedAt: ExecutedAtSchema,
          approved: z.boolean(),
        }),
      ]),
    )
    .max(MAX_SEEDS),
  mappings: z
    .array(
      z.strictObject({
        artifactName: ArtifactNameSchema,
        profileCanonical: ProfileCanonicalSchema,
        elementId: ElementIdSchema,
        applicability: z.enum(["APPLICABLE", "UNRESOLVED"]),
      }),
    )
    .min(1)
    .max(LIMITS.maxMappingsPerBundle),
});

// The error names the path of the field that is wrong. A path is made of the
// keys of the schema and of positions in arrays, so it holds nothing that the bundle brought.
function invalidAt(...path: PropertyKey[]): InputError {
  return new InputError(path.length === 0 ? "The bundle is not valid." : `The bundle is not valid at ${path.map(String).join(".")}.`);
}

// Both errors have fixed texts that were written for the
// user, so the text is kept.
function withInputErrors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof SpecValidationError || error instanceof CheckInputError) {
      throw new InputError(error.message);
    }
    throw error;
  }
}

// The import and the check work on a copy of their own, so nothing that
// the caller does to its object while they wait for the repository reaches what is hashed, checked
// or stored. The copy is the JSON form of the input, which is the form that a repository stores:
// the value that is hashed and checked is then the very value that is stored.
export function ownCopyOf(input: unknown): unknown {
  if (input === undefined) {
    return undefined;
  }
  const copy: unknown = JSON.parse(JSON.stringify(input));
  return copy;
}

// The complexity check comes first: it refuses a number that is not finite, for which JSON would
// write null without a word, and a value that is nested too deeply to be copied.
function parsedBundle(input: unknown): AssessmentBundle {
  withInputErrors(() => {
    assertJsonComplexity(input);
  });
  const parsed = AssessmentBundleSchema.safeParse(ownCopyOf(input));
  if (!parsed.success) {
    throw invalidAt(...(parsed.error.issues[0]?.path ?? []));
  }
  return parsed.data;
}

type SpecPair = {
  source: SpecSnapshot;
  target: SpecSnapshot;
  label: SpecLabel;
  sourceProvenance: SpecProvenance;
  targetProvenance: SpecProvenance;
};

// AUD-12: the server sets the label. A custom import is never shown as a published specification.
function labelOf(origin: "BUNDLED" | "CUSTOM", synthetic: boolean): SpecLabel {
  if (origin === "CUSTOM") {
    return "CUSTOM";
  }
  return synthetic ? "SYNTHETIC" : "PUBLISHED";
}

function specPairsOf(bundle: AssessmentBundle, origin: "BUNDLED" | "CUSTOM"): SpecPair[] {
  const pairs = bundle.specPairs.map((pair) => {
    const source = withInputErrors(() => normalizeSnapshot(pair.source.structureDefinition));
    const target = withInputErrors(() => normalizeSnapshot(pair.target.structureDefinition));
    if (source.canonical !== target.canonical) {
      // The plan's text without the two canonicals, which are values of the input.
      throw new InputError("Source and target profiles differ.");
    }
    return {
      source,
      target,
      label: labelOf(origin, pair.synthetic),
      // Where a definition came from belongs to this import, not to the stored spec.
      sourceProvenance: { sourceUrl: pair.source.sourceUrl, accessedAt: pair.source.accessedAt },
      targetProvenance: { sourceUrl: pair.target.sourceUrl, accessedAt: pair.target.accessedAt },
    };
  });
  pairs.forEach((pair, index) => {
    if (pairs.findIndex((other) => other.source.canonical === pair.source.canonical) !== index) {
      throw invalidAt("specPairs", index);
    }
  });
  return pairs;
}

// A revision has at most this many bytes of JSON
// text. In the import, the check of the whole bundle in step 1 covers the depth, the size and the
// numbers of every revision, so hashJson takes each of them.
export const MAX_REVISION_BYTES = 100_000;

type ArtifactRevisions = { all: ArtifactRevision[]; last: ArtifactRevision; resourceTypes: string[] };

function revisionsByArtifact(bundle: AssessmentBundle): Map<string, ArtifactRevisions> {
  const byName = new Map<string, ArtifactRevisions>();
  bundle.artifacts.forEach((artifact, artifactIndex) => {
    if (byName.has(artifact.name)) {
      throw invalidAt("artifacts", artifactIndex, "name");
    }
    const resources = artifact.revisions.map((revision, revisionIndex) => {
      if (
        !isPlainObject(revision) ||
        typeof revision.resourceType !== "string" ||
        new TextEncoder().encode(JSON.stringify(revision)).length > MAX_REVISION_BYTES
      ) {
        throw invalidAt("artifacts", artifactIndex, "revisions", revisionIndex);
      }
      return { resourceType: revision.resourceType, stored: { hash: hashJson(revision), resource: revision } };
    });
    const all = resources.map((resource) => resource.stored);
    const last = all.at(-1);
    if (last === undefined) {
      throw invalidAt("artifacts", artifactIndex, "revisions");
    }
    byName.set(artifact.name, { all, last, resourceTypes: resources.map((resource) => resource.resourceType) });
  });
  return byName;
}

type Claim = { mapping: AssessmentBundle["mappings"][number]; pair: SpecPair; artifactHash: string };
type Run = { seed: EvidenceSeed; seedIndex: number; pair: SpecPair; revision: ArtifactRevision };

// A mapping and a seed refer to an artifact, a profile and a revision that
// the bundle has, and an artifact is mapped to an element once.
function claimsOf(bundle: AssessmentBundle, pairs: SpecPair[], revisions: Map<string, ArtifactRevisions>): Claim[] {
  const seen = new Set<string>();
  return bundle.mappings.map((mapping, index) => {
    const artifact = revisions.get(mapping.artifactName);
    if (artifact === undefined) {
      throw invalidAt("mappings", index, "artifactName");
    }
    const pair = pairs.find((candidate) => candidate.source.canonical === mapping.profileCanonical);
    if (pair === undefined) {
      throw invalidAt("mappings", index, "profileCanonical");
    }
    // A claim is about a resource of the type that its element id begins with. An
    // artifact is one resource through all its revisions, so each of them has to be of that type.
    const claimedType = mapping.elementId.split(".")[0];
    if (artifact.resourceTypes.some((resourceType) => resourceType !== claimedType)) {
      throw invalidAt("mappings", index, "elementId");
    }
    const claim = JSON.stringify([mapping.artifactName, mapping.profileCanonical, mapping.elementId]);
    if (seen.has(claim)) {
      throw invalidAt("mappings", index);
    }
    seen.add(claim);
    return { mapping, pair, artifactHash: artifact.last.hash };
  });
}

function runsOf(bundle: AssessmentBundle, pairs: SpecPair[], revisions: Map<string, ArtifactRevisions>): Run[] {
  const seedsOfArtifact = new Map<string, number>();
  return bundle.evidence.map((seed, seedIndex) => {
    const artifact = revisions.get(seed.artifactName);
    if (artifact === undefined) {
      throw invalidAt("evidence", seedIndex, "artifactName");
    }
    const pair = pairs.find((candidate) => candidate.source.canonical === seed.profileCanonical);
    if (pair === undefined) {
      throw invalidAt("evidence", seedIndex, "profileCanonical");
    }
    const revision = artifact.all.at(seed.revision);
    if (revision === undefined) {
      throw invalidAt("evidence", seedIndex, "revision");
    }
    // The repository keeps 25 evidence records for an artifact. A bundle with more would be
    // refused in the middle of the writes, so it is refused here.
    const seedCount = (seedsOfArtifact.get(seed.artifactName) ?? 0) + 1;
    if (seedCount > LIMITS.maxEvidencePerArtifact) {
      throw invalidAt("evidence", seedIndex);
    }
    seedsOfArtifact.set(seed.artifactName, seedCount);
    return { seed, seedIndex, pair, revision };
  });
}

type Observation = {
  spec: SpecSnapshot;
  constraint: ElementConstraint;
  proven: Proven;
  evaluator: { name: string; version: string };
  provenance: EvidenceProvenance;
};

function elementConstraintOf(spec: SpecSnapshot, run: Run): ElementConstraint {
  const constraint = resolveConstraint(spec, run.seed.elementId);
  if (constraint.kind !== "ELEMENT") {
    throw invalidAt("evidence", run.seedIndex, "elementId");
  }
  return constraint;
}


function observationOf(run: Run, origin: "BUNDLED" | "CUSTOM", actor: Actor): Observation {
  const { seed, pair, revision } = run;
  if (seed.kind === "CHECK") {
    const spec = seed.against === "SOURCE" ? pair.source : pair.target;
    const constraint = elementConstraintOf(spec, run);
    // V12-04: an observation of INVALID_SHAPE is evidence too, and it counts for nothing.
    const proven = withInputErrors(() => runTargetedCheck(revision.resource, constraint));
    return { spec, constraint, proven, evaluator: { ...KNOWN_EVALUATOR }, provenance: { origin: "SERVER_CHECK" } };
  }
  const constraint = elementConstraintOf(pair.source, run);
  // V12-03: an attested run says "passed" and no intent, so it cannot be read against a rule that
  // depends on the intent.
  if (constraint.conditional !== undefined) {
    throw new InputError("Attested evidence against a conditional rule is not supported.");
  }
  const executed = { executionRef: seed.executionRef, executedAt: seed.executedAt };
  return {
    spec: pair.source,
    constraint,
    // A run that passed the source rule shows no more than that the count was in its range.
    proven: { kind: "INTERVAL", min: constraint.min, max: constraint.max },
    evaluator: seed.evaluator,
    // Simulated evidence can come from the bundled sample only. From a user it is an attestation,
    // which is trusted once an admin approved it.
    provenance:
      origin === "BUNDLED"
        ? { origin: "SIMULATED", ...executed }
        : { origin: "ADMIN_ATTESTED", approvedBy: seed.approved ? actor.accountId : undefined, ...executed },
  };
}

// The id of evidence leaves out who approved the run, so a run that a bundle gives
// once as approved and once as not would be one record with two contents. The records are in
// seed order.
function assertOneContentForEachId(evidence: EvidenceRecord[]): void {
  const contentOf = new Map<string, string>();
  evidence.forEach((record, seedIndex) => {
    const content = canonicalJson(record);
    if ((contentOf.get(record.id) ?? content) !== content) {
      throw invalidAt("evidence", seedIndex);
    }
    contentOf.set(record.id, content);
  });
}

// Who imports, when, and under which versions of the rules.
type ImportStamp = { actor: Actor; at: string; versions: Versions };

// A finding starts with the verdict of the import as its one history entry.
// revision is the one that the repository gives a record that it creates.
function initialFindingOf(assessmentId: string, mapping: AssessmentMapping, live: LiveVerdict, stamp: ImportStamp): Finding {
  const recorded = recordedOf(live);
  return {
    id: mapping.findingId,
    assessmentId,
    artifactName: mapping.artifactName,
    profileCanonical: mapping.profileCanonical,
    elementId: mapping.elementId,
    recorded,
    // Trigger says what made the entry.
    history: [{ ...recorded, at: stamp.at, actor: stamp.actor.accountId, versions: stamp.versions, trigger: "IMPORT" }],
    revision: 1,
  };
}

type ImportPlan = {
  specs: SpecSnapshot[];
  artifacts: ArtifactRevision[];
  // For each artifact that has evidence, its records in seed order.
  evidenceByArtifact: { artifactName: string; records: EvidenceRecord[] }[];
  findings: Finding[];
  assessment: Assessment;
};

// Whether a record can be stored, by its schema and by its size, is
// known before anything is written. A record that would be refused in the middle of the writes
// is refused here, under the key that the repository would name.
function assertEveryRecordIsStorable(plan: ImportPlan): void {
  plan.specs.forEach((spec) => {
    assertStorable(KEYS.spec(spec.hash), spec, SpecSnapshotSchema);
  });
  plan.artifacts.forEach((artifact) => {
    assertStorable(KEYS.artifact(artifact.hash), artifact, ArtifactRevisionSchema);
  });
  plan.evidenceByArtifact.forEach(({ records }) => {
    records.forEach((record) => {
      assertStorable(KEYS.evidence(record.id), record, EvidenceRecordSchema);
    });
  });
  plan.findings.forEach((finding) => {
    assertStorable(KEYS.finding(finding.id), finding, FindingSchema);
  });
  assertStorable(KEYS.assessment(plan.assessment.id), plan.assessment, AssessmentSchema);
}

function uniqueByHash<T extends { hash: string }>(records: T[]): T[] {
  return [...new Map(records.map((record) => [record.hash, record])).values()];
}

// Everything is checked and computed here, and nothing is written.
function planImport(input: unknown, origin: "BUNDLED" | "CUSTOM", stamp: ImportStamp): ImportPlan {
  const { actor, versions } = stamp;
  const bundle = parsedBundle(input);
  const pairs = specPairsOf(bundle, origin);
  const revisions = revisionsByArtifact(bundle);
  const claims = claimsOf(bundle, pairs, revisions);
  const runs = runsOf(bundle, pairs, revisions);
  const assessmentId = assessmentIdFor(bundle, origin, versions);

  const evidence = runs.map((run): EvidenceRecord => {
    const { spec, constraint, proven, evaluator, provenance } = observationOf(run, origin, actor);
    const content = {
      assessmentId,
      artifactName: run.seed.artifactName,
      profileCanonical: run.seed.profileCanonical,
      elementId: run.seed.elementId,
      artifactHash: run.revision.hash,
      specHash: spec.hash,
      // Evidence is bound to the constraint that it was observed against.
      constraintHash: constraintHash(constraint),
      proven,
      evaluator,
      provenance,
    };
    return { ...content, id: evidenceIdFor(content), createdAt: stamp.at, createdBy: actor.accountId };
  });
  assertOneContentForEachId(evidence);

  // A mapping points at the last revision of its artifact.
  const mapped = claims.map(({ mapping: claimed, pair, artifactHash }): { mapping: AssessmentMapping; finding: Finding } => {
    const mapping = {
      ...claimed,
      artifactHash,
      findingId: findingIdFor(assessmentId, claimed.artifactName, claimed.profileCanonical, claimed.elementId),
    };
    const evidenceOfArtifact = evidence.filter((record) => record.artifactName === mapping.artifactName);
    const live = evaluateFinding({ mapping, source: pair.source, target: pair.target, evidence: evidenceOfArtifact, versions });
    return { mapping, finding: initialFindingOf(assessmentId, mapping, live, stamp) };
  });

  const plan: ImportPlan = {
    specs: uniqueByHash(pairs.flatMap((pair) => [pair.source, pair.target])),
    artifacts: uniqueByHash([...revisions.values()].flatMap((artifact) => artifact.all)),
    evidenceByArtifact: [...revisions.keys()]
      .map((artifactName) => ({ artifactName, records: evidence.filter((record) => record.artifactName === artifactName) }))
      .filter(({ records }) => records.length > 0),
    findings: mapped.map(({ finding }) => finding),
    assessment: {
      id: assessmentId,
      name: bundle.name,
      origin,
      createdAt: stamp.at,
      createdBy: actor.accountId,
      versions,
      specPairs: pairs.map((pair) => ({
        profileCanonical: pair.source.canonical,
        sourceHash: pair.source.hash,
        targetHash: pair.target.hash,
        label: pair.label,
        sourceProvenance: pair.sourceProvenance,
        targetProvenance: pair.targetProvenance,
      })),
      changes: pairs.map((pair) => ({ profileCanonical: pair.source.canonical, changes: diffSnapshots(pair.source, pair.target) })),
      mappings: mapped.map(({ mapping }) => mapping),
      revision: 1,
    },
  };
  assertEveryRecordIsStorable(plan);
  return plan;
}

type StoredPair = { source: SpecSnapshot; target: SpecSnapshot };

async function storedPairsOf(repo: Repository, assessment: Assessment): Promise<Map<string, StoredPair>> {
  const pairs = await Promise.all(
    assessment.specPairs.map(async (pair): Promise<[string, StoredPair]> => {
      const [source, target] = await Promise.all([repo.getSpec(pair.sourceHash), repo.getSpec(pair.targetHash)]);
      if (source === undefined || target === undefined) {
        throw new NotFoundError(`A specification of assessment ${assessment.id} is not stored.`);
      }
      return [pair.profileCanonical, { source, target }];
    }),
  );
  return new Map(pairs);
}

function pairOf(pairs: Map<string, StoredPair>, assessment: Assessment, profileCanonical: string): StoredPair {
  const pair = pairs.get(profileCanonical);
  if (pair === undefined) {
    throw new NotFoundError(`Assessment ${assessment.id} has no specification pair for a profile that it maps.`);
  }
  return pair;
}

type MappedVerdict = { mapping: AssessmentMapping; live: LiveVerdict };

// The verdict of each mapping as it is computed now, from the specs and the evidence that are
// stored. What does not depend on each other is read at the same time.
async function liveVerdictsOf(repo: Repository, assessment: Assessment, mappings: AssessmentMapping[]): Promise<{ pairs: Map<string, StoredPair>; verdicts: MappedVerdict[] }> {
  const artifactNames = [...new Set(mappings.map((mapping) => mapping.artifactName))];
  const [pairs, evidenceLists] = await Promise.all([
    storedPairsOf(repo, assessment),
    Promise.all(artifactNames.map((artifactName) => repo.listEvidence(assessment.id, artifactName))),
  ]);
  const evidenceOf = new Map(artifactNames.map((artifactName, index) => [artifactName, evidenceLists[index] ?? []]));
  const verdicts = mappings.map((mapping) => {
    const { source, target } = pairOf(pairs, assessment, mapping.profileCanonical);
    const live = evaluateFinding({ mapping, source, target, evidence: evidenceOf.get(mapping.artifactName) ?? [], versions: assessment.versions });
    return { mapping, live };
  });
  return { pairs, verdicts };
}

// A mapping whose finding is not stored is left out: plan step 8 writes it at the next import of
// the same bundle.
async function statesOf(repo: Repository, assessment: Assessment, mappings: AssessmentMapping[]): Promise<{ pairs: Map<string, StoredPair>; states: FindingState[] }> {
  const [{ pairs, verdicts }, findings] = await Promise.all([
    liveVerdictsOf(repo, assessment, mappings),
    Promise.all(mappings.map((mapping) => repo.getFinding(mapping.findingId))),
  ]);
  const states = verdicts.flatMap(({ live }, index): FindingState[] => {
    const finding = findings[index];
    return finding === undefined ? [] : [{ finding, live, stale: isStale(finding.recorded, live) }];
  });
  return { pairs, states };
}

// The findings of one assessment share one list, so they are written one after another: writers
// at the same time would take each other's place in it.
async function putFindingsInOrder(repo: Repository, findings: Finding[]): Promise<void> {
  for (const finding of findings) {
    await repo.putFinding(finding, null);
  }
}

async function putEvidenceInOrder(repo: Repository, records: EvidenceRecord[]): Promise<void> {
  for (const record of records) {
    await repo.putEvidence(record);
  }
}

// An assessment that is stored with a finding missing gets the finding back.
// The finding is computed from what is stored now, and not from the seeds of this
// bundle, so it names evidence that exists and its verdict is the one that the view shows.
async function putMissingFindings(repo: Repository, assessment: Assessment, stamp: ImportStamp): Promise<void> {
  const stored = await Promise.all(assessment.mappings.map((mapping) => repo.getFinding(mapping.findingId)));
  const missing = assessment.mappings.filter((_, index) => stored[index] === undefined);
  if (missing.length === 0) {
    return;
  }
  const { verdicts } = await liveVerdictsOf(repo, assessment, missing);
  const findings = verdicts.map(({ mapping, live }) => initialFindingOf(assessment.id, mapping, live, stamp));
  findings.forEach((finding) => {
    assertStorable(KEYS.finding(finding.id), finding, FindingSchema);
  });
  await putFindingsInOrder(repo, findings);
}

// The assessment is written last, and that write is
// the commit. Everything before it can be written again, so an import that failed is repeated as
// it is. The evidence of one artifact is in one list and keeps the order of its seeds, so it is
// written in order, and the artifacts beside one another.
// Evidence whose id is stored is left as it is, so the first approver of a run stays
// on its record when a second admin repeats the import.
// Everything is read before the first write, and the repository is
// asked there whether the assessment and the evidence of each artifact fit, by the records that
// are stored and by the slots that their logs have left. The repository checks again at each
// write, which is what holds when two imports run at the same time.
// The answer says that the assessment is stored, so the import asks at its end
// whether the project was reset meanwhile, also when it had nothing left to write.
export async function importBundle(deps: AppDeps, bundle: unknown, actor: Actor, origin: "BUNDLED" | "CUSTOM"): Promise<{ assessmentId: string; created: boolean }> {
  const { repo } = deps;
  const stamp = { actor, at: deps.now(), versions: deps.versions ?? CURRENT_VERSIONS };
  const plan = planImport(bundle, origin, stamp);
  const assessmentId = plan.assessment.id;
  const committed = await repo.getAssessment(assessmentId);
  if (committed !== undefined) {
    await putMissingFindings(repo, committed, stamp);
    await repo.assertGenerationIsActive();
    return { assessmentId, created: false };
  }
  const [storedEvidence, storedFindings] = await Promise.all([
    Promise.all(plan.evidenceByArtifact.map(({ artifactName }) => repo.listEvidence(assessmentId, artifactName))),
    Promise.all(plan.findings.map((finding) => repo.getFinding(finding.id))),
  ]);
  // One after another, so that the same limit is reported whenever more than one is reached.
  await repo.assertRoomForAssessment(assessmentId);
  for (const { artifactName, records } of plan.evidenceByArtifact) {
    await repo.assertRoomForEvidence(
      assessmentId,
      artifactName,
      records.map((record) => record.id),
    );
  }
  const evidenceToWrite = plan.evidenceByArtifact.map(({ records }, index) => {
    const storedIds = new Set((storedEvidence[index] ?? []).map((record) => record.id));
    return records.filter((record) => !storedIds.has(record.id));
  });
  const findingsToWrite = plan.findings.filter((_, index) => storedFindings[index] === undefined);

  await Promise.all([...plan.specs.map((spec) => repo.putSpec(spec)), ...plan.artifacts.map((artifact) => repo.putArtifact(artifact))]);
  await Promise.all(evidenceToWrite.map((records) => putEvidenceInOrder(repo, records)));
  await putFindingsInOrder(repo, findingsToWrite);
  await repo.putAssessment(plan.assessment, null);
  await repo.assertGenerationIsActive();
  return { assessmentId, created: true };
}

// runAssessment: the verdict that is computed now is recorded when it differs from
// the stored one, with a history entry that says what it was. The remediation stays as it is.
async function recordedIfStale(deps: AppDeps, actor: Actor, state: FindingState): Promise<FindingState> {
  if (!state.stale) {
    return state;
  }
  const { finding, live } = state;
  const reassessed = withVerdictRecorded(finding, live, {
    at: deps.now(),
    actor: actor.accountId,
    versions: deps.versions ?? CURRENT_VERSIONS,
    trigger: "REASSESS",
  });
  return { finding: await deps.repo.putFinding(reassessed, finding.revision), live, stale: false };
}

export async function runAssessment(deps: AppDeps, assessmentId: string, actor: Actor, artifactName?: string): Promise<FindingState[]> {
  const assessment = await deps.repo.getAssessment(assessmentId);
  if (assessment === undefined) {
    throw new NotFoundError(`Assessment ${assessmentId} is not stored.`);
  }
  const mappings = artifactName === undefined ? assessment.mappings : assessment.mappings.filter((mapping) => mapping.artifactName === artifactName);
  const { states } = await statesOf(deps.repo, assessment, mappings);
  return Promise.all(states.map((state) => recordedIfStale(deps, actor, state)));
}

// The mapping gives the class of a change from the mapping of its element. The plan does not say
// which mapping counts when an element is mapped more than once; here a change is on an
// applicable claim as soon as one of the mappings is applicable.
function applicabilityByElement(mappings: AssessmentMapping[]): Map<string, "APPLICABLE" | "UNRESOLVED"> {
  const byElement = new Map<string, "APPLICABLE" | "UNRESOLVED">();
  for (const mapping of mappings) {
    if (mapping.applicability === "APPLICABLE" || !byElement.has(mapping.elementId)) {
      byElement.set(mapping.elementId, mapping.applicability);
    }
  }
  return byElement;
}

// V12-17: classifyChange gives each change exactly one class.
function changeGroupsOf(assessment: Assessment, pairs: Map<string, StoredPair>): AssessmentView["changeGroups"] {
  const groups: AssessmentView["changeGroups"] = { MAPPED_SUPPORTED: [], MAPPED_UNRESOLVED: [], SUPPORTED_UNMAPPED: [], NOT_EVALUATED: [] };
  for (const { profileCanonical, changes } of assessment.changes) {
    const { source, target } = pairOf(pairs, assessment, profileCanonical);
    const mappings = applicabilityByElement(assessment.mappings.filter((mapping) => mapping.profileCanonical === profileCanonical));
    for (const change of changes) {
      groups[classifyChange(change, { source, target, mappings })].push({ profileCanonical, change });
    }
  }
  return groups;
}

// getAssessmentView: it reads only. The verdicts and the summary are the ones that
// are computed now (plan refinement 28), and stale marks a finding whose stored verdict is behind.
export async function getAssessmentView(deps: AppDeps, assessmentId: string): Promise<AssessmentView | undefined> {
  const assessment = await deps.repo.getAssessment(assessmentId);
  if (assessment === undefined) {
    return undefined;
  }
  const { pairs, states } = await statesOf(deps.repo, assessment, assessment.mappings);
  return {
    assessment,
    findings: states,
    summary: summarize(states.map((state) => state.live.verdict)),
    specs: assessment.specPairs.map((pair) => {
      const { source, target } = pairOf(pairs, assessment, pair.profileCanonical);
      return { profileCanonical: pair.profileCanonical, sourceVersion: source.version, targetVersion: target.version, label: pair.label };
    }),
    changeGroups: changeGroupsOf(assessment, pairs),
  };
}
