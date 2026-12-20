import type { types } from "@forge/teamwork-graph";
import { z } from "zod";

import { COULD_NOT_COMPLETE } from "../resolvers/handlers";
import { ConnectionGone, ensureStillConnected, liveConnection, storedRecord, TaskNotKnown, UUID, type Connection, type StoredRecord } from "./connection";
import { knownNameOf } from "./error-name";
import { connectionKey, digestOf, forEachKey, runSequenceKey, scanKey, sequenceShardKeysOfVersion5, taskKey, tombstoneKey } from "./keys";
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
  // The generation of a connection, a UUID.
  newGeneration: () => string;
  // The id of the tombstone of one DELETED, a UUID.
  newTombstoneId: () => string;
  // The owner of a lease, a UUID of one invocation (src/connector/lease.ts).
  newLeaseOwner: () => string;
  // The pause before a read of the storage, or the lease of a change, is
  // tried again.
  pause: Pause;
  log: (line: ConnectorLogLine) => void;
};

type HandlerName = "onConnectionChange" | "taskRunner";

// Reads of the storage that are tried again (src/connector/retried-reads.ts).
type Reads = Pick<ConnectorKv, "get">;

// step: the failure was of a step beside the sync: the release of the lease, which changed
// nothing of what the run reports, or the last check
// of the marker before a failure to try again is reported, after which the run reports the
// failure that it had. The numbers: what a sync that did not end had counted until
// then.
type Failure = Partial<SyncCounts> & { error: string; key?: string; operation?: GraphOperation; status?: number; gateway?: string; jira?: string; step?: "releaseLease" | "checkMarkerAgain" };

// What the log says of an id that was not taken: its type and, of a text, its length and which
// kinds of character it holds. other: a character that is no letter, digit, dot, underscore,
// hyphen, colon or slash.
type ShapeOfAnId = { type: string; length?: number; colon?: boolean; slash?: boolean; other?: boolean };

// At the first Connect on a tenant the connector did not take the request, and its
// log could not say why. fields: the fields that were not taken. topLevelFields: the names of the
// fields that came, of the names that the connector knows. fieldsNotNamed: how many other fields
// came. No value of the request is in the line.
type NotUnderstood = { error: "RequestNotUnderstood"; fields: string[]; request: string; topLevelFields: string[]; fieldsNotNamed?: number; connectionId: ShapeOfAnId };

// The lines that the connector logs. A sync is logged as its numbers (spec, "Sinkron
// penuh"), a failure as the name of its error. None holds a document, a request or a text that
// Teamwork Graph, the gateway or Jira answered with. The line of siteUrl says that the site came
// from Jira, and why the gateway gave none.
export type ConnectorLogLine =
  | ({ handler: HandlerName } & SyncCounts)
  | ({ handler: HandlerName } & Failure)
  | ({ handler: HandlerName } & NotUnderstood)
  | { handler: "siteUrl"; error: "GatewayGaveNoSite"; gateway: string };

// What Forge takes as the answer of both functions.
export type ConnectorAnswer = { success: boolean; message?: string };

// The page has this text for a failure without a text of its own; the connector has no other.
const FAILED: ConnectorAnswer = { success: false, message: COULD_NOT_COMPLETE };

// A literal with the type of the SDK and no import of its constant: this module is loaded
// without the Forge runtime. The compiler refuses the text if the SDK does not have it.
const FULL_INGESTION: types.ForgeTaskType = "entity_ingestion_full";
// Spec, "onConnectionChange": the interval that the connector asks for is 5 minutes. When a run
// comes is up to the platform.
const REQUESTED_INTERVAL: types.ScheduleInterval = { value: 5, timeUnit: "minutes" };

// A surrogate without its pair has no UTF-8 of its own
// and is hashed as U+FFFD, so two ids that differ only in such a character would share every key.
// An id that is hashed into a key must be well-formed text. String.prototype.isWellFormed is not
// in the library of the compiler target (ES2022), so the same is asked with the Unicode property:
// in Unicode mode a pair is one character, which is no surrogate.
const SURROGATE_WITHOUT_ITS_PAIR = /\p{Surrogate}/u;

function isWellFormedText(text: string): boolean {
  return !SURROGATE_WITHOUT_ITS_PAIR.test(text);
}

