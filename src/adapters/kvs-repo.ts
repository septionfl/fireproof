import { z } from "zod";

import {
  ConcurrencyError,
  LIMITS,
  LimitError,
  TOO_LARGE_TO_STORE,
  assertBelowLimit,
  assertHistoryFits,
  assertSameContent,
  firstWriteOf,
  nextRevision,
  type Repository,
} from "../app/repository";
import type { ArtifactRevision, Assessment, CheckRun, EvidenceRecord, Finding } from "../app/types";
import { ProvenSchema, REASON_CODES, VERDICTS, type Change, type SpecSnapshot } from "../engine/types";
import { KeyExistsError, type KvLike } from "./kv-types";

// The key says where to look. The value can be anything, so it stays out of the message, and with
// that out of the error log.
export class StoredValueError extends Error {
  constructor(key: string) {
    super(`The value stored under ${key} is not one that this version of the app writes.`);
    this.name = "StoredValueError";
  }
}

// KVS is outside the app, so a value that is read from it passes its schema
// before the app uses it. Each schema is checked by the compiler against the type it stands for.
const CountSchema = z.int().nonnegative();
const MaxCardSchema = z.union([CountSchema, z.literal("*")]);
const CardSchema = z.strictObject({ min: CountSchema, max: MaxCardSchema });

const SpecSnapshotSchema: z.ZodType<SpecSnapshot> = z.strictObject({
  hash: z.string(),
  canonical: z.string(),
  version: z.string(),
  type: z.string(),
  kind: z.string(),
  derivation: z.string(),
  fhirVersion: z.string(),
  elements: z.array(
    z.strictObject({
      id: z.string(),
      min: CountSchema,
      max: MaxCardSchema,
      types: z.array(z.string()),
      condition: z.array(z.string()),
      sliced: z.boolean(),
      otherHash: z.string(),
    }),
  ),
  invariants: z.array(
    z.strictObject({
      key: z.string(),
      severity: z.string(),
      human: z.string(),
      expression: z.string(),
      elementId: z.string(),
      elementIds: z.array(z.string()),
    }),
  ),
});

// The resource was checked when its bundle was imported, and the evaluator guards the
// shape of what it reads.
const ArtifactRevisionSchema: z.ZodType<ArtifactRevision> = z.strictObject({ hash: z.string(), resource: z.unknown() });

const EvidenceRecordSchema: z.ZodType<EvidenceRecord> = z.strictObject({
  id: z.string(),
  assessmentId: z.string(),
  artifactName: z.string(),
  profileCanonical: z.string(),
  elementId: z.string(),
  artifactHash: z.string(),
  specHash: z.string(),
  constraintHash: z.string(),
  proven: ProvenSchema,
  evaluator: z.strictObject({ name: z.string(), version: z.string() }),
  provenance: z.discriminatedUnion("origin", [
    z.strictObject({ origin: z.literal("SERVER_CHECK") }),
    z.strictObject({
      origin: z.literal("ADMIN_ATTESTED"),
      approvedBy: z.string().optional(),
      executionRef: z.string(),
      executedAt: z.string(),
    }),
    z.strictObject({ origin: z.literal("SIMULATED"), executionRef: z.string(), executedAt: z.string() }),
  ]),
  createdAt: z.string(),
  createdBy: z.string(),
});

const ChangeSchema: z.ZodType<Change> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("CARDINALITY_CHANGED"),
    elementId: z.string(),
    from: CardSchema,
    to: CardSchema,
    direction: z.enum(["TIGHTENED", "RELAXED", "MIXED"]),
  }),
  z.strictObject({ type: z.enum(["ELEMENT_ADDED", "ELEMENT_REMOVED"]), elementId: z.string() }),
  z.strictObject({
    type: z.enum(["INVARIANT_ADDED", "INVARIANT_REMOVED", "INVARIANT_CHANGED"]),
    key: z.string(),
    elementId: z.string(),
    supported: z.boolean(),
  }),
  z.strictObject({ type: z.literal("CONDITION_CHANGED"), elementId: z.string(), from: z.array(z.string()), to: z.array(z.string()) }),
  z.strictObject({ type: z.literal("UNSUPPORTED_FIELD_CHANGED"), elementId: z.string() }),
]);

