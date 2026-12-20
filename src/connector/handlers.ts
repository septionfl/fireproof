import type { types } from "@forge/teamwork-graph";
import { z } from "zod";

import { COULD_NOT_COMPLETE } from "../resolvers/handlers";
import {
  ConnectionGone,
  countsAgainst,
  ensureStillConnected,
  everyTombstoneOf,
  isDeletedAmong,
  isDeletedSinceItsCreated,
  liveConnection,
  storedRecord,
  TaskNotKnown,
  UUID,
  writeTombstone,
  type Connection,
  type Created,
  type StoredRecord,
} from "./connection";
import { knownNameOf } from "./error-name";
import { connectionKey, digestOf, forEachKey, runSequenceKey, scanKey, sequenceShardKeysOfVersion5, taskKey } from "./keys";
import { SyncInProgress, withLease, type LeaseDeps } from "./lease";
import type { ConnectorKv, GraphPort } from "./ports";
import { retriedReads, type Pause } from "./retried-reads";
import { SiteUrlUnavailable, textOf } from "./site-url";
import { ConnectorStateUnreadable, storedAs } from "./stored";
import { EveryDocumentRejected, GraphRefused, refusalOf, SyncFailed, syncFindings, type GraphOperation, type SyncCounts, type SyncDeps } from "./sync";

export type ConnectorDeps = SyncDeps & {
  graph: GraphPort;
  kv: ConnectorKv;
  newTaskId: () => string;
  newGeneration: () => string;
  newLeaseOwner: () => string;
  newTombstoneId: () => string;
  pause: Pause;
  log: (line: ConnectorLogLine) => void;
};

type HandlerName = "onConnectionChange" | "taskRunner";

// Reads that are tried again after a failure (retried-reads.ts).
type Reads = Pick<ConnectorKv, "get">;

// step marks a failure beside the sync: the release of the lease, or the last check of the marker
// before a retryable failure. Neither changes what the run reports. The counts are what an
// unfinished sync had counted so far.
type Failure = Partial<SyncCounts> & { error: string; key?: string; operation?: GraphOperation; status?: number; gateway?: string; jira?: string; step?: "releaseLease" | "checkMarkerAgain" };

// The log describes an id that was not taken by its shape, never by its value. other: a character
// that is no letter, digit, dot, underscore, hyphen, colon or slash.
type ShapeOfAnId = { type: string; length?: number; colon?: boolean; slash?: boolean; other?: boolean };

// Lets the log say why a request was not taken without quoting it. fields: those that failed.
// topLevelFields: the known names among the fields that came. fieldsNotNamed: how many others came.
type NotUnderstood = { error: "RequestNotUnderstood"; fields: string[]; request: string; topLevelFields: string[]; fieldsNotNamed?: number; connectionId: ShapeOfAnId };

// A sync is logged as counts and a failure as an error name. No line holds a document, a request,
// or a text that Teamwork Graph, the gateway or Jira answered with.
export type ConnectorLogLine =
  | ({ handler: HandlerName } & SyncCounts)
  | ({ handler: HandlerName } & Failure)
  | ({ handler: HandlerName } & NotUnderstood)
  | { handler: "siteUrl"; error: "GatewayGaveNoSite"; gateway: string };

export type ConnectorAnswer = { success: boolean; message?: string };

// The text for a failure without a text of its own.
const FAILED: ConnectorAnswer = { success: false, message: COULD_NOT_COMPLETE };

// A typed literal instead of the SDK constant: this module loads without the Forge runtime, and the
// type still refuses a value that the SDK does not have.
const FULL_INGESTION: types.ForgeTaskType = "entity_ingestion_full";
// The spec asks for 5 minutes. When a run comes is up to the platform.
const REQUESTED_INTERVAL: types.ScheduleInterval = { value: 5, timeUnit: "minutes" };

// A lone surrogate is hashed as U+FFFD, so two ids that differ only there would share every key.
// isWellFormed is not in the ES2022 library. In Unicode mode a pair is one character, so this finds
// only lone surrogates.
const SURROGATE_WITHOUT_ITS_PAIR = /\p{Surrogate}/u;

function isWellFormedText(text: string): boolean {
  return !SURROGATE_WITHOUT_ITS_PAIR.test(text);
}