// The SDK has no type for the request of a change. It takes a connection id as
// any text that is not blank (validateRequiredString in out/utils/validators.js) and sends it in
// a header. The id is in no key as it came (src/connector/keys.ts), so only its length is held.
const ConnectionIdSchema = z.string().max(1024).regex(/\S/).refine(isWellFormedText);
// The ids of a scan and of an execution have no documented form: they are in no key as they come
// and go back as they came.
const ID_OF_THE_PLATFORM = z.string().min(1).max(512);

// Not strict objects. Forge puts more into a request than the connector reads (the fields
// of the form, the ids of the app and of the environment), and may add to it, as before. Only
// the fields below are read, each against its own pattern.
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

// The TaskInfo names its connection by the digest that the keys have.
const TaskInfoSchema = z.strictObject({ taskId: z.string(), connection: z.string(), taskType: z.literal(FULL_INGESTION) });

// A zod message can quote the value, so the log gets the names of the fields that failed.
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
// The name of a field is a text of the caller, as its
// value is, and a plain name can be a value. A log line has a name only when it is of this list:
// the fields that Forge names for a change and for a run of a task, and
// payload, under which a request comes when it is nested the wrong way.
// Every other field is counted.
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

// The name is one of src/connector/error-name.ts. key is a key that
// the connector built, which holds digests and no id.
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

// A connection has one root task, and scheduling under its id
// again updates the schedule, so a connection that is stored keeps its task id.
// Every CREATED draws a new generation. A record of e461949 is written again in the
// form of today, with its task id. A connection that is stored keeps the tombstone
// after which it was created; a new one names the tombstone that this CREATED deleted.
async function storeTheConnection({ kv, newTaskId, newGeneration }: ConnectorDeps, connectionId: string, stored: StoredRecord | undefined, createdAfter: string | undefined): Promise<Connection> {
  const generation = newGeneration();
  const connection: Connection =
    stored?.kind === "connection"
      ? { ...stored.connection, generation }
      : { connectionId, taskId: stored?.taskId ?? newTaskId(), generation, ...(createdAfter === undefined ? {} : { createdAfter }) };
  await kv.set(connectionKey(connectionId), connection);
  return connection;
}

async function scheduleTheTask({ graph }: ConnectorDeps, { connectionId, taskId }: Connection): Promise<void> {
  const answer = await graph.scheduleOrUpdateTask({ connectionId, scheduleInterval: REQUESTED_INTERVAL, task: { taskType: FULL_INGESTION, taskId } });
  // An answer of the orchestration has no field success.
  if (answer.error !== undefined) {
    throw refusalOf("scheduleOrUpdateTask", answer.originalError);
  }
}

// A tombstone holds an id of its DELETED, a UUID, and the time of the
// DELETED in milliseconds by the clock of that DELETED. Development 4.0.0 to 5.2.0 wrote true
// (review of 8bb186e, Minor 4).
const TombstoneSchema = z.union([z.literal(true), z.strictObject({ id: z.string().regex(UUID), deletedAt: z.number().int() })]);

type Tombstone = z.infer<typeof TombstoneSchema>;

async function storedTombstone(kv: Reads, connectionId: string): Promise<Tombstone | undefined> {
  const key = tombstoneKey(connectionId);
  const stored = await kv.get(key);
  return stored === undefined ? undefined : storedAs(TombstoneSchema, key, stored);
}

// As for the lease (src/connector/lease.ts), the clocks of two functions at the same
// time are less than half a minute apart.
const CLOCKS_APART_MS = 30 * 1000;

// A tombstone that was written less than half a minute before a
// CREATED began, by the clocks of the two, cannot be told from one of a DELETED in the middle of
// that CREATED by a clock that is behind, and counts as one.
function isOfAnOverlappingDeleted(tombstone: Tombstone, createdAt: number): boolean {
  return tombstone !== true && tombstone.deletedAt > createdAt - CLOCKS_APART_MS;
}

// Every change of a connection holds the lease of the connection, as
// a run of its task does (src/connector/lease.ts), so the changes of one connection come one after
// the other. A change that finds the lease held tries again. The function behind
// onConnectionChange has the 25 seconds of an invocation (Forge, invocation limits), so a change
// tries 8 times, with 2 seconds between two tries.
const LEASE_TRIES = 8;
const PAUSE_BETWEEN_LEASE_TRIES_MS = 2000;

