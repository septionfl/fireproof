import { z } from "zod";

import {
  ConcurrencyError,
  KEYS,
  LIMITS,
  LIMIT_REACHED,
  LimitError,
  RepositoryError,
  UnstorableValueError,
  assertBelowLimit,
  assertFitsInOneValue,
  assertHistoryFits,
  assertSameAssessment,
  assertSameContent,
  firstWriteOf,
  nextRevision,
  storedFormOf,
  type Repository,
} from "../app/repository";
import {
  ArtifactRevisionSchema,
  AssessmentSchema,
  CheckRunSchema,
  EvidenceRecordSchema,
  FindingSchema,
  SpecSnapshotSchema,
  type ArtifactRevision,
  type Assessment,
  type CheckRun,
  type EvidenceRecord,
  type Finding,
} from "../app/types";
import type { SpecSnapshot } from "../engine/types";
import { KeyExistsError, type KvLike } from "./kv-types";

// The key is the whole KVS key, prefix included, because that is where the value has to be looked
// at. The value can be anything, so it stays out of the message and out of the error log.

export class StoredValueError extends RepositoryError {
  constructor(key: string) {
    super(key, `The value stored under ${key} is not one that this version of the app writes.`);
    this.name = "StoredValueError";
  }
}

// KVS itself failed. Its error says nothing of the key that the call was for, so it
// is kept as the cause of an error that does, and the resolver maps that one like any other error
// without a mapping of its own. The key is the whole KVS key, as for a
// StoredValueError.
export class StorageError extends RepositoryError {
  constructor(key: string, cause: unknown) {
    super(key, `KVS failed at ${key}.`);
    this.name = "StorageError";
    this.cause = cause;
  }
}

async function getFromKvs(kv: KvLike, key: string): Promise<unknown> {
  try {
    return await kv.get(key);
  } catch (error) {
    throw new StorageError(key, error);
  }
}

// A key that exists is no failure of KVS: it is how a writer learns that another one came first.
async function setInKvs(kv: KvLike, key: string, value: unknown, opts?: { failIfExists: boolean }): Promise<void> {
  try {
    await kv.set(key, value, opts);
  } catch (error) {
    if (error instanceof KeyExistsError) {
      throw error;
    }
    throw new StorageError(key, error);
  }
}

// KVS is outside the app, so a value that is read from it passes its schema
// before the app uses it. The schemas of the records are in src/app/types.ts,
// because both repositories must check with them what they are given to store.
const LoggedIdSchema = z.string();
const HeadSchema = z.int().positive();

function parseStored<T>(key: string, stored: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(stored);
  if (!parsed.success) {
    throw new StoredValueError(key);
  }
  return parsed.data;
}

// A project whose generation key was never written is in this generation.
const INITIAL_GENERATION = "initial";
// A reset writes 128 random bits, which are 32 hexadecimal digits, in lower case as
// randomBytes(16).toString("hex") gives them. Nothing else is a
// generation, so a key that holds anything else was not written by a reset.
const RESET_GENERATION = /^[0-9a-f]{32}$/;
const GenerationSchema = z.union([z.literal(INITIAL_GENERATION), z.string().regex(RESET_GENERATION)]);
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

// A record, the name of the key it is stored under, and what makes a stored value the record of
// that key. A value that passes its schema can still be the record
// of another key, and an update that took its revision number from such a record would write
// past a gap that no reader crosses.
type RecordKey<T> = { name: string; schema: z.ZodType<T>; isRecordOfKey: (stored: T) => boolean };

function specAt(hash: string): RecordKey<SpecSnapshot> {
  return { name: KEYS.spec(hash), schema: SpecSnapshotSchema, isRecordOfKey: (spec) => spec.hash === hash };
}

function artifactAt(hash: string): RecordKey<ArtifactRevision> {
  return { name: KEYS.artifact(hash), schema: ArtifactRevisionSchema, isRecordOfKey: (artifact) => artifact.hash === hash };
}

function evidenceAt(id: string): RecordKey<EvidenceRecord> {
  return { name: KEYS.evidence(id), schema: EvidenceRecordSchema, isRecordOfKey: (record) => record.id === id };
}

