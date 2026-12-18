import { createHash } from "node:crypto";

import { types } from "@forge/teamwork-graph";
import { expect, test } from "vitest";

import { onConnectionChange, taskRunner, type ConnectorDeps, type ConnectorLogLine } from "../../src/connector/handlers";
import type { FindingForGraph } from "../../src/connector/map";
import { SiteUrlUnavailable } from "../../src/connector/site-url";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

// The text of a failure that has no text of its own.
const COULD_NOT_COMPLETE = { success: false, message: "ContextGuard could not complete this request. Try again." };

const TASK_1 = "00000000-0000-4000-8000-000000000001";
const TASK_2 = "00000000-0000-4000-8000-000000000002";

type Connector = { deps: ConnectorDeps; graph: FakeGraph; kv: FakePrefixKv; lines: ConnectorLogLine[]; holds(findings: FindingForGraph[]): void; at(time: string): void };

const MIDNIGHT = "2026-12-18T00:00:00.000Z";

// The connector of a site whose projects hold these findings. The ids of new tasks are TASK_1,
// TASK_2 and so on, in the order in which they are drawn. The clock stands at MIDNIGHT until a
// test sets it.
function connectorOf(findings: FindingForGraph[]): Connector {
  const graph = fakeGraph();
  const kv = fakePrefixKv();
  const lines: ConnectorLogLine[] = [];
  let held = findings;
  let drawn = 0;
  let time = MIDNIGHT;
  return {
    graph,
    kv,
    lines,
    deps: {
      graph: graph.port,
      kv,
      findings: () => Promise.resolve({ findings: held, unreadableProjects: 0 }),
      newTaskId: () => {
        drawn += 1;
        return `00000000-0000-4000-8000-${String(drawn).padStart(12, "0")}`;
      },
      now: () => time,
      log: (line) => lines.push(line),
    },
    holds(next) {
      held = next;
    },
    at(next) {
      time = next;
    },
  };
}

// The request is the first argument, and holds more than the
// connector reads.
function change(action: string, connectionId = "connection-1"): unknown {
  return { action, connectionId, configProperties: {}, appId: "synthetic-app" };
}

function run(scanId: string, taskExecutionId: string, taskId = TASK_1, connectionId = "connection-1"): unknown {
  return { connectionId, appId: "synthetic-app", extensionKey: "contextguard-connector", environmentId: "synthetic-environment", scanId, taskExecutionId, taskId, connectorFormFields: {} };
}

function keysOf(kv: FakePrefixKv): string[] {
  return [...kv.entries().keys()];
}

// The key of a scan ends in the SHA-256 of the scan id, whose form is not documented.
function scanKeyOf(connectionId: string, scanId: string): string {
  return `v1:twg:scan:${connectionId}:${createHash("sha256").update(scanId).digest("hex")}`;
}

test("CREATED stores the connection and a TaskInfo, schedules a full ingestion every 5 minutes, and runs one sync", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(2));

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask).toEqual([
    { connectionId: "connection-1", scheduleInterval: { value: 5, timeUnit: "minutes" }, task: { taskType: "entity_ingestion_full", taskId: TASK_1 } },
  ]);
  expect(kv.entries().get("v1:twg:connection:connection-1")).toEqual({ connectionId: "connection-1", taskId: TASK_1 });
  expect(kv.entries().get(`v1:twg:task:${TASK_1}`)).toEqual({ taskId: TASK_1, connectionId: "connection-1", taskType: "entity_ingestion_full" });
  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1)]);
  expect(lines).toEqual([{ handler: "onConnectionChange", accepted: 2, rejected: 0, unreadableProjects: 0 }]);
});

// The type of a task is a value of the SDK.
test("the type of the scheduled task is the one that the SDK names a full ingestion of objects", async () => {
  const { deps, graph } = connectorOf([]);

  await onConnectionChange(deps, change("CREATED"));

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskType)).toEqual([types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL]);
});

// The task runner reads the TaskInfo, so it is there before a
// task can run. The schedule is asked for before the first sync.
test("the TaskInfo is written before the task is scheduled, and the task is scheduled before the first sync", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  const atTheSchedule: unknown[] = [];

  await onConnectionChange(
    {
      ...deps,
      graph: {
        ...graph.port,
        async scheduleOrUpdateTask(request) {
          atTheSchedule.push(await kv.get(`v1:twg:task:${request.task.taskId}`), graph.requests.setObjects.length);
          return graph.port.scheduleOrUpdateTask(request);
        },
      },
    },
    change("CREATED"),
  );

  expect(atTheSchedule).toEqual([{ taskId: TASK_1, connectionId: "connection-1", taskType: "entity_ingestion_full" }, 0]);
});

