import type { types } from "@forge/teamwork-graph";
import { z } from "zod";

import { KeyExistsError } from "../adapters/kv-types";
import { COULD_NOT_COMPLETE } from "../resolvers/handlers";
import { connectionKey, forEachKey, scanKey, scanPrefix, sentPrefix, taskKey } from "./keys";
import type { GraphPort, PrefixKv } from "./ports";
import { SiteUrlUnavailable, textOf } from "./site-url";
import { GraphRefused, refusalOf, syncFindings, type GraphOperation, type SyncCounts, type SyncDeps } from "./sync";

export type ConnectorDeps = SyncDeps & {
  graph: GraphPort;
  newTaskId: () => string;
  // The time of now in the canonical form, as the app has it.
  now: () => string;
  log: (line: ConnectorLogLine) => void;
};

type HandlerName = "onConnectionChange" | "taskRunner";

type Failure = { error: string; key?: string; operation?: GraphOperation; status?: number; fields?: string[]; gateway?: string; jira?: string };

// The lines that the connector logs. A sync is logged as its numbers (spec, "Sinkron
// penuh"), a failure as the name of its error. None holds a document, a request or a text that
// Teamwork Graph, the gateway or Jira answered with. The line of siteUrl says that the site came
// from Jira, and why the gateway gave none.
export type ConnectorLogLine = ({ handler: HandlerName } & SyncCounts) | ({ handler: HandlerName } & Failure) | { handler: "siteUrl"; error: "GatewayGaveNoSite"; gateway: string };

// What Forge takes as the answer of both functions.
export type ConnectorAnswer = { success: boolean; message?: string };

// The page has this text for a failure without a text of its own; the connector has no other.
const FAILED: ConnectorAnswer = { success: false, message: COULD_NOT_COMPLETE };

// The connector found a record in the storage that it did not write in this form.
export class ConnectorStateUnreadable extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`${key} does not hold what the connector stores there`);
    this.name = "ConnectorStateUnreadable";
    this.key = key;
  }
}

// The task runner was given a task that the connector did not schedule for this connection.
export class TaskNotKnown extends Error {
  constructor() {
    super("no TaskInfo of this connection is stored for the task");
    this.name = "TaskNotKnown";
  }
}

// A literal with the type of the SDK and no import of its constant: this module is loaded
// without the Forge runtime. The compiler refuses the text if the SDK does not have it.
const FULL_INGESTION: types.ForgeTaskType = "entity_ingestion_full";
// Spec, "onConnectionChange": every 5 minutes.
const EVERY_FIVE_MINUTES: types.ScheduleInterval = { value: 5, timeUnit: "minutes" };

// A connection id becomes part of a key and of the prefix of the keys of the connection, so it
// holds no colon. The SDK takes a task id only as a UUID (out/utils/validators.js). The ids of a
// scan and of an execution have no documented form: they are in no key as they come
// (src/connector/keys.ts) and go back as they came, so only their length is held.
const CONNECTION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ID_OF_THE_PLATFORM = z.string().min(1).max(512);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Not strict objects. Forge puts more into a request than the connector reads (the fields
// of the form, the ids of the app and of the environment), and may add to it, as before. Only
// the fields below are read, each against its own pattern.
const ConnectionChangeSchema = z.object({
  action: z.enum(["CREATED", "UPDATED", "DELETED"]),
  connectionId: z.string().regex(CONNECTION_ID),
});

const TaskRunSchema = z.object({
  connectionId: z.string().regex(CONNECTION_ID),
  taskId: z.string().regex(UUID),
  scanId: ID_OF_THE_PLATFORM,
  taskExecutionId: ID_OF_THE_PLATFORM,
});

type TaskRun = z.infer<typeof TaskRunSchema>;

const ConnectionSchema = z.strictObject({ connectionId: z.string(), taskId: z.string().regex(UUID) });
const TaskInfoSchema = z.strictObject({ taskId: z.string(), connectionId: z.string(), taskType: z.literal(FULL_INGESTION) });

// A zod message can quote the value, so the log gets the names of the fields that failed.
function fieldsOf(error: z.ZodError): string[] {
  return [...new Set(error.issues.flatMap((issue) => (typeof issue.path[0] === "string" ? [issue.path[0]] : [])))];
}

function failureOf(error: unknown): Failure {
  if (error instanceof GraphRefused) {
    return { error: error.name, operation: error.operation, ...(error.status === undefined ? {} : { status: error.status }) };
  }
  if (error instanceof ConnectorStateUnreadable) {
    return { error: error.name, key: error.key };
  }
  if (error instanceof SiteUrlUnavailable) {
    return { error: error.name, gateway: textOf(error.gateway), jira: textOf(error.jira) };
  }
  return { error: error instanceof Error ? error.name : typeof error };
}

function storedAs<Stored>(schema: z.ZodType<Stored>, key: string, value: unknown): Stored {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorStateUnreadable(key);
  }
  return parsed.data;
}