// The SDK takes any text that is not blank as a connection id (validateRequiredString) and sends it
// in a header. Keys hold only its digest, so only its length is limited.
const ConnectionIdSchema = z.string().max(1024).regex(/\S/).refine(isWellFormedText);
// Scan and execution ids have no documented form. They are never put in a key as they are, and go
// back unchanged.
const ID_OF_THE_PLATFORM = z.string().min(1).max(512);

// Not strict: Forge sends more fields than the connector reads, and may add more. Only these are
// read, each against its own pattern.
const ConnectionChangeSchema = z.object({
  action: z.enum(["CREATED", "UPDATED", "DELETED"]),
  connectionId: ConnectionIdSchema,
});

const TaskRunSchema = z.object({
  connectionId: ConnectionIdSchema,
  taskId: z.string().regex(UUID),
  scanId: ID_OF_THE_PLATFORM.refine(isWellFormedText),
  taskExecutionId: ID_OF_THE_PLATFORM,
});

type TaskRun = z.infer<typeof TaskRunSchema>;

// The TaskInfo names its connection by digest, as the keys do.
const TaskInfoSchema = z.strictObject({ taskId: z.string(), connection: z.string(), taskType: z.literal(FULL_INGESTION) });

// A zod message can quote the value, so the log gets only the names of the fields that failed.
function fieldsOf(error: z.ZodError): string[] {
  return [...new Set(error.issues.flatMap((issue) => (typeof issue.path[0] === "string" ? [issue.path[0]] : [])))];
}

function kindOf(value: unknown): string {
  if (value === null) {
    return "null";
  }
  return Array.isArray(value) ? "array" : typeof value;
}

const OTHER_CHARACTER = /[^A-Za-z0-9._:/-]/;

function shapeOfAnId(id: unknown): ShapeOfAnId {
  return typeof id === "string" ? { type: "string", length: id.length, colon: id.includes(":"), slash: id.includes("/"), other: OTHER_CHARACTER.test(id) } : { type: kindOf(id) };
}

const FieldsOfARequestSchema = z.record(z.string(), z.unknown());
// A field name comes from the caller and can be a value too. The log names only the fields that
// Forge sends for a change or a run, and payload, under which a wrongly nested request comes. Every
// other field is only counted.
const FIELDS_KNOWN_OF_A_REQUEST: ReadonlySet<string> = new Set([
  "action",
  "appId",
  "configProperties",
  "connectionId",
  "connectorFormFields",
  "environmentId",
  "extensionKey",
  "payload",
  "scanId",
  "taskExecutionId",
  "taskId",
]);

function notUnderstood(request: unknown, error: z.ZodError): NotUnderstood {
  const given = FieldsOfARequestSchema.safeParse(request);
  const names = given.success ? Object.keys(given.data).sort() : [];
  const named = names.filter((name) => FIELDS_KNOWN_OF_A_REQUEST.has(name));
  return {
    error: "RequestNotUnderstood",
    fields: fieldsOf(error),
    request: kindOf(request),
    topLevelFields: named,
    ...(named.length === names.length ? {} : { fieldsNotNamed: names.length - named.length }),
    connectionId: shapeOfAnId(given.success ? given.data.connectionId : undefined),
  };
}

// key is one that the connector built, so it holds digests and no id.
function failureOf(error: unknown): Failure {
  if (error instanceof SyncFailed) {
    return { ...failureOf(error.cause), ...error.counts };
  }
  const named = { error: knownNameOf(error) };
  if (error instanceof GraphRefused) {
    return { ...named, operation: error.operation, ...(error.status === undefined ? {} : { status: error.status }) };
  }
  if (error instanceof ConnectorStateUnreadable) {
    return { ...named, key: error.key };
  }
  if (error instanceof SiteUrlUnavailable) {
    return { ...named, gateway: textOf(error.gateway), jira: textOf(error.jira) };
  }
  return named;
}

// Scheduling again under the same task id updates the schedule, so a stored connection keeps its
// task id, also one of the unreleased form. The generation is always new.
async function storeTheConnection({ kv, newTaskId, newGeneration }: ConnectorDeps, connectionId: string, stored: StoredRecord | undefined, created: Created): Promise<Connection> {
  const taskId = stored?.kind === "connection" ? stored.connection.taskId : (stored?.taskId ?? newTaskId());
  const connection: Connection = { connectionId, taskId, generation: newGeneration(), ...created };
  await kv.set(connectionKey(connectionId), connection);
  return connection;
}