const VersionsSchema = z.strictObject({
  engine: z.string(),
  evaluator: z.string(),
  normalization: z.string(),
  registry: z.string(),
});


const SpecProvenanceSchema = z.strictObject({ sourceUrl: z.string(), accessedAt: z.string().optional() });

const RevisionSchema = z.int().positive();

const AssessmentSchema: z.ZodType<Assessment> = z.strictObject({
  id: z.string(),
  name: z.string(),
  origin: z.enum(["BUNDLED", "CUSTOM"]),
  createdAt: z.string(),
  createdBy: z.string(),
  versions: VersionsSchema,
  specPairs: z.array(
    z.strictObject({
      profileCanonical: z.string(),
      sourceHash: z.string(),
      targetHash: z.string(),
      label: z.enum(["PUBLISHED", "SYNTHETIC", "CUSTOM"]),
      sourceProvenance: SpecProvenanceSchema,
      targetProvenance: SpecProvenanceSchema,
    }),
  ),
  changes: z.array(z.strictObject({ profileCanonical: z.string(), changes: z.array(ChangeSchema) })),
  mappings: z.array(
    z.strictObject({
      artifactName: z.string(),
      artifactHash: z.string(),
      profileCanonical: z.string(),
      elementId: z.string(),
      applicability: z.enum(["APPLICABLE", "UNRESOLVED"]),
      findingId: z.string(),
    }),
  ),
  revision: RevisionSchema,
});

const RecordedSchema = z.strictObject({
  verdict: z.enum(VERDICTS),
  reasonCode: z.enum(REASON_CODES),
  basis: z.enum(["SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED"]).nullable(),
  evidenceIds: z.array(z.string()),
  artifactHash: z.string(),
  targetSpecHash: z.string(),
  constraintHash: z.string(),
});

const FindingSchema: z.ZodType<Finding> = z.strictObject({
  id: z.string(),
  assessmentId: z.string(),
  artifactName: z.string(),
  profileCanonical: z.string(),
  elementId: z.string(),
  recorded: RecordedSchema,
  remediation: z
    .discriminatedUnion("state", [
      z.strictObject({
        state: z.literal("PENDING_CREATE"),
        correlationKey: z.string(),
        startedAt: z.string(),
        forArtifactHash: z.string(),
      }),
      z.strictObject({
        state: z.literal("UNCERTAIN"),
        correlationKey: z.string(),
        since: z.string(),
        retryNotBefore: z.string(),
        forArtifactHash: z.string(),
      }),
      z.strictObject({
        state: z.literal("CREATED"),
        correlationKey: z.string(),
        issueId: z.string(),
        issueKey: z.string(),
        createdAt: z.string(),
        forArtifactHash: z.string(),
      }),
    ])
    .optional(),
  history: z.array(
    RecordedSchema.extend({
      at: z.string(),
      actor: z.string(),
      versions: VersionsSchema,
      from: z.enum(VERDICTS).optional(),
      trigger: z.enum(["IMPORT", "CHECK", "REASSESS"]),
    }),
  ),
  revision: RevisionSchema,
});


const CheckRunSchema: z.ZodType<CheckRun> = z.strictObject({
  at: z.string(),
  actor: z.string(),
  evidenceId: z.string(),
  artifactHash: z.string(),
  specHash: z.string(),
  constraintHash: z.string(),
  evaluatorVersion: z.string(),
  result: z.enum(["ENTAILS", "DISJOINT", "OVERLAPS", "INVALID_SHAPE", "UNDETERMINED_INTENT"]),
});

const LoggedIdSchema = z.string();
const HeadSchema = z.int().positive();
const GenerationSchema = z.string();

function parseStored<T>(key: string, stored: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(stored);
  if (!parsed.success) {
    throw new StoredValueError(key);
  }
  return parsed.data;
}

// The limit is in UTF-8 bytes of the JSON text. KVS took 245,760 characters in one
// value in the spike, and the limit is below that.
function assertFitsInOneValue(value: unknown): void {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > LIMITS.maxValueBytes) {
    throw new LimitError(TOO_LARGE_TO_STORE);
  }
}

// A project whose generation key was never written is in this generation.
const INITIAL_GENERATION = "initial";
// This many slots of one log are read at the same time.
const SLOT_READS_AT_ONCE = 10;
// appendToLog: after a slot that another writer took, the next one is tried, this
// many times.
const TRIES_AFTER_A_TAKEN_SLOT = 5;
// A log has this many slots for each record that it may list, so that the slots of writes
// that failed do not use it up.
const SLOTS_FOR_EACH_RECORD = 2;