async function underTheLease(deps: ConnectorDeps, connectionId: string, work: () => Promise<void>): Promise<void> {
  for (let tried = 1; ; tried += 1) {
    try {
      await withLease(leaseOf(deps, "onConnectionChange"), connectionId, work);
      return;
    } catch (error) {
      if (!(error instanceof SyncInProgress) || tried === LEASE_TRIES) {
        throw error;
      }
    }
    await deps.pause(PAUSE_BETWEEN_LEASE_TRIES_MS);
  }
}

// Atlassian deletes the data of the graph when a connection is
// deleted, so only what the connector stored for it goes: its TaskInfo, its record, the number of
// its last run and the shards that development 5.0.0 stored. The markers of its
// scans are not listed: they hold the generation of the connection, and expire. A
// record of e461949 goes the same way.
async function clearTheState(kv: ConnectorKv, connectionId: string, stored: StoredRecord | undefined): Promise<void> {
  if (stored !== undefined) {
    await kv.delete(taskKey(stored.kind === "connection" ? stored.connection.taskId : stored.taskId));
  }
  await kv.delete(connectionKey(connectionId));
  await forEachKey([runSequenceKey(connectionId), ...sequenceShardKeysOfVersion5(connectionId)], (key) => kv.delete(key));
}

// CREATED. CREATED reads the
// tombstone and the record under the lease, and decides before it writes anything, so it has
// nothing to undo. A tombstone of a DELETED that overlaps it fails it. Any other tombstone is of a
// connection that is connected again: what a DELETED that did not get the lease left goes, then
// the tombstone, and then the record and the TaskInfo are written. The task is scheduled under the
// lease too, so a DELETED clears the state after it.
async function connect(deps: ConnectorDeps, connectionId: string): Promise<void> {
  const createdAt = Date.parse(deps.now());
  await underTheLease(deps, connectionId, async () => {
    const tombstone = await storedTombstone(deps.kv, connectionId);
    let stored = await storedRecord(deps.kv, connectionId);
    if (tombstone !== undefined) {
      if (isOfAnOverlappingDeleted(tombstone, createdAt)) {
        throw new ConnectionGone();
      }
      await clearTheState(deps.kv, connectionId, stored);
      stored = undefined;
      await deps.kv.delete(tombstoneKey(connectionId));
    }
    const connection = await storeTheConnection(deps, connectionId, stored, tombstone === true ? undefined : tombstone?.id);
    // The task runner reads the TaskInfo, so it is written before
    // a task can run.
    await deps.kv.set(taskKey(connection.taskId), { taskId: connection.taskId, connection: digestOf(connectionId), taskType: FULL_INGESTION });
    await scheduleTheTask(deps, connection);
  });
}

