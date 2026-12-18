import { types } from "@forge/teamwork-graph";
import { expect, test } from "vitest";

import { KeyExistsError } from "../../src/adapters/kv-types";
import { onConnectionChange, taskRunner, type ConnectorDeps, type ConnectorLogLine } from "../../src/connector/handlers";
import type { FindingForGraph } from "../../src/connector/map";
import { SiteUrlUnavailable } from "../../src/connector/site-url";
import type { ConnectorKv } from "../../src/connector/ports";
import { connectionKeyOf, scanKeyOf, scanPrefixOf, sequenceKeyOf, sha256, tombstoneKeyOf } from "../helpers/connector-keys";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { gate } from "../helpers/gate";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

// The text of a failure that has no text of its own.
const COULD_NOT_COMPLETE = { success: false, message: "ContextGuard could not complete this request. Try again." };

const TASK_1 = "00000000-0000-4000-8000-000000000001";
const TASK_2 = "00000000-0000-4000-8000-000000000002";
const GENERATION_1 = "00000000-0000-4000-9000-000000000001";
const GENERATION_2 = "00000000-0000-4000-9000-000000000002";

type Connector = { deps: ConnectorDeps; graph: FakeGraph; kv: FakePrefixKv; lines: ConnectorLogLine[]; holds(findings: FindingForGraph[]): void; at(time: string): void };

const MIDNIGHT = "2026-12-18T00:00:00.000Z";

// The connector of a site whose projects hold these findings. The ids of new tasks are TASK_1,
// TASK_2 and so on, and the new generations GENERATION_1, GENERATION_2 and so on, in the order in
// which they are drawn. The clock stands at MIDNIGHT until a test sets it.
function connectorOf(findings: FindingForGraph[]): Connector {
  const graph = fakeGraph();
  const kv = fakePrefixKv();
  const lines: ConnectorLogLine[] = [];
  let held = findings;
  let drawn = 0;
  let generations = 0;
  let time = MIDNIGHT;
  return {
    graph,
    kv,
    lines,
    deps: {
      graph: graph.port,
      kv,
      findings: () => Promise.resolve({ findings: held, unreadableProjects: 0, unreadableFindings: 0 }),
      newTaskId: () => {
        drawn += 1;
        return `00000000-0000-4000-8000-${String(drawn).padStart(12, "0")}`;
      },
      newGeneration: () => {
        generations += 1;
        return `00000000-0000-4000-9000-${String(generations).padStart(12, "0")}`;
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

// What the log says of a connection id that is a text: its length and the kinds of its characters.
function textOf(length: number, kinds: { colon?: boolean; slash?: boolean; other?: boolean } = {}): unknown {
  return { type: "string", length, colon: false, slash: false, other: false, ...kinds };
}

const FIELDS_OF_A_CHANGE = ["action", "appId", "configProperties", "connectionId"];
const FIELDS_OF_A_RUN = ["appId", "connectionId", "connectorFormFields", "environmentId", "extensionKey", "scanId", "taskExecutionId", "taskId"];

// A change of a connection stores and schedules. It sends no document.
test("CREATED stores the connection with a new generation and a TaskInfo, schedules a full ingestion every 5 minutes, and sends no document", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(2));

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask).toEqual([
    { connectionId: "connection-1", scheduleInterval: { value: 5, timeUnit: "minutes" }, task: { taskType: "entity_ingestion_full", taskId: TASK_1 } },
  ]);
  expect(kv.entries()).toEqual(
    new Map<string, unknown>([
      [connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1 }],
      [`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" }],
    ]),
  );
  expect(graph.requests.setObjects).toEqual([]);
  expect(lines).toEqual([]);
});

test("the first documents of a connection are sent by the first run of its task", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(2));
  await onConnectionChange(deps, change("CREATED"));
  expect(graph.documentIdsOf("connection-1")).toEqual([]);

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(graph.documentIdsOf("connection-1")).toEqual([documentId(0), documentId(1)]);
});

// The type of a task is a value of the SDK.
test("the type of the scheduled task is the one that the SDK names a full ingestion of objects", async () => {
  const { deps, graph } = connectorOf([]);

  await onConnectionChange(deps, change("CREATED"));

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskType)).toEqual([types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL]);
});

// The task runner reads the TaskInfo, so it is there before a
// task can run.
test("the TaskInfo is written before the task is scheduled", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  const atTheSchedule: unknown[] = [];

  await onConnectionChange(
    {
      ...deps,
      graph: {
        ...graph.port,
        async scheduleOrUpdateTask(request) {
          atTheSchedule.push(await kv.get(`v1:twg:task:${request.task.taskId}`));
          return graph.port.scheduleOrUpdateTask(request);
        },
      },
    },
    change("CREATED"),
  );

  expect(atTheSchedule).toEqual([{ taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" }]);
});

// The same task id makes the call an update of the schedule.
test("UPDATED schedules the task of the connection again under the same id, and writes nothing", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const stored = kv.entries();

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(kv.entries()).toEqual(stored);
});

// Only CREATED makes a connection.
test("UPDATED of a connection that is not stored fails, stores nothing and schedules nothing", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(kv)).toEqual([]);
  expect(graph.requests.scheduleOrUpdateTask).toEqual([]);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "ConnectionGone" }]);
});

// A DELETED that wrote its tombstone and did not get further leaves the record of the connection.
test("UPDATED of a connection that has a tombstone schedules nothing", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await kv.set(tombstoneKeyOf("connection-1"), true);

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "ConnectionGone" }]);
});

// The generation is a new UUID at every CREATED.
// The task id stays, so the schedule is updated.
test("every CREATED draws a new generation, and keeps the task of the connection", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_2 });
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
});

test("CREATED after DELETED removes the tombstone and stores the connection anew", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("DELETED"));
  expect(keysOf(kv)).toEqual([tombstoneKeyOf("connection-1")]);

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_2}`]);
  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2 });
});