// A connection has one root task, and scheduling under its id
// again updates the schedule. Of two changes at the same time one writes the id and the other
// reads it.
async function taskIdOf({ kv, newTaskId }: ConnectorDeps, connectionId: string): Promise<string> {
  const key = connectionKey(connectionId);
  const stored = await kv.get(key);
  if (stored !== undefined) {
    return storedAs(ConnectionSchema, key, stored).taskId;
  }
  const taskId = newTaskId();
  try {
    await kv.set(key, { connectionId, taskId }, { failIfExists: true });
    return taskId;
  } catch (error) {
    if (!(error instanceof KeyExistsError)) {
      throw error;
    }
    return storedAs(ConnectionSchema, key, await kv.get(key)).taskId;
  }
}

async function scheduleFullIngestion(deps: ConnectorDeps, connectionId: string): Promise<void> {
  const taskId = await taskIdOf(deps, connectionId);
  // The task runner reads the TaskInfo, so it is written before
  // a task can run.
  await deps.kv.set(taskKey(taskId), { taskId, connectionId, taskType: FULL_INGESTION });
  const answer = await deps.graph.scheduleOrUpdateTask({ connectionId, scheduleInterval: EVERY_FIVE_MINUTES, task: { taskType: FULL_INGESTION, taskId } });
  // An answer of the orchestration has no field success.
  if (answer.error !== undefined) {
    throw refusalOf("scheduleOrUpdateTask", answer.originalError);
  }
}

// Atlassian deletes the data of the graph when a connection is
// deleted, so only what the connector stored for it goes. The TaskInfo goes first: from then on a
// run of the task finds none and sends nothing.
async function forgetConnection(kv: PrefixKv, connectionId: string): Promise<void> {
  const key = connectionKey(connectionId);
  const stored = await kv.get(key);
  if (stored !== undefined) {
    await kv.delete(taskKey(storedAs(ConnectionSchema, key, stored).taskId));
  }
  await forEachKey([...(await kv.keysWithPrefix(sentPrefix(connectionId))), ...(await kv.keysWithPrefix(scanPrefix(connectionId)))], (ofTheConnection) => kv.delete(ofTheConnection));
  await kv.delete(key);
}

// The function behind datasource.onConnectionChange. request is the first argument of the
// function. The task is scheduled before the first sync: the
// sync has the time of an ordinary function, and one that does not end in it, or fails, must not
// leave the connection without its task. The next run of the task then sends what is missing, so
// a first sync that fails is logged and does not fail the change.
export async function onConnectionChange(deps: ConnectorDeps, request: unknown): Promise<ConnectorAnswer> {
  const parsed = ConnectionChangeSchema.safeParse(request);
  if (!parsed.success) {
    deps.log({ handler: "onConnectionChange", error: "RequestNotUnderstood", fields: fieldsOf(parsed.error) });
    return FAILED;
  }
  const { action, connectionId } = parsed.data;
  try {
    if (action === "DELETED") {
      await forgetConnection(deps.kv, connectionId);
      return { success: true };
    }
    await scheduleFullIngestion(deps, connectionId);
  } catch (error) {
    deps.log({ handler: "onConnectionChange", ...failureOf(error) });
    return FAILED;
  }
  try {
    deps.log({ handler: "onConnectionChange", ...(await syncFindings(deps, connectionId)) });
  } catch (error) {
    deps.log({ handler: "onConnectionChange", ...failureOf(error) });
  }
  return { success: true };
}