function generationKeyOf(projectId: string): string {
  return `v1:p:${projectId}:generation`;
}

function prefixOf(projectId: string, generation: string): string {
  return `v1:p:${projectId}:g${generation}:`;
}

// A log of the ids of the records in one list. The limit counts the ids that have a record, and
// recordName gives the key that is there when an id has one.
type IdLog = { name: string; maxRecords: number; recordName: (id: string) => string };

const ASSESSMENT_LOG: IdLog = {
  name: "log:assessments",
  maxRecords: LIMITS.maxAssessments,
  recordName: (id) => `assessment:${id}:r:1`,
};

// The import writes one finding for each mapping, so an assessment has at most as
// many findings as a bundle has mappings.
function findingLogOf(assessmentId: string): IdLog {
  return {
    name: `log:findings:${assessmentId}`,
    maxRecords: LIMITS.maxMappingsPerBundle,
    recordName: (id) => `finding:${id}:r:1`,
  };
}

function evidenceLogOf(assessmentId: string, artifactName: string): IdLog {
  return {
    name: `log:evidence:${assessmentId}:${artifactName}`,
    maxRecords: LIMITS.maxEvidencePerArtifact,
    recordName: (id) => `evidence:${id}`,
  };
}

// Plan refinement 40: records, revisions and log slots are written once, each under a key of its
// own, and nothing is written over or deleted. Only a head is written again, and a head is a hint.
export class KvsRepository implements Repository {
  private readonly kv: KvLike;
  private readonly projectId: string;
  private readonly newGeneration: () => string;
  // Plan refinement 39: every key of this request is under the generation that was active when
  // the request began, also when another request resets in the meantime (R04).
  private prefix: string;
  // What this request has read or written, by key. A key that was absent is not kept,
  // because another request can write it. A head that is kept can be behind, as a head can be
  // anyway.
  private readonly seen = new Map<string, unknown>();

  constructor(kv: KvLike, projectId: string, generation: string, newGeneration: () => string) {
    this.kv = kv;
    this.projectId = projectId;
    this.newGeneration = newGeneration;
    this.prefix = prefixOf(projectId, generation);
  }

  getSpec(hash: string): Promise<SpecSnapshot | undefined> {
    return this.read(`spec:${hash}`, SpecSnapshotSchema);
  }

  putSpec(spec: SpecSnapshot): Promise<void> {
    return this.putUnderHash(`spec:${spec.hash}`, spec, SpecSnapshotSchema);
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return this.read(`artifact:${hash}`, ArtifactRevisionSchema);
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return this.putUnderHash(`artifact:${artifact.hash}`, artifact, ArtifactRevisionSchema);
  }