function assessmentAt(id: string, revision: number): RecordKey<Assessment> {
  return {
    name: `${KEYS.assessment(id)}:r:${String(revision)}`,
    schema: AssessmentSchema,
    isRecordOfKey: (assessment) => assessment.id === id && assessment.revision === revision,
  };
}

function findingAt(id: string, revision: number): RecordKey<Finding> {
  return {
    name: `${KEYS.finding(id)}:r:${String(revision)}`,
    schema: FindingSchema,
    isRecordOfKey: (finding) => finding.id === id && finding.revision === revision,
  };
}

// A log of the ids of the records in one list, and the records that the ids stand for. An id is
// logged before its record is written, so an id can be there without a record.
// An id can also be there with a record of another list, when two
// requests created one id for two lists at the same time and this list's request lost. belongs
// tells such a record apart, and it is left out like an id without a record: of the list, and of
// the count subject to the limit.
type IdLog<T> = {
  name: string;
  maxRecords: number;
  // The record as it was first written. It is there as soon as the id has a record at all.
  firstOf: (id: string) => Promise<T | undefined>;
  latestOf: (id: string) => Promise<T | undefined>;
  belongs: (record: T) => boolean;
};

// The records of one generation of a project. Plan refinement 40: records, revisions and log slots
// are written once, each under a key of its own, and nothing is written over or deleted. Only a
// head is written again, and a head is a hint.
// The prefix never changes. An operation that has begun therefore writes every key into the
// generation it began in, also when the repository is reset before the operation has finished.

class GenerationRecords implements Omit<Repository, "reset" | "assertGenerationIsActive"> {
  private readonly kv: KvLike;
  private readonly prefix: string;
  // What this request has read or written in this generation, by key. A key that was absent
  // is not kept, because another request can write it. A head that is kept can be behind, as a
  // head can be anyway.
  private readonly seen = new Map<string, unknown>();
  // The reads of a key that KVS has not answered yet. A second
  // reader of the key waits for the same answer.
  private readonly readsUnderWay = new Map<string, Promise<unknown>>();

  constructor(kv: KvLike, prefix: string) {
    this.kv = kv;
    this.prefix = prefix;
  }

  getSpec(hash: string): Promise<SpecSnapshot | undefined> {
    return this.readRecord(specAt(hash));
  }

  putSpec(spec: SpecSnapshot): Promise<void> {
    return this.putUnderHash(specAt(spec.hash), spec);
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return this.readRecord(artifactAt(hash));
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return this.putUnderHash(artifactAt(artifact.hash), artifact);
  }