async function scheduleTheTask({ graph }: ConnectorDeps, { connectionId, taskId }: Connection): Promise<void> {
  const answer = await graph.scheduleOrUpdateTask({ connectionId, scheduleInterval: REQUESTED_INTERVAL, task: { taskType: FULL_INGESTION, taskId } });
  // An answer of the orchestration has no field success; error marks a failure.
  if (answer.error !== undefined) {
    throw refusalOf("scheduleOrUpdateTask", answer.originalError);
  }
}

const PAUSE_BETWEEN_LEASE_TRIES_MS = 2000;

// The function of onConnectionChange has 25 seconds (Forge invocation limits). Lease tries, and the
// tombstone write of a DELETED, end 12 seconds after the start. The longest work after that, a
// CREATED that gets the lease at its last try and clears a dead record, needs about 14 calls in a
// row; at 400 ms each, a simulated value and not a measurement, it ends by about 18 seconds.
const LEASE_TRIES_OF_A_CHANGE_END_MS = 12 * 1000;

// A run waits for the lease for a minute of the 900 seconds of its function (manifest.yml).
const LEASE_TRIES_OF_A_RUN_END_MS = 60 * 1000;

// The time of a step ran out before its first try, or before its tombstone write ended.
export class OutOfTime extends Error {
  constructor() {
    super("the time of the tries of this step is over");
    this.name = "OutOfTime";
  }
}

function ensureBefore(deps: ConnectorDeps, end: number): void {
  if (Date.parse(deps.now()) >= end) {
    throw new OutOfTime();
  }
}

// triesEnd is in ms by the clock of this function. The time is checked before every try, also the
// first and one after a pause that ended late.
async function triedWhileTheLeaseIsHeld(deps: ConnectorDeps, triesEnd: number, tryOnce: () => Promise<void>): Promise<void> {
  let heldAtATry = false;
  for (;;) {
    if (Date.parse(deps.now()) >= triesEnd) {
      throw heldAtATry ? new SyncInProgress() : new OutOfTime();
    }
    try {
      await tryOnce();
      return;
    } catch (error) {
      if (!(error instanceof SyncInProgress) || Date.parse(deps.now()) + PAUSE_BETWEEN_LEASE_TRIES_MS >= triesEnd) {
        throw error;
      }
    }
    heldAtATry = true;
    await deps.pause(PAUSE_BETWEEN_LEASE_TRIES_MS);
  }
}

// Changes take the lease that runs take, so the changes and runs of one
// connection never overlap.
async function underTheLease(deps: ConnectorDeps, connectionId: string, startedAt: number, work: () => Promise<void>): Promise<void> {
  await triedWhileTheLeaseIsHeld(deps, startedAt + LEASE_TRIES_OF_A_CHANGE_END_MS, () => withLease(leaseOf(deps, "onConnectionChange"), connectionId, work));
}

// Atlassian deletes the graph data of a deleted connection, so only the connector's own state goes.
// Scan markers are left: they hold the generation, and expire. Tombstones stay (I3, I4). The record
// goes last, so a clearing that stops early leaves a dead record, by which the next CREATED or
// DELETED clears the rest.
async function clearTheState(kv: ConnectorKv, connectionId: string, stored: StoredRecord | undefined): Promise<void> {
  if (stored !== undefined) {
    await kv.delete(taskKey(stored.kind === "connection" ? stored.connection.taskId : stored.taskId));
  }
  await forEachKey([runSequenceKey(connectionId), ...sequenceShardKeysOfVersion5(connectionId)], (key) => kv.delete(key));
  await kv.delete(connectionKey(connectionId));
}

// Written before the task is scheduled, because the task runner reads it.
async function writeTheTaskInfo(kv: ConnectorKv, { connectionId, taskId }: Connection): Promise<void> {
  await kv.set(taskKey(taskId), { taskId, connection: digestOf(connectionId), taskType: FULL_INGESTION });
}