type TaskOutcome = { status: "success" } | { status: "failure"; failureReason: "ENTITY_NOT_FOUND" | "RETRYABLE_ERROR" };

async function isTaskOfTheConnection(kv: PrefixKv, { taskId, connectionId }: TaskRun): Promise<boolean> {
  const key = taskKey(taskId);
  const stored = await kv.get(key);
  return stored !== undefined && storedAs(TaskInfoSchema, key, stored).connectionId === connectionId;
}

// A scan is taken by the delivery that writes its key first. The reference marks the task as
// completed instead; the root task of this connector runs every 5 minutes under one task id, so
// that mark would end every run after the first. The value is the time of the
// write, by which a later run finds the key old.
async function isFirstDeliveryOf({ kv, now }: ConnectorDeps, key: string): Promise<boolean> {
  try {
    await kv.set(key, now(), { failIfExists: true });
    return true;
  } catch (error) {
    if (!(error instanceof KeyExistsError)) {
      throw error;
    }
    return false;
  }
}

// The task runs 288 times a day, and DELETED deletes the keys of a connection one
// by one in the time of one function. A second delivery of a scan comes soon after the first, so
// a key of more than an hour has done its work.
const SCAN_KEY_KEPT_MS = 60 * 60 * 1000;
const TimeOfTheScanSchema = z.iso.datetime();

// A value that is no time was written by development 3.0.0, which stored true: it counts as old.
function isOlderThanKept(value: unknown, now: string): boolean {
  const written = TimeOfTheScanSchema.safeParse(value);
  return !written.success || Date.parse(now) - Date.parse(written.data) > SCAN_KEY_KEPT_MS;
}

async function forgetOldScans({ kv, now }: ConnectorDeps, connectionId: string, ofThisScan: string): Promise<void> {
  const others = (await kv.keysWithPrefix(scanPrefix(connectionId))).filter((key) => key !== ofThisScan);
  await forEachKey(others, async (key) => {
    if (isOlderThanKept(await kv.get(key), now())) {
      await kv.delete(key);
    }
  });
}

async function outcomeOf(deps: ConnectorDeps, run: TaskRun): Promise<TaskOutcome> {
  const ofThisScan = scanKey(run.connectionId, run.scanId);
  try {
    if (!(await isTaskOfTheConnection(deps.kv, run))) {
      deps.log({ handler: "taskRunner", ...failureOf(new TaskNotKnown()) });
      return { status: "failure", failureReason: "ENTITY_NOT_FOUND" };
    }
    // A delivery of a scan that is taken reports success and syncs nothing: Forge delivers at
    // least once, and a failure that a second delivery reports would replace the success of the
    // first.
    if (!(await isFirstDeliveryOf(deps, ofThisScan))) {
      await forgetOldScans(deps, run.connectionId, ofThisScan);
      return { status: "success" };
    }
    try {
      await forgetOldScans(deps, run.connectionId, ofThisScan);
      deps.log({ handler: "taskRunner", ...(await syncFindings(deps, run.connectionId)) });
    } catch (error) {
      // A scan whose sync failed is not done, so a later delivery of it may sync.
      await deps.kv.delete(ofThisScan);
      throw error;
    }
    return { status: "success" };
  } catch (error) {
    deps.log({ handler: "taskRunner", ...failureOf(error) });
    // The reason that Teamwork Graph documents for an error of no other kind.
    return { status: "failure", failureReason: "RETRYABLE_ERROR" };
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
    deps.log({ handler: "taskRunner", error: "RequestNotUnderstood", fields: fieldsOf(parsed.error) });
    return FAILED;
  }
  const outcome = await outcomeOf(deps, parsed.data);
  const reported = await isReported(deps, parsed.data, outcome);
  return outcome.status === "success" && reported ? { success: true } : FAILED;
}