  async putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    const name = `evidence:${record.id}`;
    const stored = await this.read(name, EvidenceRecordSchema);
    if (stored !== undefined) {
      return firstWriteOf(stored, record);
    }
    assertFitsInOneValue(record);
    await this.logOnce(evidenceLogOf(record.assessmentId, record.artifactName), record.id);
    if (await this.writeOnce(name, record)) {
      return structuredClone(record);
    }
    // Another request wrote this id after the read above.
    return firstWriteOf(await this.readExisting(name, EvidenceRecordSchema), record);
  }

  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]> {
    return this.recordsLoggedIn(evidenceLogOf(assessmentId, artifactName), (id) => this.read(`evidence:${id}`, EvidenceRecordSchema));
  }

  getAssessment(id: string): Promise<Assessment | undefined> {
    return this.latestRevision(`assessment:${id}`, AssessmentSchema);
  }

  listAssessments(): Promise<Assessment[]> {
    return this.recordsLoggedIn(ASSESSMENT_LOG, (id) => this.getAssessment(id));
  }

  async putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment> {
    const name = `assessment:${assessment.id}`;
    const revision = nextRevision(name, await this.latestRevision(name, AssessmentSchema), expectedRevision);
    const next = { ...structuredClone(assessment), revision };
    return this.appendRevision(name, next, expectedRevision === null ? ASSESSMENT_LOG : undefined);
  }

  getFinding(id: string): Promise<Finding | undefined> {
    return this.latestRevision(`finding:${id}`, FindingSchema);
  }

  listFindings(assessmentId: string): Promise<Finding[]> {
    return this.recordsLoggedIn(findingLogOf(assessmentId), (id) => this.getFinding(id));
  }

  async putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding> {
    assertHistoryFits(finding);
    const name = `finding:${finding.id}`;
    const revision = nextRevision(name, await this.latestRevision(name, FindingSchema), expectedRevision);
    const next = { ...structuredClone(finding), revision };
    return this.appendRevision(name, next, expectedRevision === null ? findingLogOf(finding.assessmentId) : undefined);
  }

  // The run itself is in the slot, and a finding has at most 200 of them. A run has no id,
  // so nothing can show that it is in the log already: every append takes a slot.
  async appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    const log = `checkruns:${findingId}`;
    await this.appendAt(log, (await this.endOf(log)) + 1, run, LIMITS.maxCheckRunsPerFinding);
  }

  listCheckRuns(findingId: string): Promise<CheckRun[]> {
    return this.readLog(`checkruns:${findingId}`, CheckRunSchema);
  }

  // The id comes from the caller, which draws 128 random bits. The old records stay where
  // they are, under a prefix that no later request reads.
  async reset(): Promise<void> {
    const generation = this.newGeneration();
    await this.set(generationKeyOf(this.projectId), generation);
    this.prefix = prefixOf(this.projectId, generation);
  }

  // key table: the first write under a hash stays. A later put of the same content
  // changes nothing, and other content under the same hash is refused (the content that was
  // stored first is the one in use).
  private async putUnderHash<T>(name: string, record: T, schema: z.ZodType<T>): Promise<void> {
    if (!(await this.writeOnce(name, record))) {
      assertSameContent(name, await this.readExisting(name, schema), record);
    }
  }

  // latest(): a slow writer can set the head back (R01) and a crash can leave it
  // unwritten (R02), so the search goes forward from it. Nothing is written here (V12-13).
  private async latestRevision<T>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    let revision = (await this.read(`${name}:head`, HeadSchema)) ?? 1;
    // For a record whose head is up to date, which is the usual case, asking for the next
    // revision at the same time saves a round trip.
    let [latest, next] = await Promise.all([
      this.read(`${name}:r:${String(revision)}`, schema),
      this.read(`${name}:r:${String(revision + 1)}`, schema),
    ]);
    if (latest === undefined) {
      return undefined;
    }
    while (next !== undefined) {
      revision += 1;
      latest = next;
      next = await this.read(`${name}:r:${String(revision + 1)}`, schema);
    }
    return latest;
  }

  // write order: a new record is logged before it is written, so that a record that
  // exists is always in its list. The size is checked first, so that a record that cannot be
  // stored leaves no log entry.
  private async appendRevision<T extends { id: string; revision: number }>(name: string, next: T, logOfNewRecord: IdLog | undefined): Promise<T> {
    assertFitsInOneValue(next);
    if (logOfNewRecord !== undefined) {
      await this.logOnce(logOfNewRecord, next.id);
    }
    if (!(await this.writeOnce(`${name}:r:${String(next.revision)}`, next))) {
      throw new ConcurrencyError(`${name} got revision ${String(next.revision)} from another writer`);
    }
    await this.set(`${this.prefix}${name}:head`, next.revision);
    return next;
  }

  // An id that is in the log already takes no second slot, so an import that fails after
  // this step can be repeated. The limit counts the other ids that have a record, also when this
  // id is in the log, because a slot that a failed import left is no place in the list.
  private async logOnce(log: IdLog, id: string): Promise<void> {
    const logged = await this.readLog(log.name, LoggedIdSchema);
    const otherIds = [...new Set(logged)].filter((loggedId) => loggedId !== id);
    const haveRecord = await Promise.all(otherIds.map((otherId) => this.exists(log.recordName(otherId))));
    assertBelowLimit(haveRecord.filter((hasRecord) => hasRecord).length, log.maxRecords);
    if (!logged.includes(id)) {
      await this.appendAt(log.name, logged.length + 1, id, SLOTS_FOR_EACH_RECORD * log.maxRecords);
    }
  }

  // A list gives an id once, also when two requests logged it at the same
  // time (R07b), and leaves out an id whose record was never written.
  private async recordsLoggedIn<T>(log: IdLog, recordOf: (id: string) => Promise<T | undefined>): Promise<T[]> {
    const ids = [...new Set(await this.readLog(log.name, LoggedIdSchema))];
    const records = await Promise.all(ids.map(recordOf));
    return records.filter((record) => record !== undefined);
  }

  // The head of a log says how long the log was when its last writer finished. Reading one slot
  // more shows that the log ends there, and when that slot is taken the head was behind and the
  // search goes on. At most ten slots at a time.
  private async readLog<T>(log: string, schema: z.ZodType<T>): Promise<T[]> {
    const entries: T[] = [];
    let readUpTo = ((await this.read(`${log}:head`, HeadSchema)) ?? 0) + 1;
    for (;;) {
      const firstSlot = entries.length + 1;
      const slotCount = Math.min(SLOT_READS_AT_ONCE, readUpTo - entries.length);
      const slots = await Promise.all(
        Array.from({ length: slotCount }, (_, offset) => this.read(`${log}:${String(firstSlot + offset)}`, schema)),
      );
      for (const entry of slots) {
        if (entry === undefined) {
          return entries;
        }
        entries.push(entry);
      }
      if (entries.length === readUpTo) {
        readUpTo += SLOT_READS_AT_ONCE;
      }
    }
  }

  // For an append that needs the end of a log and not its entries.
  private async endOf(log: string): Promise<number> {
    let end = (await this.read(`${log}:head`, HeadSchema)) ?? 0;
    while (await this.exists(`${log}:${String(end + 1)}`)) {
      end += 1;
    }
    return end;
  }

  // appendToLog: two writers that reach for the same slot both keep their entry,
  // because the one that comes second goes to the next slot.
  private async appendAt(log: string, firstSlot: number, entry: unknown, maxSlots: number): Promise<void> {
    for (let slot = firstSlot; slot <= firstSlot + TRIES_AFTER_A_TAKEN_SLOT; slot += 1) {
      assertBelowLimit(slot - 1, maxSlots);
      if (await this.writeOnce(`${log}:${String(slot)}`, entry)) {
        await this.set(`${this.prefix}${log}:head`, slot);
        return;
      }
    }
    throw new ConcurrencyError(`${log} was appended to by other writers at every try`);
  }

  private async exists(name: string): Promise<boolean> {
    return (await this.stored(this.prefix + name)) !== undefined;
  }

  private async read<T>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    return (await this.exists(name)) ? this.readExisting(name, schema) : undefined;
  }

  // A schema gives an artifact resource back as it is, so the value is copied first: what the
  // caller gets is then never what this request keeps.
  private async readExisting<T>(name: string, schema: z.ZodType<T>): Promise<T> {
    const key = this.prefix + name;
    return parseStored(key, structuredClone(await this.stored(key)), schema);
  }

  private async stored(key: string): Promise<unknown> {
    if (!this.seen.has(key)) {
      const value = await this.kv.get(key);
      if (value === undefined) {
        return undefined;
      }
      this.seen.set(key, value);
    }
    return this.seen.get(key);
  }

  // A key that exists is the sign that another writer came first. What that means is for the
  // caller to say.
  private async writeOnce(name: string, value: unknown): Promise<boolean> {
    try {
      await this.set(this.prefix + name, value, { failIfExists: true });
      return true;
    } catch (error) {
      if (error instanceof KeyExistsError) {
        return false;
      }
      throw error;
    }
  }

  // The size is checked before every write.
  private async set(key: string, value: unknown, opts?: { failIfExists: boolean }): Promise<void> {
    assertFitsInOneValue(value);
    await this.kv.set(key, value, opts);
    this.seen.set(key, structuredClone(value));
  }
}

// A project whose generation key was never written is in the generation "initial", and
// opening writes nothing, so two first requests at the same time work on the same data (R06).
// The generation is read once, here.
export async function openKvsRepository(kv: KvLike, projectId: string, newGeneration: () => string): Promise<KvsRepository> {
  const key = generationKeyOf(projectId);
  const stored = await kv.get(key);
  const generation = stored === undefined ? INITIAL_GENERATION : parseStored(key, stored, GenerationSchema);
  return new KvsRepository(kv, projectId, generation, newGeneration);
}