// Two CREATED can get the lease in another order than they began. The older one keeps the newer
// connection as it is, and only makes sure that its TaskInfo and schedule exist. A schedule cannot
// be read, so it is asked for again under the same task id, which updates it.
async function keepTheNewerConnection(deps: ConnectorDeps, connection: Connection): Promise<void> {
  if (!(await isTaskOfTheConnection(deps.kv, connection))) {
    await writeTheTaskInfo(deps.kv, connection);
  }
  await scheduleTheTask(deps, connection);
}

// CREATED decides under the lease before it writes anything, so it has nothing to undo. A tombstone
// that counts against it fails it, and a dead record that a DELETED left is cleared first.
// createdAt is the start of the function, in ms by its clock.
async function connect(deps: ConnectorDeps, connectionId: string, createdAt: number): Promise<void> {
  await underTheLease(deps, connectionId, createdAt, async () => {
    const tombstones = await everyTombstoneOf(deps.kv, connectionId);
    if (tombstones.some((tombstone) => countsAgainst(tombstone, createdAt))) {
      throw new ConnectionGone();
    }
    let stored = await storedRecord(deps.kv, connectionId);
    if (stored !== undefined && (await isDeletedAmong(deps.kv, connectionId, stored, tombstones))) {
      await clearTheState(deps.kv, connectionId, stored);
      stored = undefined;
    }
    if (stored?.kind === "connection" && "createdAt" in stored.connection && stored.connection.createdAt > createdAt) {
      await keepTheNewerConnection(deps, stored.connection);
      return;
    }
    const connection = await storeTheConnection(deps, connectionId, stored, { createdAt, tombstonesSeen: tombstones.length });
    await writeTheTaskInfo(deps.kv, connection);
    await scheduleTheTask(deps, connection);
  });
}

// UPDATED writes nothing, so one that runs after a DELETED cannot bring the connection back. It
// schedules no dead connection, and no task without a TaskInfo: every run of that would fail.
async function scheduleAgain(deps: ConnectorDeps, connectionId: string, startedAt: number): Promise<void> {
  await underTheLease(deps, connectionId, startedAt, async () => {
    const connection = await liveConnection(deps.kv, connectionId);
    if (connection === undefined) {
      throw new ConnectionGone();
    }
    if (!(await isTaskOfTheConnection(deps.kv, { taskId: connection.taskId, connectionId }))) {
      throw new TaskNotKnown();
    }
    await scheduleTheTask(deps, connection);
  });
}

// DELETED writes its tombstone first, without the lease, so that a run holding the lease stops
// (I4). Under the lease it then clears the state, unless the record is of a CREATED that began 30
// seconds or more after it (I2). As the only guard of I4, the tombstone is written up to 3 times
// until 12 seconds after the start, and a read is tried again only after a pause that ends in time.
async function forgetConnection(deps: ConnectorDeps, connectionId: string, deletedAt: number): Promise<void> {
  const triesEnd = deletedAt + LEASE_TRIES_OF_A_CHANGE_END_MS;
  const checkTheTime = (): void => {
    ensureBefore(deps, triesEnd);
  };
  const pauseBeforeTheEnd: Pause = async (ms) => {
    await deps.pause(ms);
    checkTheTime();
  };
  await writeTombstone(
    { reads: retriedReads(deps.kv, pauseBeforeTheEnd), writes: deps.kv, pause: deps.pause, checkTheTime },
    connectionId,
    { id: deps.newTombstoneId(), deletedAt },
  );
  await underTheLease(deps, connectionId, deletedAt, async () => {
    const stored = await storedRecord(deps.kv, connectionId);
    if (stored !== undefined && !(await isDeletedSinceItsCreated(deps.kv, connectionId, stored))) {
      return;
    }
    await clearTheState(deps.kv, connectionId, stored);
  });
}

// A change sends no document. The first run of the task does, as the one writer of the connection.
export async function onConnectionChange(deps: ConnectorDeps, request: unknown): Promise<ConnectorAnswer> {
  const startedAt = Date.parse(deps.now());
  const parsed = ConnectionChangeSchema.safeParse(request);
  if (!parsed.success) {
    deps.log({ handler: "onConnectionChange", ...notUnderstood(request, parsed.error) });
    return FAILED;
  }
  const { action, connectionId } = parsed.data;
  try {
    switch (action) {
      case "CREATED":
        await connect(deps, connectionId, startedAt);
        break;
      case "UPDATED":
        await scheduleAgain(deps, connectionId, startedAt);
        break;
      case "DELETED":
        await forgetConnection(deps, connectionId, startedAt);
        break;
    }
    return { success: true };
  } catch (error) {
    deps.log({ handler: "onConnectionChange", ...failureOf(error) });
    return FAILED;
  }
}