  async putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    const at = evidenceAt(record.id);
    const put = storedFormOf(at.name, record, at.schema);
    const stored = await this.readRecord(at);
    if (stored !== undefined) {
      return firstWriteOf(stored, put);
    }
    assertFitsInOneValue(at.name, put);
    await this.logOnce(this.evidenceLogOf(put.assessmentId, put.artifactName), put.id);
    if (await this.writeOnce(at.name, put)) {
      return put;
    }
    // Another request wrote this id after the read above.
    return firstWriteOf(await this.readExistingRecord(at), put);
  }

  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]> {
    return this.recordsListedIn(this.evidenceLogOf(assessmentId, artifactName));
  }

  getAssessment(id: string): Promise<Assessment | undefined> {
    return this.latestRevision(KEYS.assessment(id), (revision) => assessmentAt(id, revision));
  }

  listAssessments(): Promise<Assessment[]> {
    return this.recordsListedIn(this.assessmentLog());
  }

  async putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment> {
    const name = KEYS.assessment(assessment.id);
    const revision = nextRevision(name, await this.getAssessment(assessment.id), expectedRevision);
    const next = storedFormOf(name, { ...assessment, revision }, AssessmentSchema);
    return this.appendRevision(name, next, expectedRevision === null ? this.assessmentLog() : undefined);
  }

  getFinding(id: string): Promise<Finding | undefined> {
    return this.latestRevision(KEYS.finding(id), (revision) => findingAt(id, revision));
  }

  listFindings(assessmentId: string): Promise<Finding[]> {
    return this.recordsListedIn(this.findingLogOf(assessmentId));
  }

  async putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding> {
    assertHistoryFits(finding);
    const name = KEYS.finding(finding.id);
    const latest = await this.getFinding(finding.id);
    const revision = nextRevision(name, latest, expectedRevision);
    assertSameAssessment(latest, finding);
    const next = storedFormOf(name, { ...finding, revision }, FindingSchema);
    return this.appendRevision(name, next, expectedRevision === null ? this.findingLogOf(finding.assessmentId) : undefined);
  }

  // The run itself is in the slot, and a finding has at most 200 of them. A run has no id,
  // so nothing can show that it is in the log already: every append takes a slot, also when the
  // slot that it lost holds an equal run.
  async appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    const log = KEYS.checkRunLog(findingId);
    const put = storedFormOf(log, run, CheckRunSchema);
    assertFitsInOneValue(log, put);
    await this.appendAt(log, (await this.endOf(log)) + 1, LIMITS.maxCheckRunsPerFinding, put, () => Promise.resolve(false));
  }

  listCheckRuns(findingId: string): Promise<CheckRun[]> {
    return this.readLog(KEYS.checkRunLog(findingId), CheckRunSchema);
  }

  assertRoomForAssessment(id: string): Promise<void> {
    return this.assertRoomFor(this.assessmentLog(), [id]);
  }

  assertRoomForEvidence(assessmentId: string, artifactName: string, ids: string[]): Promise<void> {
    return this.assertRoomFor(this.evidenceLogOf(assessmentId, artifactName), ids);
  }

  private assessmentLog(): IdLog<Assessment> {
    return {
      name: KEYS.assessmentLog,
      maxRecords: LIMITS.maxAssessments,
      firstOf: (id) => this.readRecord(assessmentAt(id, 1)),
      latestOf: (id) => this.getAssessment(id),
      belongs: () => true,
    };
  }

  // The import writes one finding for each mapping, so an assessment has at most as
  // many findings as a bundle has mappings.
  private findingLogOf(assessmentId: string): IdLog<Finding> {
    return {
      name: KEYS.findingLog(assessmentId),
      maxRecords: LIMITS.maxMappingsPerBundle,
      firstOf: (id) => this.readRecord(findingAt(id, 1)),
      latestOf: (id) => this.getFinding(id),
      belongs: (finding) => finding.assessmentId === assessmentId,
    };
  }

  private evidenceLogOf(assessmentId: string, artifactName: string): IdLog<EvidenceRecord> {
    const recordOf = (id: string): Promise<EvidenceRecord | undefined> => this.readRecord(evidenceAt(id));
    return {
      name: KEYS.evidenceLog(assessmentId, artifactName),
      maxRecords: LIMITS.maxEvidencePerArtifact,
      firstOf: recordOf,
      latestOf: recordOf,
      belongs: (record) => record.assessmentId === assessmentId && record.artifactName === artifactName,
    };
  }

  // key table: the first write under a hash stays. A later put of the same content
  // changes nothing, and other content under the same hash is refused (the content that was
  // stored first is the one in use).
  private async putUnderHash<T>(at: RecordKey<T>, record: T): Promise<void> {
    const put = storedFormOf(at.name, record, at.schema);
    if (!(await this.writeOnce(at.name, put))) {
      assertSameContent(at.name, await this.readExistingRecord(at), put);
    }
  }

  // latest(): a slow writer can set the head back (R01) and a crash can leave it
  // unwritten (R02), so the search goes forward from it. Nothing is written here (V12-13).
  private async latestRevision<T>(record: string, at: (revision: number) => RecordKey<T>): Promise<T | undefined> {
    let revision = (await this.read(`${record}:head`, HeadSchema)) ?? 1;
    // For a record whose head is up to date, which is the usual case, asking for the next
    // revision at the same time saves a round trip.
    let [latest, next] = await Promise.all([this.readRecord(at(revision)), this.readRecord(at(revision + 1))]);
    if (latest === undefined) {
      return undefined;
    }
    while (next !== undefined) {
      revision += 1;
      latest = next;
      next = await this.readRecord(at(revision + 1));
    }
    return latest;
  }

  // write order: a new record is logged before it is written, so that a record that
  // exists is always in its list. The size is checked first, so that a record that cannot be
  // stored leaves no log entry.
  private async appendRevision<T extends { id: string; revision: number }>(name: string, next: T, logOfNewRecord: IdLog<T> | undefined): Promise<T> {
    assertFitsInOneValue(name, next);
    if (logOfNewRecord !== undefined) {
      await this.logOnce(logOfNewRecord, next.id);
    }
    if (!(await this.writeOnce(`${name}:r:${String(next.revision)}`, next))) {
      throw new ConcurrencyError(name, `${name} got revision ${String(next.revision)} from another writer`);
    }
    await this.set(`${name}:head`, next.revision);
    return next;
  }

  // An id that is in the log already takes no second slot, so an import that fails after
  // this step can be repeated. The limit counts the other ids whose record is in the list, also
  // when this id is in the log, because a slot that a failed import left is no place in the list.
  private async logOnce<T>(log: IdLog<T>, id: string): Promise<void> {
    const logged = await this.readLog(log.name, LoggedIdSchema);
    const otherIds = [...new Set(logged)].filter((loggedId) => loggedId !== id);
    const firstRecords = await Promise.all(otherIds.map((otherId) => log.firstOf(otherId)));
    const listed = firstRecords.filter((record) => record !== undefined).filter((record) => log.belongs(record));
    assertBelowLimit(log.name, listed.length, log.maxRecords);
    if (!logged.includes(id)) {
      const holdsTheId = async (slotName: string): Promise<boolean> => (await this.readExisting(slotName, LoggedIdSchema)) === id;
      await this.appendAt(log.name, logged.length + 1, SLOTS_FOR_EACH_RECORD * log.maxRecords, id, holdsTheId);
    }
  }

  // what logOnce and appendAt would refuse, asked before anything is written. A record
  // that the list has needs neither a place nor a slot, and an id that a failed write left in the
  // log needs a place and no slot. The slots are counted as they are, taken by whatever id.
  private async assertRoomFor<T>(log: IdLog<T>, ids: string[]): Promise<void> {
    const slots = await this.readLog(log.name, LoggedIdSchema);
    const logged = await Promise.all([...new Set(slots)].map(async (id) => ({ id, first: await log.firstOf(id) })));
    const listed = new Set(logged.filter(({ first }) => first !== undefined && log.belongs(first)).map(({ id }) => id));
    const created = [...new Set(ids)].filter((id) => !listed.has(id));
    const slotsNeeded = created.filter((id) => !slots.includes(id)).length;
    if (listed.size + created.length > log.maxRecords || slots.length + slotsNeeded > SLOTS_FOR_EACH_RECORD * log.maxRecords) {
      throw new LimitError(log.name, LIMIT_REACHED);
    }
  }

  // A list gives an id once, also when the id is in two slots (R07b), and
  // leaves out an id whose record was never written or belongs to another list.
  private async recordsListedIn<T>(log: IdLog<T>): Promise<T[]> {
    const ids = [...new Set(await this.readLog(log.name, LoggedIdSchema))];
    const latestRecords = await Promise.all(ids.map((id) => log.latestOf(id)));
    return latestRecords.filter((record) => record !== undefined).filter((record) => log.belongs(record));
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

  // For an append that needs the end of a log and not its entries. One slot after the head shows
  // that the head is right, which is the usual case. When that slot is taken the head was behind,
  // and the search goes on ten slots at a time, as readLog reads.

  private async endOf(log: string): Promise<number> {
    let end = (await this.read(`${log}:head`, HeadSchema)) ?? 0;
    let slotCount = 1;
    for (;;) {
      const firstSlot = end + 1;
      const taken = await Promise.all(Array.from({ length: slotCount }, (_, offset) => this.exists(`${log}:${String(firstSlot + offset)}`)));
      const freeAt = taken.indexOf(false);
      if (freeAt >= 0) {
        return end + freeAt;
      }
      end += slotCount;
      slotCount = SLOT_READS_AT_ONCE;
    }
  }

  // appendToLog: two writers that reach for the same slot both keep their entry,
  // because the one that comes second goes to the next slot. When
  // the slot that was lost holds the entry already, another request is logging the same id. The
  // id is in the log then, and no other slot is taken, also when none is left.
  private async appendAt(
    log: string,
    firstSlot: number,
    maxSlots: number,
    entry: unknown,
    holdsTheEntry: (slotName: string) => Promise<boolean>,
  ): Promise<void> {
    for (let slot = firstSlot; slot <= firstSlot + TRIES_AFTER_A_TAKEN_SLOT; slot += 1) {
      assertBelowLimit(log, slot - 1, maxSlots);
      const slotName = `${log}:${String(slot)}`;
      if (await this.writeOnce(slotName, entry)) {
        await this.set(`${log}:head`, slot);
        return;
      }
      if (await holdsTheEntry(slotName)) {
        return;
      }
    }
    throw new ConcurrencyError(log, `${log} was appended to by other writers at every try`);
  }

  private async exists(name: string): Promise<boolean> {
    return (await this.stored(this.prefix + name)) !== undefined;
  }

  private async readRecord<T>(at: RecordKey<T>): Promise<T | undefined> {
    return (await this.exists(at.name)) ? this.readExistingRecord(at) : undefined;
  }

  private async readExistingRecord<T>(at: RecordKey<T>): Promise<T> {
    const stored = await this.readExisting(at.name, at.schema);
    if (!at.isRecordOfKey(stored)) {
      throw new StoredValueError(this.prefix + at.name);
    }
    return stored;
  }

  // For a head and for a log slot, whose value says nothing about its key.
  private async read<T>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    return (await this.exists(name)) ? this.readExisting(name, schema) : undefined;
  }

  // A schema gives an artifact resource back as it is, so the value is copied first: what the
  // caller gets is then never what this request keeps.
  private async readExisting<T>(name: string, schema: z.ZodType<T>): Promise<T> {
    const key = this.prefix + name;
    return parseStored(key, structuredClone(await this.stored(key)), schema);
  }

  private stored(key: string): Promise<unknown> {
    if (this.seen.has(key)) {
      return Promise.resolve(this.seen.get(key));
    }
    const underWay = this.readsUnderWay.get(key);
    if (underWay !== undefined) {
      return underWay;
    }
    const read = this.readFromKvs(key).finally(() => {
      this.readsUnderWay.delete(key);
    });
    this.readsUnderWay.set(key, read);
    return read;
  }

  // What this request wrote while KVS was answering is the later value, so it is not replaced.
  private async readFromKvs(key: string): Promise<unknown> {
    const value = await getFromKvs(this.kv, key);
    if (value !== undefined && !this.seen.has(key)) {
      this.seen.set(key, value);
    }
    return this.seen.get(key);
  }

  // A key that exists is the sign that another writer came first. What that means is for the
  // caller to say.
  private async writeOnce(name: string, value: unknown): Promise<boolean> {
    try {
      await this.set(name, value, { failIfExists: true });
      return true;
    } catch (error) {
      if (error instanceof KeyExistsError) {
        return false;
      }
      throw error;
    }
  }

  // The size is checked before every write.
  private async set(name: string, value: unknown, opts?: { failIfExists: boolean }): Promise<void> {
    assertFitsInOneValue(name, value);
    const key = this.prefix + name;
    await setInKvs(this.kv, key, value, opts);
    this.seen.set(key, structuredClone(value));
  }
}