// The same task id makes the call an update of the schedule.
test("UPDATED schedules the task of the connection again under the same id", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(kv.entries().get("v1:twg:connection:connection-1")).toEqual({ connectionId: "connection-1", taskId: TASK_1 });
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
});

test("two changes of one connection at the same time schedule one task id", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));

  await Promise.all([onConnectionChange(deps, change("CREATED")), onConnectionChange(deps, change("UPDATED"))]);

  expect(new Set(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).size).toBe(1);
});

test("a second connection has a task of its own", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("CREATED", "connection-2"));

  expect(graph.requests.scheduleOrUpdateTask.map((request) => [request.connectionId, request.task.taskId])).toEqual([
    ["connection-1", TASK_1],
    ["connection-2", TASK_2],
  ]);
});

// An answer of the orchestration has an error or has none.
test("a schedule that Teamwork Graph refuses fails the change, is logged, and no sync runs", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  graph.failEvery("scheduleOrUpdateTask");

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects).toEqual([]);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "GraphRefused", operation: "scheduleOrUpdateTask", status: 403 }]);
});

// The task is scheduled by then, and its next run sends what the first sync did not.
test("a first sync that fails is logged and does not fail the change", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  graph.failEvery("setObjects");

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "GraphRefused", operation: "setObjects", status: 403 }]);
});

// Atlassian deletes the data of the graph. The
// connector has no call that deletes a document.
test("DELETED removes what the connector stored for the connection, and asks Teamwork Graph for nothing", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(2));
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("CREATED", "connection-2"));
  await taskRunner(deps, run("scan-1", "execution-1"));
  await taskRunner(deps, run("scan-1", "execution-2", TASK_2, "connection-2"));
  // Review of bb92b43: scans of the last hour keep their keys, and DELETED removes these too.
  await taskRunner(deps, run("scan-2", "execution-3"));
  expect(keysOf(kv)).toContain(scanKeyOf("connection-1", "scan-1"));
  expect(keysOf(kv)).toContain(scanKeyOf("connection-1", "scan-2"));
  const sentBefore = graph.requests.setObjects.length;

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual(["v1:twg:connection:connection-2", scanKeyOf("connection-2", "scan-1"), `v1:twg:task:${TASK_2}`]);
  expect(Object.keys(graph.requests).sort()).toEqual(["scheduleOrUpdateTask", "setObjects", "updateTaskStatus"]);
  expect(graph.requests.setObjects).toHaveLength(sentBefore);
  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(2);
});

// No key for a document that was sent, so a sync writes nothing but the key of its
// scan.
test("a run of the task stores the key of its scan and nothing else", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(3));
  await onConnectionChange(deps, change("CREATED"));
  const afterConnect = keysOf(kv);
  expect(afterConnect).toEqual(["v1:twg:connection:connection-1", `v1:twg:task:${TASK_1}`]);

  await taskRunner(deps, run("scan-1", "execution-1"));

  expect(keysOf(kv)).toEqual(["v1:twg:connection:connection-1", scanKeyOf("connection-1", "scan-1"), `v1:twg:task:${TASK_1}`]);
});

test("DELETED of a connection that is not stored succeeds", async () => {
  const { deps, kv } = connectorOf([]);

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });
  expect(keysOf(kv)).toEqual([]);
});

test.each([
  { name: "an action that the connector does not know", request: change("PAUSED"), fields: ["action"] },
  { name: "no connection id", request: { action: "CREATED" }, fields: ["connectionId"] },
  { name: "a connection id that cannot be part of a key", request: change("CREATED", "connection:1"), fields: ["connectionId"] },
  { name: "the request under event.payload", request: { payload: change("CREATED") }, fields: ["action", "connectionId"] },
])("a change with $name is refused, and the log names the fields and no value", async ({ request, fields }) => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));

  expect(await onConnectionChange(deps, request)).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "onConnectionChange", error: "RequestNotUnderstood", fields }]);
  expect(graph.requests.scheduleOrUpdateTask).toEqual([]);
  expect(keysOf(kv)).toEqual([]);
});

// Spec, "taskRunner": a full sync, then the status with the scan id and the execution id as given.
test("a run of the task sends 250 findings in three calls and reports success", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 100, 50]);
  expect(connector.graph.requests.updateTaskStatus).toEqual([
    { scanId: "scan-1", taskExecutionId: "execution-1", connectionId: "connection-1", status: "success", task: { taskId: TASK_1 } },
  ]);
  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", accepted: 250, rejected: 0, unreadableProjects: 0 });
});

// Spec, "Sinkron penuh": the log holds the numbers of accepted and rejected objects and nothing
// of an object.
test("documents that are rejected are recorded as a number in the log", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(5));
  connector.graph.rejectDocuments([documentId(1), documentId(4)]);

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", accepted: 3, rejected: 2, unreadableProjects: 0 });
  expect(JSON.stringify(connector.lines)).not.toContain("f_00");
});