type FailureReason = NonNullable<Parameters<GraphPort["updateTaskStatus"]>[0]["failureReason"]>;

type TaskOutcome = { status: "success" } | { status: "failure"; failureReason: FailureReason };

// A refusal that a later try cannot change is not reported as one to try again.
function reasonOfAStatus(status: number): FailureReason {
  if (status === 401 || status === 403) {
    return "UNAUTHORIZED";
  }
  if (status === 429) {
    return "RATE_LIMITED";
  }
  // 408 is a request timeout, which a later try can pass (RFC 9110, section 15.5.9).
  if (status === 408) {
    return "RETRYABLE_ERROR";
  }
  return status >= 400 && status < 500 ? "NON_RETRYABLE_ERROR" : "RETRYABLE_ERROR";
}

// @forge/teamwork-graph 5.5.0 checks a request before it sends it, and throws an error with this
// code (out/utils/errors.js). The code, unlike the class, needs no Forge runtime to import and
// stays the same whatever a bundler does to the name of the class.
const RefusedByTheSdkSchema = z.object({ code: z.literal("VALIDATION_ERROR") });

function isRefusedByTheSdk(error: unknown): boolean {
  return error instanceof Error && RefusedByTheSdkSchema.safeParse(error).success;
}

// Not to try again: a connection that is gone, a sync with every document rejected, and a request
// that the SDK refuses before sending. RETRYABLE_ERROR is the reason of Teamwork Graph for any
// other error, such as a refusal without a status or a run that waited a minute for the lease.
function failureReasonOf(error: unknown): FailureReason {
  if (error instanceof SyncFailed) {
    return failureReasonOf(error.cause);
  }
  if (error instanceof ConnectionGone || error instanceof TaskNotKnown) {
    return "ENTITY_NOT_FOUND";
  }
  if (error instanceof EveryDocumentRejected || isRefusedByTheSdk(error)) {
    return "NON_RETRYABLE_ERROR";
  }
  if (error instanceof GraphRefused && error.status !== undefined) {
    return reasonOfAStatus(error.status);
  }
  return "RETRYABLE_ERROR";
}

async function isTaskOfTheConnection(kv: Reads, { taskId, connectionId }: Pick<TaskRun, "taskId" | "connectionId">): Promise<boolean> {
  const key = taskKey(taskId);
  const stored = await kv.get(key);
  if (stored === undefined) {
    return false;
  }
  const info = storedAs(TaskInfoSchema, key, stored);
  return info.taskId === taskId && info.connection === digestOf(connectionId);
}

async function connectionOfTheRun(kv: Reads, { connectionId, taskId }: TaskRun): Promise<Connection> {
  const connection = await liveConnection(kv, connectionId);
  if (connection?.taskId !== taskId) {
    throw new ConnectionGone();
  }
  return connection;
}

// A scan is done once its marker is stored, after its sync ended. The root task runs again under
// one id, so it is never marked completed. The marker holds the generation, so a marker that an
// earlier connection or version wrote does not count.
async function isDone(kv: Reads, ofTheScan: string, { generation }: Connection): Promise<boolean> {
  return (await kv.get(ofTheScan)) === generation;
}

// Forge delivers a scan again soon after the first delivery, so a marker is of use only briefly.
// Storage expires it, so nothing lists or deletes markers.
const MARKER_KEPT_HOURS = 24;

function leaseOf({ kv, now, newLeaseOwner, log }: ConnectorDeps, handler: HandlerName): LeaseDeps {
  return {
    kv,
    now,
    newLeaseOwner,
    // A release that failed gets a log line of its own; the result of the work stands.
    leaseNotReleased: (error) => {
      log({ handler, ...failureOf(error), step: "releaseLease" });
    },
  };
}