// The id of a new generation comes from the caller, which draws 128 random bits.
// An id that openKvsRepository would not read
// back would lock the project out of its data. An id that passes is 32 characters, which is
// within the size limit of a value.
async function writeNewGeneration(kv: KvLike, projectId: string, newGeneration: () => string): Promise<string> {
  const key = generationKeyOf(projectId);
  const generation = newGeneration();
  if (!RESET_GENERATION.test(generation)) {
    throw new UnstorableValueError(key, `${key} would get an id that is not 32 hexadecimal digits in lower case`);
  }
  await setInKvs(kv, key, generation);
  return generation;
}

// A project whose generation key was never written is in the generation "initial".
async function activeGenerationOf(kv: KvLike, projectId: string): Promise<string> {
  const key = generationKeyOf(projectId);
  const stored = await getFromKvs(kv, key);
  return stored === undefined ? INITIAL_GENERATION : parseStored(key, stored, GenerationSchema);
}

// What a request wrote counts when the generation that it wrote into is still the
// one of the project. The key is read again each time, so the answer is as late as the call.
async function assertGenerationIs(kv: KvLike, projectId: string, generation: string): Promise<void> {
  if ((await activeGenerationOf(kv, projectId)) !== generation) {
    const key = generationKeyOf(projectId);
    throw new ConcurrencyError(key, `${key} names another generation than the one that this request wrote into`);
  }
}