// UPDATED. It writes nothing, so an UPDATED that goes on
// after a DELETED cannot bring anything of the connection back. A connection that is not stored,
// or has a tombstone, is not scheduled. Neither is a
// task whose TaskInfo is not stored for the connection, as after a CREATED whose write of the
// TaskInfo failed; every run of it would fail. It reads under the lease.
async function scheduleAgain(deps: ConnectorDeps, connectionId: string): Promise<void> {
  await underTheLease(deps, connectionId, async () => {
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

// DELETED. The tombstone is written first. A run that is
// under way reads it before every batch and before every write, and UPDATED and CREATED read it,
// so the connection is gone for all of them from that write on, also when DELETED gets no
// further. It is written without the lease, so that a run that holds
// the lease stops, and DELETED clears the state under the lease. A DELETED that does not get the
// lease fails; its tombstone stays, and the next CREATED clears what is left.
//
//  Forge storage has no delete that
// depends on the value that is stored, so a CREATED that read an older tombstone may have deleted
// this one before DELETED gets the lease. Under the lease DELETED writes its tombstone again,
// unless the record names it as the tombstone after which the connection was created.
async function forgetConnection(deps: ConnectorDeps, connectionId: string): Promise<void> {
  const key = tombstoneKey(connectionId);
  const tombstone = { id: deps.newTombstoneId(), deletedAt: Date.parse(deps.now()) };
  await deps.kv.set(key, tombstone);
  await underTheLease(deps, connectionId, async () => {
    const stored = await storedRecord(deps.kv, connectionId);
    if (stored?.kind === "connection" && stored.connection.createdAfter === tombstone.id) {
      return;
    }
    if ((await deps.kv.get(key)) === undefined) {
      await deps.kv.set(key, tombstone);
    }
    await clearTheState(deps.kv, connectionId, stored);
  });
}

// The function behind datasource.onConnectionChange. request is the first argument of the
// function. A change stores the connection and
// schedules its task, and sends no document. The first documents are sent by the first run of
// the task, which is the one writer of the connection (src/connector/lease.ts).
export async function onConnectionChange(deps: ConnectorDeps, request: unknown): Promise<ConnectorAnswer> {
  const parsed = ConnectionChangeSchema.safeParse(request);
  if (!parsed.success) {
    deps.log({ handler: "onConnectionChange", ...notUnderstood(request, parsed.error) });
    return FAILED;
  }
  const { action, connectionId } = parsed.data;
  try {
    switch (action) {
      case "CREATED":
        await connect(deps, connectionId);
        break;
      case "UPDATED":
        await scheduleAgain(deps, connectionId);
        break;
      case "DELETED":
        await forgetConnection(deps, connectionId);
        break;
    }
    return { success: true };
  } catch (error) {
    deps.log({ handler: "onConnectionChange", ...failureOf(error) });
    return FAILED;
  }
}

// The reasons that the SDK has for a failure (TaskStatusUpdateRequest of @forge/teamwork-graph).
type FailureReason = NonNullable<Parameters<GraphPort["updateTaskStatus"]>[0]["failureReason"]>;

type TaskOutcome = { status: "success" } | { status: "failure"; failureReason: FailureReason };

// The reason for an HTTP status with which Teamwork Graph
// refused a call. A refusal that a later try cannot change is not reported as one to try again.
function reasonOfAStatus(status: number): FailureReason {
  if (status === 401 || status === 403) {
    return "UNAUTHORIZED";
  }
  if (status === 429) {
    return "RATE_LIMITED";
  }
  // 408 is a timeout of the request, which a later
  // try can pass (RFC 9110, section 15.5.9).
  if (status === 408) {
    return "RETRYABLE_ERROR";
  }
  return status >= 400 && status < 500 ? "NON_RETRYABLE_ERROR" : "RETRYABLE_ERROR";
}

// @forge/teamwork-graph 5.5.0 checks a request before
// it sends it, and throws a ForgeTeamWorkGraphValidationError, whose code is this text
// (out/utils/errors.js). This module is loaded without the Forge runtime, so the class is not
// imported; the code is a text of the SDK itself, and stays whatever a bundler makes of the name
// of the class.
const RefusedByTheSdkSchema = z.object({ code: z.literal("VALIDATION_ERROR") });

function isRefusedByTheSdk(error: unknown): boolean {
  return error instanceof Error && RefusedByTheSdkSchema.safeParse(error).success;
}

// A connection that is gone is no error to try again, and neither is a sync of
// which Teamwork Graph took no document (review m1). RETRYABLE_ERROR is the reason that Teamwork
// Graph documents for an error of no other kind, and so that of a refusal without a status.
// It is also the reason of a run that found the lease of its connection held
// (SyncInProgress), which a later delivery of the scan can change. A request that the SDK refuses
// before it sends it fails the same way at every try (review Minor 2).
function failureReasonOf(error: unknown): FailureReason {
  if (error instanceof SyncFailed) {
    return failureReasonOf(error.cause);
  }
  // Also a task of a record of e461949.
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

// A TaskInfo is of the task of its key, and names the
// connection by its digest.
async function isTaskOfTheConnection(kv: Reads, { taskId, connectionId }: Pick<TaskRun, "taskId" | "connectionId">): Promise<boolean> {
  const key = taskKey(taskId);
  const stored = await kv.get(key);
  if (stored === undefined) {
    return false;
  }
  const info = storedAs(TaskInfoSchema, key, stored);
  return info.taskId === taskId && info.connection === digestOf(connectionId);
}

// The connection of a run, as it is stored at the start of the run. The run holds
// its generation until its end.
async function connectionOfTheRun(kv: Reads, { connectionId, taskId }: TaskRun): Promise<Connection> {
  const connection = await liveConnection(kv, connectionId);
  if (connection?.taskId !== taskId) {
    throw new ConnectionGone();
  }
  return connection;
}

// A scan is done when its marker is stored, and the marker
// is written only after the sync of that scan ended. The reference marks the task as completed
// instead; the root task of this connector runs again and again under one task id, at the
// requested interval of 5 minutes, so that mark would end every run after the first. The value of the marker is the generation of the
// connection: what a connection of the same id stored before it was deleted is no marker of this
// one, and neither is what an earlier version stored under the key.
async function isDone(kv: Reads, ofTheScan: string, { generation }: Connection): Promise<boolean> {
  return (await kv.get(ofTheScan)) === generation;
}

// Forge delivers a scan again soon after its first delivery, and a marker is of no use after
// that. The storage deletes it by itself some time after these hours, so no run and no DELETED
// lists the markers of a connection.
const MARKER_KEPT_HOURS = 24;

function leaseOf({ kv, now, newLeaseOwner, log }: ConnectorDeps, handler: HandlerName): LeaseDeps {
  return {
    kv,
    now,
    newLeaseOwner,
    // Review of e461949, Minor 1: a line of its own. What the work gave or threw is logged and
    // reported as it is.
    leaseNotReleased: (error) => {
      log({ handler, ...failureOf(error), step: "releaseLease" });
    },
  };
}

// Forge delivers a scan again, and
// Teamwork Graph takes the later status of a scan, so a delivery of a scan that another run has
// done must not report a failure after that run reported success. Before a run reports a failure
// to try again, it reads the marker of its scan once more, also when a read before said that the
// marker is not stored: the answer to that read may have come after the other run wrote the
// marker. A run that does not know its connection yet reads it first. A run whose check fails
// reports the failure that it had.
async function isDoneAfterAll({ log }: ConnectorDeps, reads: Reads, run: TaskRun, known: Connection | undefined): Promise<boolean> {
  try {
    const connection = known ?? (await connectionOfTheRun(reads, run));
    return await isDone(reads, scanKey(run.connectionId, run.scanId), connection);
  } catch (error) {
    log({ handler: "taskRunner", ...failureOf(error), step: "checkMarkerAgain" });
    return false;
  }
}

// The work of a run that holds the lease of its connection.
async function syncOfTheScan(deps: ConnectorDeps, reads: Reads, connection: Connection, ofTheScan: string): Promise<void> {
  // The run that held the lease until now may have been one of this scan.
  if (await isDone(reads, ofTheScan, connection)) {
    return;
  }
  deps.log({ handler: "taskRunner", ...(await syncFindings(deps, connection)) });
  // The connection is read again before the marker is
  // written. A sync without a finding sent no batch, and so has not read it since its start.
  await ensureStillConnected(deps.kv, connection);
  await deps.kv.setExpiring(ofTheScan, connection.generation, { hours: MARKER_KEPT_HOURS });
}

async function outcomeOf(deps: ConnectorDeps, run: TaskRun): Promise<TaskOutcome> {
  // Every read that decides whether a delivery is of a scan that is done, which
  // are those of the TaskInfo, of the connection and of the marker.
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
    // Forge delivers at least once. A delivery of a scan that is done reports success and syncs
    // nothing.
    if (await isDone(reads, ofTheScan, connection)) {
      return { status: "success" };
    }
    // The key of a lease is state too, so the connection is read again before it is written.
    await ensureStillConnected(deps.kv, connection);
    // A run that finds the lease held has not synced.
    // withLease throws SyncInProgress then, which is reported as a failure to try again, unless
    // the marker of the scan is stored by then.
    try {
      await withLease(leaseOf(deps, "taskRunner"), run.connectionId, () => syncOfTheScan(deps, reads, connection, ofTheScan));
    } catch (error) {
      if (error instanceof SyncInProgress && (await isDone(reads, ofTheScan, connection))) {
        return { status: "success" };
      }
      throw error;
    }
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

// The function behind orchestration.taskRunner. Every run reports its status before it
// answers, also a run that failed.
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