// Teamwork Graph keeps the latest status of a scan, so a delivery again must not report a failure
// after another run reported success. Before it reports a failure to try again, a run reads the
// marker once more: an earlier answer "not stored" may have come after the other run wrote it. If
// this check fails, the failure that the run had is reported.
async function isDoneAfterAll({ log }: ConnectorDeps, reads: Reads, run: TaskRun, known: Connection | undefined): Promise<boolean> {
  try {
    const connection = known ?? (await connectionOfTheRun(reads, run));
    return await isDone(reads, scanKey(run.connectionId, run.scanId), connection);
  } catch (error) {
    log({ handler: "taskRunner", ...failureOf(error), step: "checkMarkerAgain" });
    return false;
  }
}

async function syncOfTheScan(deps: ConnectorDeps, reads: Reads, connection: Connection, ofTheScan: string): Promise<void> {
  // The run that held the lease until now may have done this scan.
  if (await isDone(reads, ofTheScan, connection)) {
    return;
  }
  deps.log({ handler: "taskRunner", ...(await syncFindings(deps, connection)) });
  // A sync without a finding sent no batch, so it has not read the connection since its start.
  await ensureStillConnected(deps.kv, connection);
  await deps.kv.setExpiring(ofTheScan, connection.generation, { hours: MARKER_KEPT_HOURS });
}

async function outcomeOf(deps: ConnectorDeps, run: TaskRun): Promise<TaskOutcome> {
  const startedAt = Date.parse(deps.now());
  // Tried again: the reads that decide whether a scan is done (TaskInfo, connection and marker).
  const reads = retriedReads(deps.kv, deps.pause);
  let known: Connection | undefined;
  try {
    if (!(await isTaskOfTheConnection(reads, run))) {
      deps.log({ handler: "taskRunner", ...failureOf(new TaskNotKnown()) });
      return { status: "failure", failureReason: "ENTITY_NOT_FOUND" };
    }
    const connection = await connectionOfTheRun(reads, run);
    known = connection;
    const ofTheScan = scanKey(run.connectionId, run.scanId);
    // Forge delivers at least once. A scan that is done reports success and syncs nothing.
    if (await isDone(reads, ofTheScan, connection)) {
      return { status: "success" };
    }
    // Tries the lease for up to a minute while the marker is not stored, then reports a failure to
    // try again. Taking a lease writes state, so the connection is read first.
    await triedWhileTheLeaseIsHeld(deps, startedAt + LEASE_TRIES_OF_A_RUN_END_MS, async () => {
      await ensureStillConnected(deps.kv, connection);
      try {
        await withLease(leaseOf(deps, "taskRunner"), run.connectionId, () => syncOfTheScan(deps, reads, connection, ofTheScan));
      } catch (error) {
        if (error instanceof SyncInProgress && (await isDone(reads, ofTheScan, connection))) {
          return;
        }
        throw error;
      }
    });
    return { status: "success" };
  } catch (error) {
    const failureReason = failureReasonOf(error);
    if (failureReason === "RETRYABLE_ERROR" && (await isDoneAfterAll(deps, reads, run, known))) {
      return { status: "success" };
    }
    deps.log({ handler: "taskRunner", ...failureOf(error) });
    return { status: "failure", failureReason };
  }
}

// Spec, "taskRunner": the scan id and the execution id go back as they came.
async function isReported({ graph, log }: ConnectorDeps, { scanId, taskExecutionId, connectionId, taskId }: TaskRun, outcome: TaskOutcome): Promise<boolean> {
  try {
    const answer = await graph.updateTaskStatus({ scanId, taskExecutionId, connectionId, ...outcome, task: { taskId } });
    if (answer.error === undefined) {
      return true;
    }
    log({ handler: "taskRunner", ...failureOf(refusalOf("updateTaskStatus", answer.originalError)) });
  } catch (error) {
    log({ handler: "taskRunner", ...failureOf(error) });
  }
  return false;
}

// Every run reports its status before it answers, also a run that failed.
export async function taskRunner(deps: ConnectorDeps, request: unknown): Promise<ConnectorAnswer> {
  const parsed = TaskRunSchema.safeParse(request);
  if (!parsed.success) {
    deps.log({ handler: "taskRunner", ...notUnderstood(request, parsed.error) });
    return FAILED;
  }
  const outcome = await outcomeOf(deps, parsed.data);
  const reported = await isReported(deps, parsed.data, outcome);
  return outcome.status === "success" && reported ? { success: true } : FAILED;
}