// Review of f1fc994, n1: one of the two writes the record of the connection, and the other takes
// what it wrote. Both succeed, both schedule under that task id, and one TaskInfo is stored.
test("two CREATED of one connection at the same time both succeed, store one connection and schedule one task id twice", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));

  const answers = await Promise.all([onConnectionChange(deps, change("CREATED")), onConnectionChange(deps, change("CREATED"))]);

  expect(answers).toEqual([{ success: true }, { success: true }]);
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1 });
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
});

// Review of f1fc994, n1: the CREATED that lost the write reads the record again, and that read
// fails. It schedules nothing and fails; the one that won is not touched by it.
test("of two CREATED at the same time, the one whose read after the conflict fails schedules nothing and fails", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  let conflicts = 0;
  let failedReads = 0;
  const failingAfterTheConflict: ConnectorDeps = {
    ...deps,
    kv: {
      ...kv,
      async set(key, value, opts) {
        try {
          await kv.set(key, value, opts);
        } catch (error) {
          conflicts += error instanceof KeyExistsError ? 1 : 0;
          throw error;
        }
      },
      get(key) {
        if (conflicts > failedReads && key === connectionKeyOf("connection-1")) {
          failedReads += 1;
          return Promise.reject(Object.assign(new Error("synthetic outage"), { name: "ForgeKvsError" }));
        }
        return kv.get(key);
      },
    },
  };

  const answers = await Promise.all([onConnectionChange(failingAfterTheConflict, change("CREATED")), onConnectionChange(failingAfterTheConflict, change("CREATED"))]);

  expect([conflicts, failedReads]).toEqual([1, 1]);
  expect(answers).toEqual([{ success: true }, COULD_NOT_COMPLETE]);
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1]);
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "ForgeKvsError" }]);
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
test("a schedule that Teamwork Graph refuses fails the change and is logged", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  graph.failEvery("scheduleOrUpdateTask");

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects).toEqual([]);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "GraphRefused", operation: "scheduleOrUpdateTask", status: 403 }]);
});