// A reset that does not read the old generation. It works when the generation key
// holds a value that openKvsRepository refuses, which a reset through an open repository could
// never reach. The old records stay where they are, under a prefix that no later request reads.
// A reset is a write operation too, and the generation that it is bound to is the
// one that it wrote, so the key is read once the write is done.
export async function resetKvsRepository(kv: KvLike, projectId: string, newGeneration: () => string): Promise<void> {
  const generation = await writeNewGeneration(kv, projectId, newGeneration);
  await assertGenerationIs(kv, projectId, generation);
}

// Plan refinement 39: a request works in the generation that was active when it began, also when
// another request resets in the meantime (R04). After its own reset it works in the new one.
export class KvsRepository implements Repository {
  private readonly kv: KvLike;
  private readonly projectId: string;
  private readonly newGeneration: () => string;
  private generation: string;
  private records: GenerationRecords;

  constructor(kv: KvLike, projectId: string, generation: string, newGeneration: () => string) {
    this.kv = kv;
    this.projectId = projectId;
    this.newGeneration = newGeneration;
    this.generation = generation;
    this.records = new GenerationRecords(kv, prefixOf(projectId, generation));
  }

  getSpec(hash: string): Promise<SpecSnapshot | undefined> {
    return this.records.getSpec(hash);
  }