// Spec, "taskRunner", and the root task runs again every 5 minutes under one task id, so
// what is done is a scan and not the task.
test("the same scan a second time syncs nothing and reports success, and a new scan syncs again", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const syncs = (): number => graph.requests.setObjects.length;
  const afterConnect = syncs();

  await taskRunner(deps, run("scan-1", "execution-1"));
  expect(syncs()).toBe(afterConnect + 1);

  expect(await taskRunner(deps, run("scan-1", "execution-2"))).toEqual({ success: true });
  expect(syncs()).toBe(afterConnect + 1);

  expect(await taskRunner(deps, run("scan-2", "execution-3"))).toEqual({ success: true });
  expect(syncs()).toBe(afterConnect + 2);

  expect(graph.requests.updateTaskStatus.map((request) => [request.scanId, request.taskExecutionId, request.status])).toEqual([
    ["scan-1", "execution-1", "success"],
    ["scan-1", "execution-2", "success"],
    ["scan-2", "execution-3", "success"],
  ]);
});

test("two deliveries of one scan at the same time sync once", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const afterConnect = graph.requests.setObjects.length;

  await Promise.all([taskRunner(deps, run("scan-1", "execution-1")), taskRunner(deps, run("scan-1", "execution-2"))]);

  expect(graph.requests.setObjects.length).toBe(afterConnect + 1);
});

test("a sync that fails reports failure with the ids as given, and is logged", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  graph.failEvery("setObjects");

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.updateTaskStatus).toEqual([
    { scanId: "scan-1", taskExecutionId: "execution-1", connectionId: "connection-1", status: "failure", failureReason: "RETRYABLE_ERROR", task: { taskId: TASK_1 } },
  ]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status: 403 });
});

test("an error of the read of the findings reports failure too", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  expect(await taskRunner({ ...deps, findings: () => Promise.reject(new TypeError("synthetic")) }, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason])).toEqual([["failure", "RETRYABLE_ERROR"]]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "TypeError" });
});

test("a site that is not known is logged with what the gateway and Jira failed at", async () => {
  const { deps, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  await taskRunner({ ...deps, findings: () => Promise.reject(new SiteUrlUnavailable({ reason: "REQUEST_REFUSED", status: 403 }, { reason: "REQUEST_FAILED", error: "TypeError" })) }, run("scan-1", "execution-1"));

  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "SiteUrlUnavailable", gateway: "REQUEST_REFUSED 403", jira: "REQUEST_FAILED TypeError" });
});

// A scan that failed is not done: a delivery of it that comes later must not report success
// without a sync.
test("a scan whose sync failed runs again when it is delivered again", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  graph.failEvery("setObjects");
  await taskRunner(deps, run("scan-1", "execution-1"));
  graph.succeedAgain("setObjects");
  const before = graph.requests.setObjects.length;

  expect(await taskRunner(deps, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(graph.requests.setObjects.length).toBe(before + 1);
  expect(graph.requests.updateTaskStatus.map((request) => request.status)).toEqual(["failure", "success"]);
});

// A task without a TaskInfo is reported as not found.
test.each([
  { name: "a task that was never scheduled", request: run("scan-1", "execution-1", TASK_2) },
  { name: "the task of another connection", request: run("scan-1", "execution-1", TASK_1, "connection-2") },
])("$name is reported as not found, and no sync runs", async ({ request }) => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const before = graph.requests.setObjects.length;

  expect(await taskRunner(deps, request)).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects.length).toBe(before);
  expect(graph.requests.updateTaskStatus.map((status) => [status.status, status.failureReason])).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "TaskNotKnown" });
});

test("after DELETED a run of the task of the connection sends nothing", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("DELETED"));
  const before = graph.requests.setObjects.length;

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects.length).toBe(before);
  expect(graph.requests.updateTaskStatus.map((status) => status.failureReason)).toEqual(["ENTITY_NOT_FOUND"]);
});