// Atlassian deletes the data of the graph. The
// connector has no call that deletes a document.
test("DELETED leaves a tombstone of the connection, removes what the connector stored for it, and asks Teamwork Graph for nothing", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(2));
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("CREATED", "connection-2"));
  await taskRunner(deps, run("scan-1", "execution-1"));
  await taskRunner(deps, run("scan-1", "execution-2", TASK_2, "connection-2"));
  // Review of bb92b43: scans of the last hour keep their keys, and DELETED removes these too.
  await taskRunner(deps, run("scan-2", "execution-3"));
  const before = keysOf(kv);
  expect(before).toContain(scanKeyOf("connection-1", "scan-1"));
  expect(before).toContain(scanKeyOf("connection-1", "scan-2"));
  // The numbers of its documents go too.
  expect(before).toContain(sequenceKeyOf("connection-1", documentId(0)));
  const sentBefore = graph.requests.setObjects.length;

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });

  const ofTheOtherConnection = before.filter((key) => key.includes(sha256("connection-2")) || key === `v1:twg:task:${TASK_2}`);
  expect(ofTheOtherConnection).toContain(sequenceKeyOf("connection-2", documentId(0)));
  expect(keysOf(kv)).toEqual([...ofTheOtherConnection, tombstoneKeyOf("connection-1")]);
  expect(kv.entries().get(tombstoneKeyOf("connection-1"))).toBe(true);
  expect(Object.keys(graph.requests).sort()).toEqual(["scheduleOrUpdateTask", "setObjects", "updateTaskStatus"]);
  expect(graph.requests.setObjects).toHaveLength(sentBefore);
  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(2);
});