  putSpec(spec: SpecSnapshot): Promise<void> {
    return this.records.putSpec(spec);
  }

  getArtifact(hash: string): Promise<ArtifactRevision | undefined> {
    return this.records.getArtifact(hash);
  }

  putArtifact(artifact: ArtifactRevision): Promise<void> {
    return this.records.putArtifact(artifact);
  }

  putEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    return this.records.putEvidence(record);
  }

  listEvidence(assessmentId: string, artifactName: string): Promise<EvidenceRecord[]> {
    return this.records.listEvidence(assessmentId, artifactName);
  }

  getAssessment(id: string): Promise<Assessment | undefined> {
    return this.records.getAssessment(id);
  }

  listAssessments(): Promise<Assessment[]> {
    return this.records.listAssessments();
  }

  putAssessment(assessment: Assessment, expectedRevision: number | null): Promise<Assessment> {
    return this.records.putAssessment(assessment, expectedRevision);
  }

  getFinding(id: string): Promise<Finding | undefined> {
    return this.records.getFinding(id);
  }

  listFindings(assessmentId: string): Promise<Finding[]> {
    return this.records.listFindings(assessmentId);
  }

  putFinding(finding: Finding, expectedRevision: number | null): Promise<Finding> {
    return this.records.putFinding(finding, expectedRevision);
  }

  appendCheckRun(findingId: string, run: CheckRun): Promise<void> {
    return this.records.appendCheckRun(findingId, run);
  }

  listCheckRuns(findingId: string): Promise<CheckRun[]> {
    return this.records.listCheckRuns(findingId);
  }

  assertRoomForAssessment(id: string): Promise<void> {
    return this.records.assertRoomForAssessment(id);
  }

  assertRoomForEvidence(assessmentId: string, artifactName: string, ids: string[]): Promise<void> {
    return this.records.assertRoomForEvidence(assessmentId, artifactName, ids);
  }

  // An operation that is under way stays with the records of the old generation, and the next one
  // starts in the new generation.
  async reset(): Promise<void> {
    this.generation = await writeNewGeneration(this.kv, this.projectId, this.newGeneration);
    this.records = new GenerationRecords(this.kv, prefixOf(this.projectId, this.generation));
  }

  assertGenerationIsActive(): Promise<void> {
    return assertGenerationIs(this.kv, this.projectId, this.generation);
  }
}

// A project whose generation key was never written is in the generation "initial", and
// opening writes nothing, so two first requests at the same time work on the same data (R06).
// The generation is read once, here.
export async function openKvsRepository(kv: KvLike, projectId: string, newGeneration: () => string): Promise<KvsRepository> {
  return new KvsRepository(kv, projectId, await activeGenerationOf(kv, projectId), newGeneration);
}