// Teamwork Graph documents no form of a scan id, so one of any form is taken once, goes
// back as it came, and is in no key as it came.
test("a scan id with characters that a key of the storage does not take is run once and goes back as it came", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const scanId = "scan/2026-12-18T07:00:00+07:00 ~@=é";
  const before = graph.requests.setObjects.length;

  expect(await taskRunner(deps, run(scanId, "execution-1"))).toEqual({ success: true });
  expect(await taskRunner(deps, run(scanId, "execution-2"))).toEqual({ success: true });

  expect(graph.requests.setObjects.length).toBe(before + 1);
  expect(graph.requests.updateTaskStatus.map((status) => [status.scanId, status.taskExecutionId, status.status])).toEqual([
    [scanId, "execution-1", "success"],
    [scanId, "execution-2", "success"],
  ]);
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:scan:"))).toEqual([scanKeyOf("connection-1", scanId)]);
  expect(keysOf(kv).filter((key) => !/^[a-zA-Z0-9:._#-]+$/.test(key))).toEqual([]);
});

// Review of bb92b43: the task runs 288 times a day, so the key of a scan holds
// the time at which it was written, and every run deletes the keys of its connection that are
// more than an hour old.
test("the key of a scan holds the time at which the scan was taken", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.at("2026-12-18T00:05:00.000Z");

  await taskRunner(connector.deps, run("scan-1", "execution-1"));

  expect(connector.kv.entries().get(scanKeyOf("connection-1", "scan-1"))).toBe("2026-12-18T00:05:00.000Z");
});

test("a run deletes the scan keys of its connection that are more than an hour old, and keeps the others", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  connector.at("2026-12-18T00:05:00.000Z");
  await taskRunner(connector.deps, run("scan-2", "execution-2"));

  connector.at("2026-12-18T01:00:00.000Z");
  await taskRunner(connector.deps, run("scan-3", "execution-3"));
  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:")).sort()).toEqual(
    [scanKeyOf("connection-1", "scan-1"), scanKeyOf("connection-1", "scan-2"), scanKeyOf("connection-1", "scan-3")].sort(),
  );

  connector.at("2026-12-18T01:00:00.001Z");
  await taskRunner(connector.deps, run("scan-4", "execution-4"));
  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:")).sort()).toEqual(
    [scanKeyOf("connection-1", "scan-2"), scanKeyOf("connection-1", "scan-3"), scanKeyOf("connection-1", "scan-4")].sort(),
  );
});

test("a second delivery of a scan after more than an hour syncs nothing and keeps the key of that scan", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  const before = connector.graph.requests.setObjects.length;

  connector.at("2026-12-18T02:00:00.000Z");
  expect(await taskRunner(connector.deps, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects.length).toBe(before);
  expect(connector.kv.entries().get(scanKeyOf("connection-1", "scan-1"))).toBe(MIDNIGHT);
});

test("a run does not delete the scan keys of another connection", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("CREATED", "connection-2"));
  await taskRunner(connector.deps, run("scan-1", "execution-1", TASK_2, "connection-2"));

  connector.at("2026-12-18T02:00:00.000Z");
  await taskRunner(connector.deps, run("scan-2", "execution-2"));

  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:")).sort()).toEqual([scanKeyOf("connection-1", "scan-2"), scanKeyOf("connection-2", "scan-1")].sort());
});

// Development 3.0.0 (bb92b43) wrote true as the value of a scan key.
test("a scan key whose value is no time counts as old", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await connector.kv.set(scanKeyOf("connection-1", "scan-of-3.0.0"), true);

  await taskRunner(connector.deps, run("scan-1", "execution-1"));

  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:"))).toEqual([scanKeyOf("connection-1", "scan-1")]);
});

test("a run whose sync fails deletes the old scan keys too, and the key of its own scan", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  connector.graph.failEvery("setObjects");

  connector.at("2026-12-18T02:00:00.000Z");
  expect(await taskRunner(connector.deps, run("scan-2", "execution-2"))).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:"))).toEqual([]);
});

test("a status that Teamwork Graph refuses is logged and fails the run", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  graph.failEvery("updateTaskStatus");

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "GraphRefused", operation: "updateTaskStatus", status: 403 });
});

test.each([
  { name: "no scan id", request: { connectionId: "connection-1", taskId: TASK_1, taskExecutionId: "execution-1" }, fields: ["scanId"] },
  { name: "a task id that is no UUID", request: run("scan-1", "execution-1", "contextguard:sync"), fields: ["taskId"] },
  { name: "an empty execution id", request: run("scan-1", ""), fields: ["taskExecutionId"] },
  { name: "a scan id of more than 512 characters", request: run("s".repeat(513), "execution-1"), fields: ["scanId"] },
])("a run with $name is refused without a call of Teamwork Graph, and the log names the fields", async ({ request, fields }) => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));

  expect(await taskRunner(deps, request)).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "taskRunner", error: "RequestNotUnderstood", fields }]);
  expect(graph.requests.updateTaskStatus).toEqual([]);
  expect(graph.requests.setObjects).toEqual([]);
});

test("a stored connection that is not what the connector wrote fails the change and names the key", async () => {
  const { deps, kv, lines } = connectorOf(findingsForGraph(1));
  await kv.set("v1:twg:connection:connection-1", { synthetic: "not a connection" });

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "onConnectionChange", error: "ConnectorStateUnreadable", key: "v1:twg:connection:connection-1" }]);
});