// A run stores the key of its scan and the numbers of the documents that it sent,
// in the shards of those documents.
test("a run of the task stores the key of its scan and the numbers of its documents, and nothing else", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(3));
  await onConnectionChange(deps, change("CREATED"));
  const afterConnect = keysOf(kv);
  expect(afterConnect).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_1}`]);

  await taskRunner(deps, run("scan-1", "execution-1"));

  const numbers = [...new Set([0, 1, 2].map((index) => sequenceKeyOf("connection-1", documentId(index))))].sort();
  expect(keysOf(kv)).toEqual([connectionKeyOf("connection-1"), scanKeyOf("connection-1", "scan-1"), ...numbers, `v1:twg:task:${TASK_1}`]);
});

// DELETED writes the tombstone before it clears the state. A run that is
// under way reads the tombstone and the record before every batch.
test("DELETED writes the tombstone first, then deletes the TaskInfo and the record of the connection, and then its numbers and the keys of its scans", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await taskRunner(deps, run("scan-1", "execution-1"));
  const changes: string[][] = [];

  await onConnectionChange(
    {
      ...deps,
      kv: {
        ...kv,
        async set(key, value, opts) {
          changes.push(["set", key]);
          await kv.set(key, value, opts);
        },
        async delete(key) {
          changes.push(["delete", key]);
          await kv.delete(key);
        },
      },
    },
    change("DELETED"),
  );

  expect(changes.slice(0, 3)).toEqual([
    ["set", tombstoneKeyOf("connection-1")],
    ["delete", `v1:twg:task:${TASK_1}`],
    ["delete", connectionKeyOf("connection-1")],
  ]);
  // The 16 shards of the numbers, whichever of them are stored.
  const shards = Array.from({ length: 16 }, (_, index) => index.toString(16)).map((shard) => `v1:twg:sequence:${sha256("connection-1")}:${shard}`);
  expect(new Set(changes.slice(3).map(([change]) => change))).toEqual(new Set(["delete"]));
  expect(
    changes
      .slice(3)
      .map(([, key]) => key)
      .sort(),
  ).toEqual([scanKeyOf("connection-1", "scan-1"), ...shards]);
});

// A run that is past the check of its TaskInfo when the
// connection is deleted.
test("a run that is under way when its connection is deleted sends no further batch, and reports that the connection is gone", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const deletedAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await onConnectionChange(connector.deps, change("DELETED"));
        return answer;
      },
    },
  };

  expect(await taskRunner(deletedAfterTheFirstBatch, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
  expect(connector.graph.requests.updateTaskStatus.map((status) => [status.status, status.failureReason])).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines.at(-1)).toMatchObject({ handler: "taskRunner", error: "ConnectionGone" });
  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
});

test("DELETED of a connection that is not stored succeeds, and leaves its tombstone", async () => {
  const { deps, kv } = connectorOf([]);

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });
  expect(keysOf(kv)).toEqual([tombstoneKeyOf("connection-1")]);
});

// A request that is not understood is logged with the
// names of its fields, and with the type, the length and the kinds of characters of its connection
// id. The id itself is never logged.
test.each([
  {
    name: "an action that the connector does not know",
    request: change("PAUSED"),
    line: { fields: ["action"], request: "object", topLevelFields: FIELDS_OF_A_CHANGE, connectionId: textOf(12) },
  },
  {
    name: "no connection id",
    request: { action: "CREATED" },
    line: { fields: ["connectionId"], request: "object", topLevelFields: ["action"], connectionId: { type: "undefined" } },
  },
  {
    name: "an empty connection id",
    request: change("CREATED", ""),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_CHANGE, connectionId: textOf(0) },
  },
  {
    name: "a connection id of blanks, which the SDK refuses",
    request: change("CREATED", "  \t"),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_CHANGE, connectionId: textOf(3, { other: true }) },
  },
  {
    name: "a connection id of 1025 characters",
    request: change("CREATED", `synthetic:connection/${"c".repeat(1004)}`),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_CHANGE, connectionId: textOf(1025, { colon: true, slash: true }) },
  },
  {
    name: "a connection id that is a number",
    request: { action: "CREATED", connectionId: 7 },
    line: { fields: ["connectionId"], request: "object", topLevelFields: ["action", "connectionId"], connectionId: { type: "number" } },
  },
  {
    name: "a connection id that is a list",
    request: { action: "CREATED", connectionId: ["synthetic-secret"] },
    line: { fields: ["connectionId"], request: "object", topLevelFields: ["action", "connectionId"], connectionId: { type: "array" } },
  },
  {
    name: "the request under event.payload",
    request: { payload: change("CREATED") },
    line: { fields: ["action", "connectionId"], request: "object", topLevelFields: ["payload"], connectionId: { type: "undefined" } },
  },
  {
    name: "a field whose name is not a plain name",
    request: { action: "CREATED", "synthetic.person@example.org": "synthetic-secret" },
    line: { fields: ["connectionId"], request: "object", topLevelFields: ["action"], fieldsNotNamed: 1, connectionId: { type: "undefined" } },
  },
  { name: "no request", request: undefined, line: { fields: [], request: "undefined", topLevelFields: [], connectionId: { type: "undefined" } } },
  { name: "a request that is a text", request: "synthetic-secret", line: { fields: [], request: "string", topLevelFields: [], connectionId: { type: "undefined" } } },
])("a change with $name is refused, and the log says what came without a value of it", async ({ request, line }) => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));

  expect(await onConnectionChange(deps, request)).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "onConnectionChange", error: "RequestNotUnderstood", ...line }]);
  expect(JSON.stringify(lines)).not.toMatch(/synthetic|example\.org/);
  expect(graph.requests.scheduleOrUpdateTask).toEqual([]);
  expect(keysOf(kv)).toEqual([]);
});

// The id of the tenant was not one of letters, digits, dot, underscore and hyphen.
// The SDK sends an id in a header and takes any text that is not blank.
const ID_WITH_OTHER_CHARACTERS = "synthetic:cloud::connection/7f3a é=?#~";

test("a connection id with a colon, a slash and other characters is taken, and goes to Teamwork Graph as it came", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(2));

  expect(await onConnectionChange(deps, change("CREATED", ID_WITH_OTHER_CHARACTERS))).toEqual({ success: true });
  expect(await taskRunner(deps, run("scan-1", "execution-1", TASK_1, ID_WITH_OTHER_CHARACTERS))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.connectionId)).toEqual([ID_WITH_OTHER_CHARACTERS]);
  expect(new Set(graph.requests.setObjects.map((request) => request.connectionId))).toEqual(new Set([ID_WITH_OTHER_CHARACTERS]));
  expect(graph.requests.updateTaskStatus.map((request) => [request.connectionId, request.status])).toEqual([[ID_WITH_OTHER_CHARACTERS, "success"]]);
  expect(graph.documentIdsOf(ID_WITH_OTHER_CHARACTERS)).toEqual([documentId(0), documentId(1)]);
  expect(lines.map((line) => ("error" in line ? line.error : "synced"))).toEqual(["synced"]);
});

test("no key holds a connection id: the id is in the record of the connection and nowhere else in the storage", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED", ID_WITH_OTHER_CHARACTERS));
  await taskRunner(deps, run("scan-1", "execution-1", TASK_1, ID_WITH_OTHER_CHARACTERS));

  const stored = kv.entries();
  expect([...stored.keys()]).toEqual([
    connectionKeyOf(ID_WITH_OTHER_CHARACTERS),
    scanKeyOf(ID_WITH_OTHER_CHARACTERS, "scan-1"),
    sequenceKeyOf(ID_WITH_OTHER_CHARACTERS, documentId(0)),
    `v1:twg:task:${TASK_1}`,
  ]);
  expect([...stored.keys()].filter((key) => !/^v1:twg:(connection:[0-9a-f]{64}|scan:[0-9a-f]{64}:[0-9a-f]{64}|sequence:[0-9a-f]{64}:[0-9a-f]|task:[0-9a-f-]{36})$/.test(key))).toEqual([]);
  expect(stored.get(connectionKeyOf(ID_WITH_OTHER_CHARACTERS))).toEqual({ connectionId: ID_WITH_OTHER_CHARACTERS, taskId: TASK_1, generation: GENERATION_1 });
  expect([...stored].filter(([, value]) => JSON.stringify(value).includes("synthetic")).map(([key]) => key)).toEqual([connectionKeyOf(ID_WITH_OTHER_CHARACTERS)]);
});

test("a connection id of 1024 characters is taken", async () => {
  const { deps, graph } = connectorOf([]);
  const longest = `synthetic:connection/${"c".repeat(1003)}`;

  expect(await onConnectionChange(deps, change("CREATED", longest))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.connectionId)).toEqual([longest]);
});

test("DELETED of a connection whose id has other characters removes what was stored for it", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED", ID_WITH_OTHER_CHARACTERS));
  await taskRunner(deps, run("scan-1", "execution-1", TASK_1, ID_WITH_OTHER_CHARACTERS));

  expect(await onConnectionChange(deps, change("DELETED", ID_WITH_OTHER_CHARACTERS))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual([tombstoneKeyOf(ID_WITH_OTHER_CHARACTERS)]);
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
  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", accepted: 250, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
});

// Spec, "Sinkron penuh": the log holds the numbers of accepted and rejected objects and nothing
// of an object.
test("documents that are rejected are recorded as a number in the log", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(5));
  connector.graph.rejectDocuments([documentId(1), documentId(4)]);

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", accepted: 3, rejected: 2, unreadableProjects: 0, unreadableFindings: 0 });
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
    { scanId: "scan-1", taskExecutionId: "execution-1", connectionId: "connection-1", status: "failure", failureReason: "UNAUTHORIZED", task: { taskId: TASK_1 } },
  ]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status: 403, accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
});

// The reason of a failure follows the HTTP status with
// which Teamwork Graph refused setObjects. The reasons are those of TaskStatusUpdateRequest of
// the SDK.
test.each([
  { status: 401, failureReason: "UNAUTHORIZED" },
  { status: 403, failureReason: "UNAUTHORIZED" },
  { status: 429, failureReason: "RATE_LIMITED" },
  { status: 400, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 404, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 413, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 500, failureReason: "RETRYABLE_ERROR" },
  { status: 503, failureReason: "RETRYABLE_ERROR" },
])("a sync that Teamwork Graph refuses with HTTP $status reports the failure $failureReason", async ({ status, failureReason }) => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  graph.failEvery("setObjects", status);

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason])).toEqual([["failure", failureReason]]);
  expect(lines.at(-1)).toMatchObject({ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status });
});

test("a refusal without an HTTP status reports the failure RETRYABLE_ERROR", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const refusedWithoutAStatus: ConnectorDeps = {
    ...deps,
    graph: { ...graph.port, setObjects: () => Promise.resolve({ success: false, error: "Failed to set objects: synthetic", originalError: new Error("synthetic") }) },
  };

  expect(await taskRunner(refusedWithoutAStatus, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason])).toEqual([["failure", "RETRYABLE_ERROR"]]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 });
});

// A sync of which Teamwork Graph took no document did not
// do its work, and no later try sends other documents.
test("a run in which every document is rejected reports the failure NON_RETRYABLE_ERROR, and the log has the numbers", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(2));
  connector.graph.rejectDocuments([documentId(0), documentId(1)]);

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason])).toEqual([["failure", "NON_RETRYABLE_ERROR"]]);
  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", error: "EveryDocumentRejected", accepted: 0, rejected: 2, unreadableProjects: 0, unreadableFindings: 0 });
});

test("a run whose second batch is refused logs what the first batch counted", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(150));
  connector.graph.rejectDocuments([documentId(3)]);
  const refusedAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        connector.graph.failEvery("setObjects");
        return answer;
      },
    },
  };

  expect(await taskRunner(refusedAfterTheFirstBatch, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.lines.at(-1)).toEqual({ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status: 403, accepted: 99, rejected: 1, unreadableProjects: 0, unreadableFindings: 0 });
});

test("an error of the read of the findings reports failure too", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  expect(await taskRunner({ ...deps, findings: () => Promise.reject(new TypeError("synthetic")) }, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason])).toEqual([["failure", "RETRYABLE_ERROR"]]);
  expect(lines.at(-1)).toEqual({ handler: "taskRunner", error: "TypeError" });
});

// The name of an error is a text of whoever threw it. The
// log has it only when it is a known name.
test("an error whose name is an e-mail address is logged as UnexpectedError, in a change and in a run", async () => {
  const { deps, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  const withSuchAName = (): Promise<never> => Promise.reject(Object.assign(new Error("synthetic"), { name: "synthetic.person@example.org" }));

  await onConnectionChange({ ...deps, kv: { ...kv, get: withSuchAName } }, change("UPDATED"));
  await taskRunner({ ...deps, findings: withSuchAName }, run("scan-1", "execution-1"));

  expect(lines).toEqual([
    { handler: "onConnectionChange", error: "UnexpectedError" },
    { handler: "taskRunner", error: "UnexpectedError" },
  ]);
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

function errorNamed(name: string): Error {
  return Object.assign(new Error("synthetic outage"), { name });
}

// Forge delivers a scan at least once, and a failure that
// a second delivery reports replaces the success of the first. The scan of a second delivery is
// done, so what fails while old keys are deleted is logged and the delivery reports success.
test.each<{ step: string; failing: (kv: ConnectorKv, outage: Error) => ConnectorKv; thrown: Error; logged: string }>([
  {
    step: "the query of the keys",
    failing: (kv, outage) => ({ ...kv, keysWithPrefix: () => Promise.reject(outage) }),
    thrown: errorNamed("ForgeKvsError"),
    logged: "ForgeKvsError",
  },
  {
    step: "the read of a key",
    failing: (kv, outage) => ({ ...kv, get: (key) => (key.startsWith(scanPrefixOf("connection-1")) ? Promise.reject(outage) : kv.get(key)) }),
    thrown: errorNamed("synthetic.person@example.org"),
    logged: "UnexpectedError",
  },
  {
    step: "the delete of a key",
    failing: (kv, outage) => ({ ...kv, delete: (key) => (key.startsWith(scanPrefixOf("connection-1")) ? Promise.reject(outage) : kv.delete(key)) }),
    thrown: new TypeError("synthetic outage"),
    logged: "TypeError",
  },
])("a second delivery of a scan reports success when $step fails while old keys are deleted, and the failure is logged", async ({ failing, thrown, logged }) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const withAnOutage: ConnectorDeps = { ...connector.deps, kv: failing(connector.kv, thrown) };
  const syncsBefore = connector.graph.requests.setObjects.length;
  const linesBefore = connector.lines.length;

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  // The key of a scan of more than an hour ago, which the second delivery finds to delete.
  await connector.kv.set(scanKeyOf("connection-1", "scan-0"), "2026-12-17T22:00:00.000Z");
  expect(await taskRunner(withAnOutage, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(connector.graph.requests.updateTaskStatus.map((request) => [request.scanId, request.taskExecutionId, request.status, request.failureReason])).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(connector.graph.requests.setObjects.length).toBe(syncsBefore + 1);
  expect(connector.lines.slice(linesBefore)).toEqual([
    { handler: "taskRunner", accepted: 1, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 },
    { handler: "taskRunner", error: logged, step: "forgetOldScans" },
  ]);
  expect(JSON.stringify(connector.lines)).not.toMatch(/example.org|outage/);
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

// A value that this version does not write, as true was by development 3.0.0 (bb92b43).
test("a scan key whose value is no time counts as old", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await connector.kv.set(scanKeyOf("connection-1", "scan-of-another-version"), true);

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
  {
    name: "no scan id",
    request: { connectionId: "connection-1", taskId: TASK_1, taskExecutionId: "execution-1" },
    line: { fields: ["scanId"], request: "object", topLevelFields: ["connectionId", "taskExecutionId", "taskId"], connectionId: textOf(12) },
  },
  {
    name: "a task id that is no UUID",
    request: run("scan-1", "execution-1", "contextguard:sync"),
    line: { fields: ["taskId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(12) },
  },
  {
    name: "an empty execution id",
    request: run("scan-1", ""),
    line: { fields: ["taskExecutionId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(12) },
  },
  {
    name: "a scan id of more than 512 characters",
    request: run("s".repeat(513), "execution-1"),
    line: { fields: ["scanId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(12) },
  },
  {
    name: "an empty connection id",
    request: run("scan-1", "execution-1", TASK_1, ""),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(0) },
  },
  {
    name: "a connection id of 1025 characters",
    request: run("scan-1", "execution-1", TASK_1, `synthetic:connection/${"c".repeat(1004)}`),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(1025, { colon: true, slash: true }) },
  },
])("a run with $name is refused without a call of Teamwork Graph, and the log says what came without a value of it", async ({ request, line }) => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));

  expect(await taskRunner(deps, request)).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "taskRunner", error: "RequestNotUnderstood", ...line }]);
  expect(JSON.stringify(lines)).not.toContain("synthetic");
  expect(graph.requests.updateTaskStatus).toEqual([]);
  expect(graph.requests.setObjects).toEqual([]);
});

test("a stored connection that is not what the connector wrote fails the change and names the key", async () => {
  const { deps, kv, lines } = connectorOf(findingsForGraph(1));
  await kv.set(connectionKeyOf("connection-1"), { synthetic: "not a connection" });

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(lines).toEqual([{ handler: "onConnectionChange", error: "ConnectorStateUnreadable", key: connectionKeyOf("connection-1") }]);
});

function statusesOf(graph: FakeGraph): unknown[] {
  return graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason]);
}

// Review of e461949, M5: the order that the reviewer reproduced. A run of the task is past the
// check of its TaskInfo. UPDATED has begun and is held before its first read. DELETED ends.
// UPDATED goes on, and then the run. In e461949 UPDATED stored a connection and a TaskInfo
// again, and the run tried its three batches.
test("an UPDATED that goes on after DELETED brings nothing of the connection back, and the run that was under way sends no batch", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const readOfTheRun = gate();
  const firstReadOfUpdated = gate();
  const read = connector.deps.findings;

  const running = taskRunner({ ...connector.deps, findings: () => readOfTheRun.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfTheRun.reached;
  const updated = onConnectionChange({ ...connector.deps, kv: { ...connector.kv, get: (key) => firstReadOfUpdated.pass().then(() => connector.kv.get(key)) } }, change("UPDATED"));
  await firstReadOfUpdated.reached;
  expect(await onConnectionChange(connector.deps, change("DELETED"))).toEqual({ success: true });
  firstReadOfUpdated.open();
  expect(await updated).toEqual(COULD_NOT_COMPLETE);
  readOfTheRun.open();
  expect(await running).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(connector.graph.requests.setObjects).toEqual([]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines).toEqual([
    { handler: "onConnectionChange", error: "ConnectionGone" },
    { handler: "taskRunner", error: "ConnectionGone", accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 },
  ]);
});

// Review of e461949, M5: DELETED after the run checked its TaskInfo and before the run wrote
// anything, on a site without a finding. In e461949 the run stored the key of its scan and
// reported success.
test("a run whose connection is deleted right after the check of its TaskInfo stores nothing and does not report success, also without a finding", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  let deleted = false;
  const deletedAfterTheTaskInfo: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        const stored = await connector.kv.get(key);
        if (key === `v1:twg:task:${TASK_1}` && !deleted) {
          deleted = true;
          await onConnectionChange(connector.deps, change("DELETED"));
        }
        return stored;
      },
    },
  };

  expect(await taskRunner(deletedAfterTheTaskInfo, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines).toEqual([{ handler: "taskRunner", error: "ConnectionGone" }]);
});

test("a run without a finding whose connection is deleted while it reads stores nothing and does not report success", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  const read = connector.deps.findings;
  const deletedWhileItReads: ConnectorDeps = {
    ...connector.deps,
    findings: async () => {
      await onConnectionChange(connector.deps, change("DELETED"));
      return read();
    },
  };

  expect(await taskRunner(deletedWhileItReads, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
});

// The run holds the generation of its start. A connection that was deleted
// and created again while the run was under way is stored and has no tombstone, and is not the
// connection of the run.
test("a run whose connection is deleted and created again while it runs sends no further batch", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const createdAgainAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await onConnectionChange(connector.deps, change("DELETED"));
        await onConnectionChange(connector.deps, change("CREATED"));
        return answer;
      },
    },
  };

  expect(await taskRunner(createdAgainAfterTheFirstBatch, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines.at(-1)).toMatchObject({ handler: "taskRunner", error: "ConnectionGone" });
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toMatchObject({ generation: GENERATION_2 });
});

// The task of the run is the one that the record of the connection names.
test("a run of a task that the record of its connection does not name sends nothing", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_1 });

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects).toEqual([]);
  expect(statusesOf(graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(lines).toEqual([{ handler: "taskRunner", error: "ConnectionGone" }]);
});
