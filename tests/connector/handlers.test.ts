import { ForgeKvsAPIError } from "@forge/kvs";
import { graph as sdkOfTeamworkGraph, types } from "@forge/teamwork-graph";
import { expect, test } from "vitest";

import { onConnectionChange, taskRunner, type ConnectorAnswer, type ConnectorDeps, type ConnectorLogLine } from "../../src/connector/handlers";
import type { FindingForGraph } from "../../src/connector/map";
import { SiteUrlUnavailable } from "../../src/connector/site-url";
import type { ConnectorKv } from "../../src/connector/ports";
import { connectionKeyOf, leaseKeyOf, runSequenceKeyOf, scanKeyOf, sha256, shardKeysOfVersion5Of, tombstoneKeyOf, tombstoneKeyOfVersion4Of } from "../helpers/connector-keys";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { gate, type Gate } from "../helpers/gate";
import { documentId, findingsForGraph } from "../helpers/graph-findings";

// The text of a failure that has no text of its own.
const COULD_NOT_COMPLETE = { success: false, message: "ContextGuard could not complete this request. Try again." };

const TASK_1 = "00000000-0000-4000-8000-000000000001";
const TASK_2 = "00000000-0000-4000-8000-000000000002";
const GENERATION_1 = "00000000-0000-4000-9000-000000000001";
const GENERATION_2 = "00000000-0000-4000-9000-000000000002";

type Connector = { deps: ConnectorDeps; graph: FakeGraph; kv: FakePrefixKv; lines: ConnectorLogLine[]; holds(findings: FindingForGraph[]): void; at(time: string): void };

const MIDNIGHT = "2026-12-18T00:00:00.000Z";

// The number of the window of 16 minutes of the lease in which MIDNIGHT is, and at whose start it
// is (src/connector/lease.ts).
const WINDOW_OF_MIDNIGHT = 1872450;

// The connector of a site whose projects hold these findings. The ids of new tasks are TASK_1,
// TASK_2 and so on, the new generations GENERATION_1, GENERATION_2 and so on, and the ids of
// DELETED deleted-1, deleted-2 and so on, in the order in which they are drawn. The clock stands at
// MIDNIGHT until a test sets it or a pause moves it on.
function connectorOf(findings: FindingForGraph[]): Connector {
  const graph = fakeGraph();
  const kv = fakePrefixKv();
  const lines: ConnectorLogLine[] = [];
  let held = findings;
  let drawn = 0;
  let generations = 0;
  let owners = 0;
  let deleted = 0;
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
      newLeaseOwner: () => {
        owners += 1;
        return `owner-${String(owners)}`;
      },
      newTombstoneId: () => {
        deleted += 1;
        return `deleted-${String(deleted)}`;
      },
      now: () => time,
      // A read that is tried again does not wait in a test. The
      // clock goes on by the pause, so the tries of a lease end at their time.
      pause: (ms) => {
        time = new Date(Date.parse(time) + ms).toISOString();
        return Promise.resolve();
      },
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

// A lease of connection-1 that a run which stopped at the time limit of its function left behind
// at MIDNIGHT: it holds until 16 minutes after it (src/connector/lease.ts).
async function leaseLeftBehind(kv: FakePrefixKv): Promise<void> {
  await kv.setExpiring(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT), { owner: "a run that stopped", until: 1797552960000 }, { hours: 1 });
}

// A DELETED that begins while a run holds the lease of connection-1. It writes its
// tombstone at once, and tries the lease again once the test says that the run has ended.
type DeletedDuringARun = { begin(): Promise<void>; afterTheRun(): Promise<ConnectorAnswer> };

function deletedDuringARun(connector: Connector): DeletedDuringARun {
  const runEnded = gate();
  let markWritten: () => void = () => undefined;
  const tombstoneWritten = new Promise<void>((resolve) => {
    markWritten = resolve;
  });
  let answer: Promise<ConnectorAnswer> | undefined;
  const deps: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async set(key, value, opts) {
        await connector.kv.set(key, value, opts);
        if (key === tombstoneKeyOf("connection-1")) {
          markWritten();
        }
      },
    },
    pause: () => runEnded.pass(),
  };
  return {
    async begin() {
      answer = onConnectionChange(deps, change("DELETED"));
      await tombstoneWritten;
    },
    afterTheRun() {
      runEnded.open();
      if (answer === undefined) {
        throw new Error("the DELETED did not begin");
      }
      return answer;
    },
  };
}

// What the log says of a connection id that is a text: its length and the kinds of its characters.
function textOf(length: number, kinds: { colon?: boolean; slash?: boolean; other?: boolean } = {}): unknown {
  return { type: "string", length, colon: false, slash: false, other: false, ...kinds };
}

const FIELDS_OF_A_CHANGE = ["action", "appId", "configProperties", "connectionId"];
const FIELDS_OF_A_RUN = ["appId", "connectionId", "connectorFormFields", "environmentId", "extensionKey", "scanId", "taskExecutionId", "taskId"];

// A change of a connection stores and schedules. It sends no document.
test("CREATED stores the connection with a new generation and a TaskInfo, schedules a full ingestion at the requested interval of 5 minutes, and sends no document", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(2));

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(graph.requests.scheduleOrUpdateTask).toEqual([
    { connectionId: "connection-1", scheduleInterval: { value: 5, timeUnit: "minutes" }, task: { taskType: "entity_ingestion_full", taskId: TASK_1 } },
  ]);
  expect(kv.entries()).toEqual(
    new Map<string, unknown>([
      [connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: 1797552000000, tombstonesSeen: 0 }],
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

// Review of 7a9eef4, Minor 2: a CREATED whose write of the TaskInfo failed has stored the
// connection and scheduled nothing. In 7a9eef4 an UPDATED after it scheduled the task, and every
// run of it then failed with ENTITY_NOT_FOUND. UPDATED schedules only
// a task whose TaskInfo is stored and names the connection, and still writes nothing.
test("UPDATED after a CREATED whose TaskInfo was not written fails, schedules nothing and writes nothing", async () => {
  const connector = connectorOf(findingsForGraph(1));
  const outage = new Error("synthetic outage of the storage");
  const taskInfoFails: ConnectorDeps = {
    ...connector.deps,
    kv: { ...connector.kv, set: (key, value, opts) => (key === `v1:twg:task:${TASK_1}` ? Promise.reject(outage) : connector.kv.set(key, value, opts)) },
  };
  expect(await onConnectionChange(taskInfoFails, change("CREATED"))).toEqual(COULD_NOT_COMPLETE);
  const stored = connector.kv.entries();
  expect([...stored.keys()]).toEqual([connectionKeyOf("connection-1")]);

  expect(await onConnectionChange(connector.deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.scheduleOrUpdateTask).toEqual([]);
  expect(connector.kv.entries()).toEqual(stored);
  expect(connector.lines).toEqual([
    { handler: "onConnectionChange", error: "Error" },
    { handler: "onConnectionChange", error: "TaskNotKnown" },
  ]);
});

test("UPDATED of a connection whose TaskInfo names another connection fails and schedules nothing", async () => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-2"), taskType: "entity_ingestion_full" });

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "TaskNotKnown" }]);
});

// Review of 796b835, Minor 2 (new): a TaskInfo under the key of task 1 whose own task id is task
// 2 named the right connection, and UPDATED scheduled task 1 and its run synced.
// The task id in the TaskInfo is the task id of its key.
test.each([
  {
    name: "UPDATED fails and schedules nothing",
    act: (deps: ConnectorDeps) => onConnectionChange(deps, change("UPDATED")),
    line: { handler: "onConnectionChange", error: "TaskNotKnown" },
    statuses: [],
  },
  {
    name: "a run of the task is reported as not found and syncs nothing",
    act: (deps: ConnectorDeps) => taskRunner(deps, run("scan-1", "execution-1")),
    line: { handler: "taskRunner", error: "TaskNotKnown" },
    statuses: [["failure", "ENTITY_NOT_FOUND"]],
  },
])("with a TaskInfo whose task id is not that of its key, $name", async ({ act, line, statuses }) => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_2, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });

  expect(await act(deps)).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(graph.requests.setObjects).toEqual([]);
  expect(statusesOf(graph)).toEqual(statuses);
  expect(lines).toEqual([line]);
});

// A DELETED that wrote its tombstone and did not get further leaves the record of the connection.
// The tombstone of development 4.0.0 to 5.2.0 holds no time, and counts against a
// record that has none either, which is one of those versions.
test.each([
  {
    tombstone: "the tombstone of a DELETED at the time of the CREATED",
    leave: (kv: FakePrefixKv) => kv.set(tombstoneKeyOf("connection-1"), { deletedAt: 1797552000000 }),
  },
  {
    tombstone: "the tombstone of development 5.2.0, on a record of that version",
    leave: async (kv: FakePrefixKv) => {
      await kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1 });
      await kv.set(tombstoneKeyOfVersion4Of("connection-1"), true);
    },
  },
])("UPDATED of a connection that has $tombstone schedules nothing", async ({ leave }) => {
  const { deps, graph, kv, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));
  await leave(kv);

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

  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_2, createdAt: 1797552000000, tombstonesSeen: 0 });
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
});

test("CREATED a minute after DELETED stores the connection anew, and the tombstone stays", async () => {
  const connector = connectorOf(findingsForGraph(1));
  const { deps, kv } = connector;
  await onConnectionChange(deps, change("CREATED"));
  await onConnectionChange(deps, change("DELETED"));
  expect(keysOf(kv)).toEqual([tombstoneKeyOf("connection-1")]);
  connector.at("2026-12-18T00:01:00.000Z");

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_2}`, tombstoneKeyOf("connection-1")]);
  // The record holds the time of its CREATED and how many tombstones it read, so
  // only a tombstone at a later place counts against it, and only one of a DELETED that was not
  // 30 seconds before it.
  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: 1797552060000, tombstonesSeen: 1 });
});

// What DELETED of development 4.0.0 to 5.2.0 wrote as a tombstone, before CREATED
// began (review of 8bb186e, Minor 4: not 3.0.0, which wrote no tombstone).
// CREATED deletes no tombstone, and that tombstone counts only against a record
// without a time, which is one of those versions.
test("CREATED after a tombstone that an earlier version wrote without a time stores the connection, and leaves that tombstone", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(1));
  await kv.set(tombstoneKeyOfVersion4Of("connection-1"), true);

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_1}`, tombstoneKeyOfVersion4Of("connection-1")]);
  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual({ success: true });
});

// Review of e461949, M5, and of 796b835, Minor 1 (old): the order that the reviewer reproduced. A
// CREATED was held, a DELETED of the same connection came, and the CREATED went on. In 796b835 it
// deleted the tombstone of that DELETED, and when Teamwork Graph refused its schedule with HTTP
// 404, the record of the connection and its TaskInfo stayed. CREATED
// reads the tombstone and the record under the lease of the connection, and DELETED clears the
// state under the lease after it wrote its tombstone. A tombstone that was written less than 30
// seconds before CREATED began, by the clocks of the two (as for the lease, src/connector/lease.ts),
// is of a DELETED that overlaps it: CREATED fails and touches nothing. A CREATED that decided before
// the tombstone was written stored the connection, and DELETED clears it.
test.each([
  { name: "at its first read", heldAt: "first read", clockOfDeleted: MIDNIGHT, schedules: 0, line: { handler: "onConnectionChange", error: "ConnectionGone" } },
  {
    name: "at its first read, with a DELETED whose clock is 29.999 seconds behind",
    heldAt: "first read",
    clockOfDeleted: "2026-12-17T23:59:30.001Z",
    schedules: 0,
    line: { handler: "onConnectionChange", error: "ConnectionGone" },
  },
  {
    name: "after its write of the record",
    heldAt: "write of the record",
    clockOfDeleted: MIDNIGHT,
    schedules: 1,
    line: { handler: "onConnectionChange", error: "GraphRefused", operation: "scheduleOrUpdateTask", status: 404 },
  },
])("a CREATED that is held $name while a DELETED comes leaves only the tombstone of that DELETED", async ({ heldAt, clockOfDeleted, schedules, line }) => {
  const connector = connectorOf(findingsForGraph(1));
  connector.graph.failEvery("scheduleOrUpdateTask", 404);
  const pauseOfDeleted = gate();
  const held = gate();
  let holds = 1;
  const holdOnce = async (): Promise<void> => {
    if (holds > 0) {
      holds -= 1;
      await held.pass();
    }
  };
  const heldCreated: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        if (heldAt === "first read") {
          await holdOnce();
        }
        return connector.kv.get(key);
      },
      async set(key, value, opts) {
        await connector.kv.set(key, value, opts);
        if (heldAt === "write of the record" && key === connectionKeyOf("connection-1")) {
          await holdOnce();
        }
      },
    },
  };

  const created = onConnectionChange(heldCreated, change("CREATED"));
  await held.reached;
  const deleted = onConnectionChange({ ...connector.deps, now: () => clockOfDeleted, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([deleted, pauseOfDeleted.reached]);
  held.open();
  expect(await created).toEqual(COULD_NOT_COMPLETE);
  pauseOfDeleted.open();

  expect(await deleted).toEqual({ success: true });
  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(schedules);
  expect(connector.lines).toEqual([line]);
});

// A tombstone that was written less than 30 seconds before CREATED
// began counts as one of a DELETED that overlaps it. CREATED cannot tell a DELETED in its middle,
// by a clock that is behind, from a DELETED that ended less than 30 seconds before it began, so it
// fails for both, and touches nothing.
test.each([
  { after: "29 seconds", at: "2026-12-18T00:00:29.000Z", answer: COULD_NOT_COMPLETE, keys: [tombstoneKeyOf("connection-1")], schedules: 1 },
  { after: "30 seconds", at: "2026-12-18T00:00:30.000Z", answer: { success: true }, keys: [connectionKeyOf("connection-1"), `v1:twg:task:${TASK_2}`, tombstoneKeyOf("connection-1")], schedules: 2 },
])("a CREATED $after after a DELETED of the same connection, by the same clock, answers as a reconnect may", async ({ at, answer, keys, schedules }) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("DELETED"));
  connector.at(at);

  expect(await onConnectionChange(connector.deps, change("CREATED"))).toEqual(answer);

  expect(keysOf(connector.kv)).toEqual(keys);
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(schedules);
});

// Review of f1fc994, n1: two CREATED of one connection at the same time. They come
// one after the other under the lease, so the second takes the record that the first wrote, with
// its task id, and draws a new generation. Its pause lets the first end before it tries again.
test("two CREATED of one connection at the same time come one after the other, both succeed, and schedule one task id twice", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  const waitingForTheOther: ConnectorDeps = {
    ...deps,
    pause: () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      }),
  };

  const answers = await Promise.all([onConnectionChange(waitingForTheOther, change("CREATED")), onConnectionChange(waitingForTheOther, change("CREATED"))]);

  expect(answers).toEqual([{ success: true }, { success: true }]);
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
  expect(kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_2, createdAt: 1797552000000, tombstonesSeen: 0 });
  expect(keysOf(kv).filter((key) => key.startsWith("v1:twg:task:"))).toEqual([`v1:twg:task:${TASK_1}`]);
});

// Review of 8bb186e, Minor 1 (old): the order that the reviewer reproduced. A first DELETED left
// its tombstone. A minute later CREATED A read that tombstone, and the answer to the read was
// held. CREATED B began, and a second DELETED wrote its tombstone, cleared the state and
// succeeded. A went on with the tombstone of the first DELETED, deleted the key that held the
// tombstone of the second by then, and stored the connection; B found no tombstone and stored it
// too. The second DELETED writes its tombstone at the next place, and CREATED reads
// the places up to the first that is empty, so B finds it and fails. Of B and the second DELETED,
// either can take the lease first after A. A reads places 0 to 7
// together, so it read place 1 empty before the second DELETED wrote it. It stores its connection,
// which that tombstone counts against from its write on (I1), and its schedule is refused.
test.each([{ first: "the second DELETED" }, { first: "B" }])("a CREATED that read an older tombstone while a second DELETED came brings nothing back, when $first takes the lease first after it", async ({ first }) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("DELETED"));
  connector.graph.failEvery("scheduleOrUpdateTask", 404);
  connector.at("2026-12-18T00:01:01.000Z");
  const answerOfTheOlderTombstone = gate();
  let held = false;
  const createdA: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        const stored = await connector.kv.get(key);
        if (key === tombstoneKeyOf("connection-1") && !held) {
          held = true;
          await answerOfTheOlderTombstone.pass();
        }
        return stored;
      },
    },
  };
  const pauseOfB = gate();
  const pauseOfDeleted = gate();

  const a = onConnectionChange(createdA, change("CREATED"));
  await answerOfTheOlderTombstone.reached;
  const b = onConnectionChange({ ...connector.deps, pause: () => pauseOfB.pass() }, change("CREATED"));
  const deleted = onConnectionChange({ ...connector.deps, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([Promise.all([pauseOfB.reached, pauseOfDeleted.reached]), Promise.all([b, deleted])]);
  answerOfTheOlderTombstone.open();
  expect(await a).toEqual(COULD_NOT_COMPLETE);
  if (first === "B") {
    pauseOfB.open();
    expect(await b).toEqual(COULD_NOT_COMPLETE);
  }
  pauseOfDeleted.open();
  expect(await deleted).toEqual({ success: true });
  const schedulesWhenDeleted = connector.graph.requests.scheduleOrUpdateTask.length;
  pauseOfB.open();
  expect(await b).toEqual(COULD_NOT_COMPLETE);

  expect(connector.kv.entries()).toEqual(
    new Map([
      [tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: 1797552000000 }],
      [tombstoneKeyOf("connection-1", 1), { id: "deleted-2", deletedAt: 1797552061000 }],
    ]),
  );
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(schedulesWhenDeleted);
  expect(connector.lines).toEqual([
    { handler: "onConnectionChange", error: "GraphRefused", operation: "scheduleOrUpdateTask", status: 404 },
    { handler: "onConnectionChange", error: "ConnectionGone" },
  ]);
});

// Review of 8bb186e, Minor 1 (new): the order that the reviewer reproduced, by one clock. CREATED A
// began 29.9 seconds after a DELETED, found its tombstone too new and began to undo what it had
// written; the answer to its read of the generation was held. CREATED B began at 30.1 seconds,
// stored a new generation, deleted the tombstone and was scheduled. A went on and deleted the
// record and the TaskInfo of B, and every run of the task of B found no TaskInfo.
// CREATED decides under the lease before it writes anything, so it has nothing to
// undo. A is held at its first read after the tombstone, which finds the next place empty.
test("a CREATED that finds the tombstone too new leaves the connection of a later CREATED as it stored it", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("DELETED"));
  const readAfterTheTombstone = gate();
  let tombstoneRead = false;
  let held = false;
  const createdA: ConnectorDeps = {
    ...connector.deps,
    now: () => "2026-12-18T00:00:29.900Z",
    kv: {
      ...connector.kv,
      async get(key) {
        const stored = await connector.kv.get(key);
        if (tombstoneRead && !held) {
          held = true;
          await readAfterTheTombstone.pass();
        }
        tombstoneRead ||= key === tombstoneKeyOf("connection-1");
        return stored;
      },
    },
  };
  const pauseOfB = gate();

  const a = onConnectionChange(createdA, change("CREATED"));
  await readAfterTheTombstone.reached;
  const b = onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:30.100Z", pause: () => pauseOfB.pass() }, change("CREATED"));
  await Promise.race([b, pauseOfB.reached]);
  readAfterTheTombstone.open();
  expect(await a).toEqual(COULD_NOT_COMPLETE);
  pauseOfB.open();
  expect(await b).toEqual({ success: true });

  expect(connector.kv.entries()).toEqual(
    new Map<string, unknown>([
      [connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: 1797552030100, tombstonesSeen: 1 }],
      [`v1:twg:task:${TASK_2}`, { taskId: TASK_2, connection: sha256("connection-1"), taskType: "entity_ingestion_full" }],
      [tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: 1797552000000 }],
    ]),
  );
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "ConnectionGone" }]);
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1", TASK_2))).toEqual({ success: true });
  expect(connector.graph.requests.setObjects).toHaveLength(1);
});

// The order that the reviewer reproduced, with the
// clocks of both CREATED 11 or 29 seconds ahead of that of the DELETED. The write of the tombstone
// of DELETED D is held. CREATED A begins 29.9 seconds after D by its clock, and its request for the
// lease is held; CREATED B begins 0.2 seconds after A, gets the lease, stores its connection and is
// scheduled. Then A gets the lease, and then D stores its tombstone and gets the lease. The
// tombstone counts against A and not against B. In 2758a31 A stored its own connection over that
// of B, D cleared it, and the run of the task of B found no TaskInfo.
test.each([
  { ahead: 11, aBegins: 18_900, bBegins: 19_100 },
  { ahead: 29, aBegins: 900, bBegins: 1_100 },
])("an older CREATED that gets the lease after a newer one keeps the newer connection, which a DELETED before both leaves live, with clocks $ahead seconds ahead", async ({ ahead, aBegins, bBegins }) => {
  const connector = connectorOf(findingsForGraph(7));
  connector.at("2026-12-17T23:59:00.000Z");
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.at(MIDNIGHT);
  const byTheClockOfACreated = (afterD: number) => () => new Date(Date.parse(MIDNIGHT) + afterD + ahead * 1000).toISOString();
  const tombstoneOfD = gate();
  const leaseOfA = gate();

  const d = onConnectionChange(
    {
      ...connector.deps,
      kv: {
        ...connector.kv,
        async set(key, value, opts) {
          if (key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
            await tombstoneOfD.pass();
          }
          await connector.kv.set(key, value, opts);
        },
      },
    },
    change("DELETED"),
  );
  await Promise.race([tombstoneOfD.reached, d]);
  const a = onConnectionChange(
    {
      ...connector.deps,
      now: byTheClockOfACreated(aBegins),
      kv: {
        ...connector.kv,
        async setExpiring(key, value, opts) {
          await leaseOfA.pass();
          await connector.kv.setExpiring(key, value, opts);
        },
      },
    },
    change("CREATED"),
  );
  await Promise.race([leaseOfA.reached, a]);
  expect(await onConnectionChange({ ...connector.deps, now: byTheClockOfACreated(bBegins) }, change("CREATED"))).toEqual({ success: true });
  leaseOfA.open();
  expect(await a).toEqual({ success: true });
  tombstoneOfD.open();
  expect(await d).toEqual({ success: true });

  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_2, createdAt: 1797552030100, tombstonesSeen: 0 });
  expect(connector.graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1, TASK_1]);
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.flatMap((request) => request.objects)).toHaveLength(7);
  expect(connector.lines).toEqual([{ handler: "taskRunner", accepted: 7, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});

// An older CREATED makes sure that the newer connection has its
// TaskInfo and its schedule, and writes the TaskInfo for the task of that connection when it is
// missing, as after a newer CREATED whose write of the TaskInfo failed.
test("an older CREATED that finds a newer live connection without its TaskInfo writes that TaskInfo, schedules its task, and keeps the record", async () => {
  const { deps, graph, kv } = connectorOf(findingsForGraph(1));
  const newer = { connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: 1797552000001, tombstonesSeen: 0 };
  await kv.set(connectionKeyOf("connection-1"), newer);

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(kv.entries()).toEqual(
    new Map<string, unknown>([
      [connectionKeyOf("connection-1"), newer],
      [`v1:twg:task:${TASK_2}`, { taskId: TASK_2, connection: sha256("connection-1"), taskType: "entity_ingestion_full" }],
    ]),
  );
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_2]);
});

// A CREATED that finds the lease held tries again, and the run that
// holds it ends with the generation that it began with.
test("a CREATED while a run holds the lease waits for the lease, and the run ends its sync", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const firstBatchSent = gate();
  const pauseOfCreated = gate();
  const heldAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await firstBatchSent.pass();
        return answer;
      },
    },
  };

  const running = taskRunner(heldAfterTheFirstBatch, run("scan-1", "execution-1"));
  await firstBatchSent.reached;
  const created = onConnectionChange({ ...connector.deps, pause: () => pauseOfCreated.pass() }, change("CREATED"));
  await Promise.race([created, pauseOfCreated.reached]);
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: 1797552000000, tombstonesSeen: 0 });
  firstBatchSent.open();
  expect(await running).toEqual({ success: true });
  pauseOfCreated.open();

  expect(await created).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 100, 50]);
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_2, createdAt: 1797552000000, tombstonesSeen: 0 });
  expect(connector.graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1, TASK_1]);
});

// A change begins a try of the lease only until 12
// seconds after its start, with a pause of 2 seconds between two tries. A change that does not get
// it fails, logs it, and writes nothing.
test.each(["CREATED", "UPDATED"])("a %s that does not get the lease within its tries fails, writes nothing and schedules nothing", async (action) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  const stored = connector.kv.entries();
  const pauses: number[] = [];

  expect(
    await onConnectionChange(
      {
        ...connector.deps,
        pause: (ms) => {
          pauses.push(ms);
          return connector.deps.pause(ms);
        },
      },
      change(action),
    ),
  ).toEqual(COULD_NOT_COMPLETE);

  expect(pauses).toEqual(Array.from({ length: 5 }, () => 2000));
  expect(connector.kv.entries()).toEqual(stored);
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "SyncInProgress" }]);
});

// Review of 7aa101f, Minor 2 (new): the storage and Teamwork Graph of connection-1 answer every
// operation after this many milliseconds, as the reviewer measured, and the clock of the change
// goes on with them and with every pause. Operations that begin together end together, as a batch
// of deletes does.
type SlowConnector = { deps: ConnectorDeps; elapsed(): number };

function slowConnectorOf(connector: Connector, startsAt: string, latencyMs: number): SlowConnector {
  const start = Date.parse(startsAt);
  let time = start;
  const slowly = async <Answer>(operation: () => Promise<Answer>): Promise<Answer> => {
    const ends = time + latencyMs;
    try {
      return await operation();
    } finally {
      time = Math.max(time, ends);
    }
  };
  const { kv, graph } = connector;
  return {
    deps: {
      ...connector.deps,
      now: () => new Date(time).toISOString(),
      pause: (ms) => {
        time += ms;
        return Promise.resolve();
      },
      kv: {
        ...kv,
        get: (key) => slowly(() => kv.get(key)),
        set: (key, value, opts) => slowly(() => kv.set(key, value, opts)),
        delete: (key) => slowly(() => kv.delete(key)),
        setExpiring: (key, value, opts) => slowly(() => kv.setExpiring(key, value, opts)),
      },
      graph: { ...graph.port, scheduleOrUpdateTask: (request) => slowly(() => graph.port.scheduleOrUpdateTask(request)) },
    },
    elapsed: () => time - start,
  };
}

const START_OF_THE_SLOW_CHANGE = "2026-12-18T00:00:05.000Z";

// Review of 7aa101f, Minor 2 (new): the 25 seconds of the function of a change (Forge, invocation
// limits) hold every try of the lease, the work under it and its release. The lease is in the
// window before the change, so every try writes, reads and gives back a key of its own: 4
// operations. A lease that ends 10 seconds after the start of the change is free at
// the last try. The connection is one that development 5.2.0 stored.
test.each(
  ["CREATED", "UPDATED", "DELETED"].flatMap((action) =>
    [350, 400].flatMap((latencyMs) => [
      { action, latencyMs, lease: "ends 10 seconds after its start", endsAfterMs: 10 * 1000, answer: { success: true }, lines: [] },
      { action, latencyMs, lease: "is held throughout", endsAfterMs: 15 * 60 * 1000, answer: COULD_NOT_COMPLETE, lines: [{ handler: "onConnectionChange", error: "SyncInProgress" }] },
    ]),
  ),
)("a $action with $latencyMs ms for every operation, whose lease of the window before $lease, ends within 25 seconds", async ({ action, latencyMs, endsAfterMs, answer, lines }) => {
  const connector = connectorOf(findingsForGraph(1));
  await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1 });
  await connector.kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
  const until = Date.parse(START_OF_THE_SLOW_CHANGE) + endsAfterMs;
  await connector.kv.setExpiring(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT - 1), { owner: "a run of the window before", until }, { hours: 1 });
  const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, latencyMs);

  expect(await onConnectionChange(slow.deps, change(action))).toEqual(answer);

  expect(slow.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.lines).toEqual(lines);
});

// Tombstones of connection-1 at places 0 to count - 1, each of another DELETED that began at
// deletedAt. They are in the form of 22a-8, without the id of their DELETED, which no read here
// looks at.
async function tombstonesOfEarlierDeleted(kv: FakePrefixKv, count: number, deletedAt: number): Promise<void> {
  await Promise.all(Array.from({ length: count }, (_, place) => kv.set(tombstoneKeyOf("connection-1", place), { deletedAt })));
}

// A CREATED reads the tombstones once, and decides
// with them whether the record that it finds is dead. The reviewer took 400 ms for every
// operation. The lease of the window before is free 10 seconds after the start, so the CREATED
// gets it at its fourth try, 10.8 seconds after its start, its last. With 20 tombstones and a dead
// record that CREATED took 32.8 seconds in 2758a31, as it read the tombstones a second time.
// It reads them 8 at a time; one by one, 22 of them took it
// 25.2 seconds in acd4cca.
test.each([22, 40, 62])(
  "a CREATED that clears a dead record after %i tombstones, and gets the lease of the window before at its last try, ends within 25 seconds at 400 ms for every operation",
  async (count) => {
    const connector = connectorOf(findingsForGraph(1));
    const start = Date.parse(START_OF_THE_SLOW_CHANGE);
    await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: start - 120 * 1000, tombstonesSeen: 0 });
    await connector.kv.set(`v1:twg:task:${TASK_2}`, { taskId: TASK_2, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
    await tombstonesOfEarlierDeleted(connector.kv, count, start - 100 * 1000);
    await connector.kv.setExpiring(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT - 1), { owner: "a run of the window before", until: start + 10 * 1000 }, { hours: 1 });
    const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, 400);
    const pauses: number[] = [];
    const countsItsPauses: ConnectorDeps = {
      ...slow.deps,
      pause: (ms) => {
        pauses.push(ms);
        return slow.deps.pause(ms);
      },
    };

    expect(await onConnectionChange(countsItsPauses, change("CREATED"))).toEqual({ success: true });

    expect(pauses).toEqual([2000, 2000, 2000]);
    expect(slow.elapsed()).toBeLessThan(25 * 1000);
    expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: start, tombstonesSeen: count });
    expect(keysOf(connector.kv)).not.toContain(`v1:twg:task:${TASK_2}`);
  },
);

// A CREATED reads at most 8
// tombstones at a time.
test("a CREATED reads the tombstones of its connection 8 at a time", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await tombstonesOfEarlierDeleted(connector.kv, 62, Date.parse(MIDNIGHT) - 100 * 1000);
  let reading = 0;
  let mostAtOnce = 0;
  const countsItsReads: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        if (!key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
          return connector.kv.get(key);
        }
        reading += 1;
        mostAtOnce = Math.max(mostAtOnce, reading);
        try {
          return await connector.kv.get(key);
        } finally {
          reading -= 1;
        }
      },
    },
  };

  expect(await onConnectionChange(countsItsReads, change("CREATED"))).toEqual({ success: true });

  expect(mostAtOnce).toBe(8);
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toMatchObject({ tombstonesSeen: 62 });
});

// The tombstones that a CREATED reads together are taken
// in the order of their places, up to the first place that was empty when it was read. Two
// DELETED fill places 1 and 2 while it reads: place 1 after its read, place 2 before. Its record
// holds 1 tombstone seen, so both count against it from then on, as when it reads one by one.
test("a CREATED that reads a place empty and the place after it filled takes the tombstones up to the empty place, and its connection is gone", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await connector.kv.set(tombstoneKeyOf("connection-1", 0), { id: "an earlier DELETED", deletedAt: Date.parse(MIDNIGHT) - 100 * 1000 });
  await connector.kv.set(tombstoneKeyOf("connection-1", 1), { id: "a DELETED during the read", deletedAt: Date.parse(MIDNIGHT) });
  await connector.kv.set(tombstoneKeyOf("connection-1", 2), { id: "another DELETED during the read", deletedAt: Date.parse(MIDNIGHT) });
  let placeOneRead = false;
  const readsPlaceOneBeforeItsWrite: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        if (key === tombstoneKeyOf("connection-1", 1) && !placeOneRead) {
          placeOneRead = true;
          return undefined;
        }
        return connector.kv.get(key);
      },
    },
  };

  expect(await onConnectionChange(readsPlaceOneBeforeItsWrite, change("CREATED"))).toEqual({ success: true });

  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toMatchObject({ tombstonesSeen: 1 });
  await expectNoLiveConnection(connector);
});

// The places that are filled are 0 to n - 1, so a
// DELETED finds the first empty place by places that double their distance, and then by halves.
// In 2758a31 it tried every place; after 62 tombstones it began its first try of the lease 25.2
// seconds after its start, and ended after 30 seconds.
test("a DELETED after 62 tombstones ends within 25 seconds at 400 ms for every operation, and clears the state", async () => {
  const connector = connectorOf(findingsForGraph(1));
  const start = Date.parse(START_OF_THE_SLOW_CHANGE);
  await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: start - 60 * 1000, tombstonesSeen: 62 });
  await connector.kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
  await tombstonesOfEarlierDeleted(connector.kv, 62, start - 200 * 1000);
  const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, 400);

  expect(await onConnectionChange(slow.deps, change("DELETED"))).toEqual({ success: true });

  expect(slow.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.kv.entries().get(tombstoneKeyOf("connection-1", 62))).toEqual({ id: "deleted-1", deletedAt: start });
  expect(keysOf(connector.kv).filter((key) => !key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([]);
});

// A record that earlier DELETED did not
// clear has seen none of their tombstones. Whether a DELETED came after its CREATED is known at the
// first tombstone that counts against it, so the reads stop there. In 0bb6f1f the DELETED read
// every tombstone first: after 62 it took 34.8 seconds, as the reviewer took 400 ms for every
// operation.
test("a DELETED after 62 tombstones that the dead record has not seen ends within 25 seconds at 400 ms for every operation, and clears the state", async () => {
  const connector = connectorOf(findingsForGraph(1));
  const start = Date.parse(START_OF_THE_SLOW_CHANGE);
  await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: start - 120 * 1000, tombstonesSeen: 0 });
  await connector.kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
  await tombstonesOfEarlierDeleted(connector.kv, 62, start - 100 * 1000);
  const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, 400);

  expect(await onConnectionChange(slow.deps, change("DELETED"))).toEqual({ success: true });

  expect(slow.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.kv.entries().get(tombstoneKeyOf("connection-1", 62))).toEqual({ id: "deleted-1", deletedAt: start });
  expect(keysOf(connector.kv).filter((key) => !key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([]);
});

// The same after 22 tombstones, with the lease of
// the window before free 10 seconds after the start. The DELETED writes its tombstone, and gets
// the lease at its third try, its last. The reviewer had it end 25.2 seconds after its start.
test("a DELETED after 22 tombstones that the dead record has not seen, which gets the lease of the window before at its last try, ends within 25 seconds at 400 ms for every operation", async () => {
  const connector = connectorOf(findingsForGraph(1));
  const start = Date.parse(START_OF_THE_SLOW_CHANGE);
  await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: start - 120 * 1000, tombstonesSeen: 0 });
  await connector.kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
  await tombstonesOfEarlierDeleted(connector.kv, 22, start - 100 * 1000);
  await connector.kv.setExpiring(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT - 1), { owner: "a run of the window before", until: start + 10 * 1000 }, { hours: 1 });
  const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, 400);
  const pauses: number[] = [];
  const countsItsPauses: ConnectorDeps = {
    ...slow.deps,
    pause: (ms) => {
      pauses.push(ms);
      return slow.deps.pause(ms);
    },
  };

  expect(await onConnectionChange(countsItsPauses, change("DELETED"))).toEqual({ success: true });

  expect(pauses).toEqual([2000, 2000]);
  expect(slow.elapsed()).toBeLessThan(25 * 1000);
  expect(keysOf(connector.kv).filter((key) => !key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT - 1)]);
});

// The search for the empty place and the writes of the tombstone end
// when the tries of the lease end, 12 seconds after the start of the DELETED. Here the storage
// answers every operation after 3 seconds.
test("a DELETED whose search for an empty place reaches the end of its tries fails without its tombstone, and is logged", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await tombstonesOfEarlierDeleted(connector.kv, 62, Date.parse(START_OF_THE_SLOW_CHANGE) - 200 * 1000);
  const slow = slowConnectorOf(connector, START_OF_THE_SLOW_CHANGE, 3000);

  expect(await onConnectionChange(slow.deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);

  expect(slow.elapsed()).toBe(12 * 1000);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "OutOfTime" }]);
  expect(keysOf(connector.kv)).not.toContain(tombstoneKeyOf("connection-1", 62));
});

// The time is looked at before every try of the
// lease, the first too. Here the write of the tombstone ends 13 seconds after the start of the
// DELETED, after the end of its tries.
test("a DELETED whose tombstone is stored after the end of the tries of the lease does not try the lease and fails, and its connection is gone", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const triesOfTheLease: string[] = [];
  const deps: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async set(key, value, opts) {
        await connector.kv.set(key, value, opts);
        if (key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
          connector.at("2026-12-18T00:00:13.000Z");
        }
      },
      async setExpiring(key, value, opts) {
        triesOfTheLease.push(key);
        await connector.kv.setExpiring(key, value, opts);
      },
    },
  };

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);

  expect(triesOfTheLease).toEqual([]);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "OutOfTime" }]);
  await expectNoLiveConnection(connector);
});

// The clock of a change that begins at MIDNIGHT, and moves by its pauses and by what a test has its
// storage take. elapsed: the milliseconds since MIDNIGHT.
function clockOfAChange(): { now: () => string; pause: (ms: number) => Promise<void>; moveTo: (elapsed: number) => void; elapsed: () => number } {
  const start = Date.parse(MIDNIGHT);
  let time = start;
  return {
    now: () => new Date(time).toISOString(),
    pause: (ms) => {
      time += ms;
      return Promise.resolve();
    },
    moveTo: (elapsed) => {
      time = start + elapsed;
    },
    elapsed: () => time - start,
  };
}

// The time is looked at before every
// get of the search for the empty place and of the read of a place after a refusal, also before a
// get that tries a failed one again, and a try again ends with OutOfTime. In 0bb6f1f the first
// read of place 0 failed 11.9 seconds after the start, and its try again began at 12.1 seconds.
test("a DELETED whose first read of a place fails 11.9 seconds after its start begins no get after the end of its tries, and fails without its tombstone", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const clock = clockOfAChange();
  const getsBeginAt: number[] = [];
  const deps: ConnectorDeps = {
    ...connector.deps,
    now: clock.now,
    pause: clock.pause,
    kv: {
      ...connector.kv,
      async get(key) {
        getsBeginAt.push(clock.elapsed());
        if (getsBeginAt.length === 1) {
          clock.moveTo(11_900);
          throw storageOutage(503);
        }
        return connector.kv.get(key);
      },
    },
  };

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);

  expect(getsBeginAt).toEqual([0]);
  expect(clock.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "OutOfTime" }]);
  expect(keysOf(connector.kv).filter((key) => key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([]);
});

// The write of the tombstone is stored, and its
// answer fails 11.7 seconds after the start. The write of the same place again is refused 12.15
// seconds after the start; in 0bb6f1f the DELETED then began to read the place.
test("a DELETED whose stored write loses its answer and is refused again after the end of its tries does not read the place, and its connection is gone", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const clock = clockOfAChange();
  const getsBeginAt: number[] = [];
  let writes = 0;
  const deps: ConnectorDeps = {
    ...connector.deps,
    now: clock.now,
    pause: clock.pause,
    kv: {
      ...connector.kv,
      async get(key) {
        getsBeginAt.push(clock.elapsed());
        return connector.kv.get(key);
      },
      async set(key, value, opts) {
        if (!key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
          await connector.kv.set(key, value, opts);
          return;
        }
        writes += 1;
        clock.moveTo(writes === 1 ? 11_700 : 12_150);
        await connector.kv.set(key, value, opts);
        throw storageOutage(503);
      },
    },
  };

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);

  expect(getsBeginAt).toEqual([0]);
  expect(clock.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "OutOfTime" }]);
  expect(connector.kv.entries().get(tombstoneKeyOf("connection-1"))).toEqual({ id: "deleted-1", deletedAt: Date.parse(MIDNIGHT) });
  await expectNoLiveConnection(connector);
});

// Every read of a place fails, the first 11.9
// seconds after the start and every other 7 seconds after it began. In 0bb6f1f the tries again
// began at 12.1 and 19.3 seconds, and the DELETED ended 26.3 seconds after its start.
test("a DELETED whose reads of a place stay slow and fail begins no get after the end of its tries, and ends within 25 seconds", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const clock = clockOfAChange();
  const getsBeginAt: number[] = [];
  const deps: ConnectorDeps = {
    ...connector.deps,
    now: clock.now,
    pause: clock.pause,
    kv: {
      ...connector.kv,
      get() {
        getsBeginAt.push(clock.elapsed());
        clock.moveTo(getsBeginAt.length === 1 ? 11_900 : clock.elapsed() + 7000);
        return Promise.reject(storageOutage(503));
      },
    },
  };

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);

  expect(getsBeginAt).toEqual([0]);
  expect(clock.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "OutOfTime" }]);
  expect(keysOf(connector.kv).filter((key) => key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([]);
});

// And after every pause. Here every pause ends 5
// seconds later than it was asked to, so the change wakes from its second pause 14 seconds after
// its start, after the end of its tries.
test("a CREATED that wakes from a pause after the end of its tries does not try the lease again", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  const triesOfTheLease: string[] = [];
  const deps: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async setExpiring(key, value, opts) {
        triesOfTheLease.push(key);
        await connector.kv.setExpiring(key, value, opts);
      },
    },
    pause: (ms) => connector.deps.pause(ms + 5000),
  };

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(triesOfTheLease).toEqual([leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT), leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT)]);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "SyncInProgress" }]);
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
  await taskRunner(deps, run("scan-2", "execution-3"));
  const before = keysOf(kv);
  expect(before).toContain(scanKeyOf("connection-1", "scan-1"));
  expect(before).toContain(scanKeyOf("connection-1", "scan-2"));
  // The number of its last run goes too.
  expect(before).toContain(runSequenceKeyOf("connection-1"));
  const sentBefore = graph.requests.setObjects.length;

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });

  const ofTheOtherConnection = before.filter((key) => key.includes(sha256("connection-2")) || key === `v1:twg:task:${TASK_2}`);
  expect(ofTheOtherConnection).toContain(runSequenceKeyOf("connection-2"));
  // The markers of its scans are not listed and deleted. They hold the generation
  // of the connection that is gone, and Forge storage deletes them after their 24 hours.
  const markers = [scanKeyOf("connection-1", "scan-1"), scanKeyOf("connection-1", "scan-2")];
  expect(keysOf(kv)).toEqual([...ofTheOtherConnection, ...markers, tombstoneKeyOf("connection-1")].sort());
  // The first tombstone of the connection, at place 0, holds the time of its DELETED
  // in milliseconds by the clock of that DELETED, here MIDNIGHT. And the id of that
  // DELETED.
  expect(kv.entries().get(tombstoneKeyOf("connection-1"))).toEqual({ id: "deleted-1", deletedAt: 1797552000000 });
  expect(Object.keys(graph.requests).sort()).toEqual(["scheduleOrUpdateTask", "setObjects", "updateTaskStatus"]);
  expect(graph.requests.setObjects).toHaveLength(sentBefore);
  expect(graph.requests.scheduleOrUpdateTask).toHaveLength(2);
});

// A run stores the marker of its scan, and the key of its lease is gone when it
// ends. It stores the number of the run in one record of its connection.
test("a run of the task stores the marker of its scan and the number of the run, and nothing else", async () => {
  const { deps, kv } = connectorOf(findingsForGraph(3));
  await onConnectionChange(deps, change("CREATED"));
  const afterConnect = keysOf(kv);
  expect(afterConnect).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_1}`]);

  await taskRunner(deps, run("scan-1", "execution-1"));

  expect(keysOf(kv)).toEqual([connectionKeyOf("connection-1"), runSequenceKeyOf("connection-1"), scanKeyOf("connection-1", "scan-1"), `v1:twg:task:${TASK_1}`]);
});

// DELETED writes the tombstone before it clears the state. A run that is
// under way reads the tombstone and the record before every batch.
// The record of the connection goes last.
test("DELETED writes the tombstone first, then deletes the TaskInfo, the number of its last run and the shards of 5.0.0, and the record of the connection last", async () => {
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

  expect(changes.slice(0, 2)).toEqual([
    ["set", tombstoneKeyOf("connection-1")],
    ["delete", `v1:twg:task:${TASK_1}`],
  ]);
  // The record of the number of its last run, and the 16 shards that development
  // 5.0.0 stored, whichever of them are stored.
  expect(new Set(changes.slice(2, -2).map(([change]) => change))).toEqual(new Set(["delete"]));
  expect(
    changes
      .slice(2, -2)
      .map(([, key]) => key)
      .sort(),
  ).toEqual([runSequenceKeyOf("connection-1"), ...shardKeysOfVersion5Of("connection-1")].sort());
  // The state is cleared under the lease, which DELETED gives back at its end.
  expect(changes.slice(-2)).toEqual([
    ["delete", connectionKeyOf("connection-1")],
    ["delete", leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT)],
  ]);
});

// A clearing that stops at any step leaves the
// record of the connection, and with it the next CREATED finds the dead record and clears what is
// left. A delete of the record that was stored though its answer failed came after every other
// step. In 2758a31 the record went second, and the number of the last run and the shards stayed
// when a later step failed.
test.each([
  { step: "the delete of the TaskInfo fails", failsAt: `v1:twg:task:${TASK_1}`, stored: false },
  { step: "the delete of the number of the last run fails", failsAt: runSequenceKeyOf("connection-1"), stored: false },
  { step: "the delete of a shard of 5.0.0 fails", failsAt: shardKeysOfVersion5Of("connection-1")[7] ?? "", stored: false },
  { step: "the delete of the record is stored, and its answer fails", failsAt: connectionKeyOf("connection-1"), stored: true },
])("a DELETED whose clearing stops where $step leaves nothing that the next CREATED does not clear", async ({ failsAt, stored }) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  await Promise.all(shardKeysOfVersion5Of("connection-1").map((key) => connector.kv.set(key, { "a document of 5.0.0": { digest: "a digest", sequence: 1 } })));
  const deps: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async delete(key) {
        if (key !== failsAt || stored) {
          await connector.kv.delete(key);
        }
        if (key === failsAt) {
          throw storageOutage(503);
        }
      },
    },
  };

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);
  connector.at("2026-12-18T00:00:30.000Z");
  expect(await onConnectionChange(connector.deps, change("CREATED"))).toEqual({ success: true });

  expect(keysOf(connector.kv)).toEqual([connectionKeyOf("connection-1"), scanKeyOf("connection-1", "scan-1"), `v1:twg:task:${TASK_2}`, tombstoneKeyOf("connection-1")].sort());
  expect(connector.lines.filter((line) => line.handler === "onConnectionChange")).toEqual([{ handler: "onConnectionChange", error: "ForgeKvsError" }]);
});

// Lets every step that is not held at a gate go as far as it can.
async function afterEveryStepThatCanGoOn(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

// The clearing of connection-1 by a change whose delete of the number of the last run is held at
// a gate, and whose delete of a shard of 5.0.0 in the same 10 keys fails.
function withADeleteHeldAndOneThatFails(connector: Connector, deleteOfTheRunSequence: Gate): ConnectorDeps {
  const failing = shardKeysOfVersion5Of("connection-1")[7];
  return {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async delete(key) {
        if (key === runSequenceKeyOf("connection-1")) {
          await deleteOfTheRunSequence.pass();
        }
        if (key === failing) {
          throw storageOutage(503);
        }
        await connector.kv.delete(key);
      },
    },
  };
}

// The keys of a clearing that are
// deleted together are all done, or failed, before the clearing goes on or stops. A failure is
// thrown after the others are done, so the lease is held until then. In 0bb6f1f the first failure
// ended the clearing, and the change gave the lease back while the delete of the number of the
// last run was still under way.
test("a clearing whose delete of a shard fails while the delete of the number of the last run is held holds the lease until that delete is done", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  await Promise.all(shardKeysOfVersion5Of("connection-1").map((key) => connector.kv.set(key, { "a document of 5.0.0": { digest: "a digest", sequence: 1 } })));
  const deleteOfTheRunSequence = gate();

  const deleted = onConnectionChange(withADeleteHeldAndOneThatFails(connector, deleteOfTheRunSequence), change("DELETED"));
  await deleteOfTheRunSequence.reached;
  await afterEveryStepThatCanGoOn();

  expect(await Promise.race([deleted.then(() => "answered"), afterEveryStepThatCanGoOn().then(() => "at work")])).toBe("at work");
  expect(keysOf(connector.kv)).toContain(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT));
  deleteOfTheRunSequence.open();
  expect(await deleted).toEqual(COULD_NOT_COMPLETE);
  expect(connector.lines.filter((line) => line.handler === "onConnectionChange")).toEqual([{ handler: "onConnectionChange", error: "ForgeKvsError" }]);
  expect(keysOf(connector.kv)).not.toContain(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT));
  expect(keysOf(connector.kv)).not.toContain(runSequenceKeyOf("connection-1"));
  expect(keysOf(connector.kv)).toContain(connectionKeyOf("connection-1"));
});

// The order that the reviewer reproduced. A
// DELETED wrote its tombstone, and its read of the record failed, so the state of the connection
// stayed. 61 seconds later CREATED A cleared that state; its delete of the number of the last run
// was held, and the delete of a shard failed. In 0bb6f1f A gave the lease back, CREATED B stored
// the connection again, a run of B stored its number, and the held delete of A then removed it:
// the next run, by a clock 500 ms behind, sent a smaller number. B now waits for the lease until
// every delete of A is done.
test("a CREATED that comes while the delete of the number of the last run by an earlier CREATED is held waits for it, and the number of its runs does not go back", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  await Promise.all(shardKeysOfVersion5Of("connection-1").map((key) => connector.kv.set(key, { "a document of 5.0.0": { digest: "a digest", sequence: 1 } })));
  const readOfTheRecordFails: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        if (key === connectionKeyOf("connection-1")) {
          throw storageOutage(503);
        }
        return connector.kv.get(key);
      },
    },
  };
  expect(await onConnectionChange(readOfTheRecordFails, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);
  connector.at("2026-12-18T00:01:01.000Z");
  const deleteOfTheRunSequence = gate();
  const pauseOfB = gate();

  const a = onConnectionChange(withADeleteHeldAndOneThatFails(connector, deleteOfTheRunSequence), change("CREATED"));
  await deleteOfTheRunSequence.reached;
  await afterEveryStepThatCanGoOn();
  const b = onConnectionChange({ ...connector.deps, pause: () => pauseOfB.pass() }, change("CREATED"));

  expect(await Promise.race([pauseOfB.reached.then(() => "B waits for the lease"), b.then(() => "B is connected")])).toBe("B waits for the lease");
  deleteOfTheRunSequence.open();
  expect(await a).toEqual(COULD_NOT_COMPLETE);
  pauseOfB.open();
  expect(await b).toEqual({ success: true });
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toMatchObject({ taskId: TASK_2, createdAt: Date.parse("2026-12-18T00:01:01.000Z") });
  connector.at("2026-12-18T00:01:30.000Z");
  expect(await taskRunner(connector.deps, run("scan-of-B-1", "execution-of-B-1", TASK_2))).toEqual({ success: true });
  const numberOfTheFirstRun = connector.graph.requests.setObjects.at(-1)?.objects[0]?.updateSequenceNumber ?? Number.POSITIVE_INFINITY;
  connector.at("2026-12-18T00:01:29.500Z");
  expect(await taskRunner(connector.deps, run("scan-of-B-2", "execution-of-B-2", TASK_2))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects.at(-1)?.objects[0]?.updateSequenceNumber).toBe(numberOfTheFirstRun + 1);
});

// A run that is past the check of its TaskInfo when the
// connection is deleted.
test("a run that is under way when its connection is deleted sends no further batch, and reports that the connection is gone", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const deleted = deletedDuringARun(connector);
  const deletedAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await deleted.begin();
        return answer;
      },
    },
  };

  expect(await taskRunner(deletedAfterTheFirstBatch, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);
  expect(await deleted.afterTheRun()).toEqual({ success: true });

  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
  expect(connector.graph.requests.updateTaskStatus.map((status) => [status.status, status.failureReason])).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines.at(-1)).toMatchObject({ handler: "taskRunner", error: "ConnectionGone" });
  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
});

// DELETED writes its tombstone without the lease, so that a run that
// is under way stops before its next batch, and clears the state under the lease once the run has
// given it back.
test("a DELETED while a run holds the lease writes its tombstone at once, and clears the state once the run has stopped", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const firstBatchSent = gate();
  const pauseOfDeleted = gate();
  const heldAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await firstBatchSent.pass();
        return answer;
      },
    },
  };

  const running = taskRunner(heldAfterTheFirstBatch, run("scan-1", "execution-1"));
  await firstBatchSent.reached;
  const deleted = onConnectionChange({ ...connector.deps, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([deleted, pauseOfDeleted.reached]);
  expect(keysOf(connector.kv)).toEqual([
    connectionKeyOf("connection-1"),
    leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT),
    runSequenceKeyOf("connection-1"),
    `v1:twg:task:${TASK_1}`,
    tombstoneKeyOf("connection-1"),
  ]);
  firstBatchSent.open();
  expect(await running).toEqual(COULD_NOT_COMPLETE);
  pauseOfDeleted.open();

  expect(await deleted).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100]);
  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
});

// A DELETED that does not get the lease within its tries fails and
// logs it. Its tombstone stays, so the connection is gone for every reader, and the next change
// that finds the tombstone under the lease clears what is left.
test("a DELETED that does not get the lease within its tries fails and keeps its tombstone, and a later CREATED clears what was left", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  const pauses: number[] = [];

  expect(
    await onConnectionChange(
      {
        ...connector.deps,
        pause: (ms) => {
          pauses.push(ms);
          return connector.deps.pause(ms);
        },
      },
      change("DELETED"),
    ),
  ).toEqual(COULD_NOT_COMPLETE);

  expect(pauses).toEqual(Array.from({ length: 5 }, () => 2000));
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "SyncInProgress" }]);
  expect(keysOf(connector.kv)).toEqual([connectionKeyOf("connection-1"), leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT), `v1:twg:task:${TASK_1}`, tombstoneKeyOf("connection-1")]);
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);
  expect(connector.graph.requests.setObjects).toEqual([]);

  connector.at("2026-12-18T00:17:00.000Z");
  expect(await onConnectionChange(connector.deps, change("CREATED"))).toEqual({ success: true });

  expect(keysOf(connector.kv).filter((key) => !key.startsWith("v1:twg:lease:"))).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_2}`, tombstoneKeyOf("connection-1")]);
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: 1797553020000, tombstonesSeen: 1 });
  expect(await taskRunner(connector.deps, run("scan-2", "execution-2", TASK_2))).toEqual({ success: true });
});

// A CREATED that took the lease before a DELETED did, and found the tombstone of
// that DELETED old enough, came after it. The DELETED finds that connection live, and leaves it as
// it is. The DELETED tries the lease again within its 12 seconds, after the run
// that held it gave it back, so the clock of the CREATED is 30.5 seconds ahead of its own.
test("a DELETED that gets the lease after a CREATED that came after it leaves the connection of that CREATED", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  const pauseOfDeleted = gate();

  const deleted = onConnectionChange({ ...connector.deps, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([deleted, pauseOfDeleted.reached]);
  await connector.kv.delete(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT));
  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:30.500Z" }, change("CREATED"))).toEqual({ success: true });
  pauseOfDeleted.open();

  expect(await deleted).toEqual({ success: true });
  expect(keysOf(connector.kv)).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_2}`, tombstoneKeyOf("connection-1")]);
  expect(connector.kv.entries().get(connectionKeyOf("connection-1"))).toEqual({ connectionId: "connection-1", taskId: TASK_2, generation: GENERATION_2, createdAt: 1797552030500, tombstonesSeen: 1 });
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1", TASK_2))).toEqual({ success: true });
});

// Every key that holds a tombstone of connection-1 begins with this text.
const TOMBSTONES_OF_CONNECTION_1 = `v1:twg:tombstone:${sha256("connection-1")}`;

// Review of 7aa101f, Minor 1 (old): connection-1 is created and deleted at MIDNIGHT. A minute later
// CREATED A begins, holds the lease, and is held at a read of a tombstone: the read that finds the
// tombstone of that DELETED, or a read that finds none, after which A decides. Its schedule is held
// too, until the test opens it.
type CreatedA = { answer: Promise<ConnectorAnswer>; read: Gate; schedule: Gate };

const READS_OF_A = [
  { read: "that finds the tombstone of the first DELETED", isHeld: (stored: unknown) => stored !== undefined },
  { read: "that finds no tombstone", isHeld: (stored: unknown) => stored === undefined },
];

async function createdAHeldAtARead(connector: Connector, isHeld: (stored: unknown) => boolean): Promise<CreatedA> {
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("DELETED"));
  connector.at("2026-12-18T00:01:01.000Z");
  const read = gate();
  const schedule = gate();
  let holding = true;
  const answer = onConnectionChange(
    {
      ...connector.deps,
      kv: {
        ...connector.kv,
        async get(key) {
          const stored = await connector.kv.get(key);
          if (holding && key.startsWith(TOMBSTONES_OF_CONNECTION_1) && isHeld(stored)) {
            holding = false;
            await read.pass();
          }
          return stored;
        },
      },
      graph: {
        ...connector.graph.port,
        async scheduleOrUpdateTask(request) {
          await schedule.pass();
          return connector.graph.port.scheduleOrUpdateTask(request);
        },
      },
    },
    change("CREATED"),
  );
  await Promise.race([read.reached, schedule.reached, answer]);
  expect(holding, "CREATED A was not held at a read of a tombstone").toBe(false);
  return { answer, read, schedule };
}

// A DELETED of connection-1 whose clock goes on with every pause.
function deletedWithItsOwnClock(connector: Connector, startsAt: string): ConnectorDeps {
  let time = Date.parse(startsAt);
  return {
    ...connector.deps,
    now: () => new Date(time).toISOString(),
    pause: (ms) => {
      time += ms;
      return Promise.resolve();
    },
  };
}

// No CREATED that began before a DELETED makes the connection live after the
// tombstone of that DELETED is written.
async function expectNoLiveConnection(connector: Connector): Promise<void> {
  const sent = connector.graph.requests.setObjects.length;
  for (const taskId of [TASK_1, TASK_2]) {
    expect(await taskRunner(connector.deps, run(`scan-of-${taskId}`, `execution-of-${taskId}`, taskId))).toEqual(COULD_NOT_COMPLETE);
  }
  expect(await onConnectionChange(connector.deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);
  expect(connector.graph.requests.setObjects).toHaveLength(sent);
  expect(statusesOf(connector.graph).slice(-2)).toEqual([
    ["failure", "ENTITY_NOT_FOUND"],
    ["failure", "ENTITY_NOT_FOUND"],
  ]);
}

// Review of 7aa101f, Minor 1 (old), first order: the second DELETED runs out of its tries of the
// lease while A holds it, and Teamwork Graph refuses the schedule of A late, with HTTP 404. In
// 7aa101f A had deleted the tombstone of the second DELETED, and the connection and its TaskInfo
// stayed live.
test.each(READS_OF_A)("a CREATED held at a read $read, while a second DELETED runs out of the lease, leaves no live connection", async ({ isHeld }) => {
  const connector = connectorOf(findingsForGraph(7));
  const a = await createdAHeldAtARead(connector, isHeld);

  expect(await onConnectionChange(deletedWithItsOwnClock(connector, "2026-12-18T00:01:01.000Z"), change("DELETED"))).toEqual(COULD_NOT_COMPLETE);
  a.read.open();
  await Promise.race([a.schedule.reached, a.answer]);
  connector.graph.failEvery("scheduleOrUpdateTask", 404);
  a.schedule.open();
  expect(await a.answer).toEqual(COULD_NOT_COMPLETE);
  connector.graph.succeedAgain("scheduleOrUpdateTask");

  expect(connector.lines[0]).toEqual({ handler: "onConnectionChange", error: "SyncInProgress" });
  await expectNoLiveConnection(connector);
});

// Review of 7aa101f, Minor 1 (old), second order: the second DELETED gets the lease after A, and
// the storage answers its read of the record of the connection with HTTP 503.
test.each(READS_OF_A)("a CREATED held at a read $read, while a second DELETED whose read of the record fails comes, leaves no live connection", async ({ isHeld }) => {
  const connector = connectorOf(findingsForGraph(7));
  const a = await createdAHeldAtARead(connector, isHeld);
  const pauseOfDeleted = gate();
  const deleted = onConnectionChange(
    {
      ...connector.deps,
      kv: { ...connector.kv, get: (key) => (key === connectionKeyOf("connection-1") ? Promise.reject(storageOutage(503)) : connector.kv.get(key)) },
      pause: () => pauseOfDeleted.pass(),
    },
    change("DELETED"),
  );
  await Promise.race([pauseOfDeleted.reached, deleted]);
  a.read.open();
  await Promise.race([a.schedule.reached, a.answer]);
  connector.graph.failEvery("scheduleOrUpdateTask", 404);
  a.schedule.open();
  expect(await a.answer).toEqual(COULD_NOT_COMPLETE);
  connector.graph.succeedAgain("scheduleOrUpdateTask");
  pauseOfDeleted.open();

  expect(await deleted).toEqual(COULD_NOT_COMPLETE);
  expect(connector.lines.at(-1)).toEqual({ handler: "onConnectionChange", error: "ForgeKvsError" });
  await expectNoLiveConnection(connector);
});

// Review of 7aa101f, Minor 1 (old): a run of the task of A that takes the lease after A and before
// the second DELETED. In 7aa101f it sent every batch of 406 findings to a connection that was
// deleted.
test.each(READS_OF_A)("a run that takes the lease after a CREATED held at a read $read, and before the second DELETED, sends no batch", async ({ isHeld }) => {
  const connector = connectorOf(findingsForGraph(406));
  const a = await createdAHeldAtARead(connector, isHeld);
  const pauseOfDeleted = gate();
  const deleted = onConnectionChange({ ...connector.deps, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([pauseOfDeleted.reached, deleted]);
  a.read.open();
  a.schedule.open();
  await a.answer;

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1", TASK_2))).toEqual(COULD_NOT_COMPLETE);
  expect(connector.graph.requests.setObjects).toEqual([]);
  pauseOfDeleted.open();
  expect(await deleted).toEqual({ success: true });
  await expectNoLiveConnection(connector);
});

// Review of 7aa101f, Minor 1 (new): the order that the reviewer reproduced, with clocks less than
// 30 seconds apart. The answer to the write of the tombstone of DELETED 1 is held. DELETED 2 ends,
// 0.2 seconds after it. 20.2 seconds after DELETED 1 a CREATED whose clock is 11 seconds ahead
// succeeds. Then DELETED 1 goes on. In 7aa101f it wrote its tombstone again and deleted the new
// connection, and the task of that connection found nothing.
test("a DELETED that goes on after a later DELETED and a CREATED after both leaves the new connection live", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const answerToItsTombstone = gate();
  let holding = true;
  const deleted1 = onConnectionChange(
    {
      ...connector.deps,
      kv: {
        ...connector.kv,
        async set(key, value, opts) {
          await connector.kv.set(key, value, opts);
          if (holding && key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
            holding = false;
            await answerToItsTombstone.pass();
          }
        },
      },
    },
    change("DELETED"),
  );
  await Promise.race([answerToItsTombstone.reached, deleted1]);

  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:00.200Z" }, change("DELETED"))).toEqual({ success: true });
  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:31.200Z" }, change("CREATED"))).toEqual({ success: true });
  answerToItsTombstone.open();
  expect(await deleted1).toEqual({ success: true });

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1", TASK_2))).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.flatMap((request) => request.objects)).toHaveLength(7);
  expect(connector.lines).toEqual([{ handler: "taskRunner", accepted: 7, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});

// The tombstone of an older DELETED that is written after that of a newer one
// takes the next place, and overwrites nothing. A CREATED whose clock is 35 seconds on, which is
// less than 30 seconds after the newer DELETED, fails; one at 50 seconds succeeds. In 7aa101f the
// older tombstone took the place of the newer one in its key, and the CREATED at 35 seconds stored
// a connection.
test("of two DELETED whose tombstones are written out of order, the newer still counts against a CREATED", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:20.000Z" }, change("DELETED"))).toEqual({ success: true });
  expect(await onConnectionChange(connector.deps, change("DELETED"))).toEqual({ success: true });

  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:35.000Z" }, change("CREATED"))).toEqual(COULD_NOT_COMPLETE);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "ConnectionGone" }]);
  expect(connector.kv.entries()).toEqual(
    new Map([
      [tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: 1797552020000 }],
      [tombstoneKeyOf("connection-1", 1), { id: "deleted-2", deletedAt: 1797552000000 }],
    ]),
  );
  expect(await onConnectionChange({ ...connector.deps, now: () => "2026-12-18T00:00:50.000Z" }, change("CREATED"))).toEqual({ success: true });
});

type TombstoneWrite = "passes" | "fails" | "is stored, and its answer fails" | "fails, and another DELETED takes its place";

// The connector with a storage whose writes of a tombstone of connection-1 go as given, one after
// the other; the writes after them pass. A write that fails fails with HTTP 503. The keys that
// were tried and every pause are kept.
function withTombstoneWrites(connector: Connector, writes: TombstoneWrite[]): { deps: ConnectorDeps; tried: string[]; pauses: number[] } {
  const tried: string[] = [];
  const pauses: number[] = [];
  const deps: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async set(key, value, opts) {
        if (!key.startsWith(TOMBSTONES_OF_CONNECTION_1)) {
          await connector.kv.set(key, value, opts);
          return;
        }
        const write = writes.at(tried.length) ?? "passes";
        tried.push(key);
        if (write === "passes") {
          await connector.kv.set(key, value, opts);
          return;
        }
        if (write === "is stored, and its answer fails") {
          await connector.kv.set(key, value, opts);
        }
        if (write === "fails, and another DELETED takes its place") {
          await connector.kv.set(key, { id: "another DELETED", deletedAt: 1797552000000 }, opts);
        }
        throw storageOutage(503);
      },
    },
    pause: (ms) => {
      pauses.push(ms);
      return connector.deps.pause(ms);
    },
  };
  return { deps, tried, pauses };
}

// DELETED is the one guard of I4, so the write of its tombstone is
// tried again as a read of the storage is (src/connector/retried-reads.ts).
test("a DELETED whose write of its tombstone fails twice and then passes reports success, and its connection is gone", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const writes = withTombstoneWrites(connector, ["fails", "fails"]);

  expect(await onConnectionChange(writes.deps, change("DELETED"))).toEqual({ success: true });
  expect(writes.tried).toEqual([tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1")]);
  expect(writes.pauses).toEqual([200, 200]);
  expect(connector.lines).toEqual([]);
  expect(connector.kv.entries()).toEqual(new Map([[tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: 1797552000000 }]]));
  await expectNoLiveConnection(connector);
});

// A write of the tombstone that fails at every try fails the DELETED,
// with its line in the log, as before.
test("a DELETED whose write of its tombstone fails at every try reports a failure with its line in the log", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const writes = withTombstoneWrites(connector, ["fails", "fails", "fails", "fails", "fails"]);

  expect(await onConnectionChange(writes.deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);
  expect(writes.tried).toEqual([tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1")]);
  expect(writes.pauses).toEqual([200, 200]);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "ForgeKvsError" }]);
  expect(keysOf(connector.kv).filter((key) => key.startsWith(TOMBSTONES_OF_CONNECTION_1))).toEqual([]);
});

// Every DELETED writes an id of its
// own in its tombstone. A write that is refused after a write of the same place failed reads that
// place, and the DELETED stops when the tombstone there is its own. Here the first so many writes
// of a tombstone that are stored lose their answer to HTTP 503, and every operation takes 400 ms.
// In 2758a31 every lost answer left one more tombstone: 2, 3, 4 and 13 for these.
test.each([1, 2, 3, 12])("a DELETED whose stored writes lose their answer %i times writes one tombstone, reports success within 25 seconds, and its connection is gone", async (lost) => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  let answersLost = 0;
  const kv: FakePrefixKv = {
    ...connector.kv,
    async set(key, value, opts) {
      await connector.kv.set(key, value, opts);
      if (key.startsWith(TOMBSTONES_OF_CONNECTION_1) && answersLost < lost) {
        answersLost += 1;
        throw storageOutage(503);
      }
    },
  };
  const slow = slowConnectorOf({ ...connector, kv }, START_OF_THE_SLOW_CHANGE, 400);

  expect(await onConnectionChange(slow.deps, change("DELETED"))).toEqual({ success: true });

  expect(slow.elapsed()).toBeLessThan(25 * 1000);
  expect(connector.lines).toEqual([]);
  expect(connector.kv.entries()).toEqual(new Map([[tombstoneKeyOf("connection-1"), { id: "deleted-1", deletedAt: Date.parse(START_OF_THE_SLOW_CHANGE) }]]));
  await expectNoLiveConnection(connector);
});

// A DELETED tries 3 writes of its tombstone in all, not 3 at every
// place. Here the first write fails while another DELETED takes place 0, the second is refused,
// and the third, at place 1, fails. In 2758a31 place 1 was tried three times, five writes in all.
test("a DELETED tries 3 writes of its tombstone in all, over every place", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const writes = withTombstoneWrites(connector, ["fails, and another DELETED takes its place", "passes", "fails", "fails", "fails"]);

  expect(await onConnectionChange(writes.deps, change("DELETED"))).toEqual(COULD_NOT_COMPLETE);
  expect(writes.tried).toEqual([tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1"), tombstoneKeyOf("connection-1", 1)]);
  expect(writes.pauses).toEqual([200]);
  expect(connector.lines).toEqual([{ handler: "onConnectionChange", error: "ForgeKvsError" }]);
  expect(connector.kv.entries().get(tombstoneKeyOf("connection-1"))).toEqual({ id: "another DELETED", deletedAt: 1797552000000 });
  expect(keysOf(connector.kv)).not.toContain(tombstoneKeyOf("connection-1", 1));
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
  {
    // Review of e461949, Nit 1: the name of a field is a text of the caller, and can be a value.
    name: "a field whose name is its connection id",
    request: { action: "PAUSED", connectionId: "syntheticPrivate01", syntheticPrivate01: true },
    line: { fields: ["action"], request: "object", topLevelFields: ["action", "connectionId"], fieldsNotNamed: 1, connectionId: textOf(18) },
  },
  {
    // Review of e461949, Nit 2: a surrogate without its pair has no UTF-8 of its own, so two ids
    // that differ in one would share the SHA-256 of a key.
    name: "a connection id with a surrogate that has no pair",
    request: change("CREATED", "prefix\uD800"),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_CHANGE, connectionId: textOf(7, { other: true }) },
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
    runSequenceKeyOf(ID_WITH_OTHER_CHARACTERS),
    scanKeyOf(ID_WITH_OTHER_CHARACTERS, "scan-1"),
    `v1:twg:task:${TASK_1}`,
  ]);
  expect([...stored.keys()].filter((key) => !/^v1:twg:(connection:[0-9a-f]{64}|runsequence:[0-9a-f]{64}|scan:[0-9a-f]{64}:[0-9a-f]{64}|task:[0-9a-f-]{36})$/.test(key))).toEqual([]);
  expect(stored.get(connectionKeyOf(ID_WITH_OTHER_CHARACTERS))).toEqual({ connectionId: ID_WITH_OTHER_CHARACTERS, taskId: TASK_1, generation: GENERATION_1, createdAt: 1797552000000, tombstonesSeen: 0 });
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

  // The marker of its scan stays until it expires.
  expect(keysOf(kv)).toEqual([scanKeyOf(ID_WITH_OTHER_CHARACTERS, "scan-1"), tombstoneKeyOf(ID_WITH_OTHER_CHARACTERS)]);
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

// Spec, "taskRunner", and the root task runs again and again under one task id, at the
// requested interval of 5 minutes, so what is done is a scan and not the task.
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

function deliveriesOf(graph: FakeGraph): unknown[] {
  return graph.requests.updateTaskStatus.map((request) => [request.scanId, request.taskExecutionId, request.status, request.failureReason]);
}

// One of two deliveries of a scan syncs.
// The other waits for the lease, and then finds the scan done. Its
// pause lets the first end.
test("of two deliveries of one scan at the same time one syncs, and the other waits for the lease and reports success once the sync is done", async () => {
  const { deps, graph, lines } = connectorOf(findingsForGraph(1));
  await onConnectionChange(deps, change("CREATED"));

  const first = taskRunner(deps, run("scan-1", "execution-1"));
  const second = taskRunner(
    {
      ...deps,
      pause: async (ms) => {
        await first;
        await deps.pause(ms);
      },
    },
    run("scan-1", "execution-2"),
  );

  expect(await Promise.all([first, second])).toEqual([{ success: true }, { success: true }]);
  expect(graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(graph)).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(lines).toEqual([{ handler: "taskRunner", accepted: 1, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});

// Review of 7aa101f, Minor 3 (new): the order that the reviewer reproduced. Teamwork Graph sent the
// first run of the task while CREATED still held the lease, which it gives back after the schedule.
// In 7aa101f that run reported a failure to try again and sent nothing; the documents came with the
// next delivery. The run waits for the lease. Its first pause lets CREATED give the
// lease back.
test("the first run of a task that comes while its CREATED still holds the lease waits for the lease, and sends the 7 documents", async () => {
  const connector = connectorOf(findingsForGraph(7));
  const releaseOfCreated = gate();
  let scheduled = false;
  const created = onConnectionChange(
    {
      ...connector.deps,
      graph: {
        ...connector.graph.port,
        async scheduleOrUpdateTask(request) {
          const answer = await connector.graph.port.scheduleOrUpdateTask(request);
          scheduled = true;
          return answer;
        },
      },
      kv: {
        ...connector.kv,
        async get(key) {
          if (scheduled && key.startsWith("v1:twg:lease:")) {
            await releaseOfCreated.pass();
          }
          return connector.kv.get(key);
        },
      },
    },
    change("CREATED"),
  );
  await releaseOfCreated.reached;

  const running = taskRunner(
    {
      ...connector.deps,
      pause: async (ms) => {
        releaseOfCreated.open();
        await created;
        await connector.deps.pause(ms);
      },
    },
    run("scan-1", "execution-1"),
  );

  expect(await running).toEqual({ success: true });
  expect(await created).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.flatMap((request) => request.objects)).toHaveLength(7);
  expect(statusesOf(connector.graph)).toEqual([["success", undefined]]);
  expect(connector.lines).toEqual([{ handler: "taskRunner", accepted: 7, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});

// A run begins a try of the lease only until a minute
// after its start, with a pause of 2 seconds between two tries, and then reports a failure to try
// again. The function of the task runner has 900 seconds (manifest.yml).
test("a run that finds the lease held for longer waits for it until a minute after its start, and then reports a failure to try again", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  const pauses: number[] = [];

  expect(
    await taskRunner(
      {
        ...connector.deps,
        pause: (ms) => {
          pauses.push(ms);
          return connector.deps.pause(ms);
        },
      },
      run("scan-1", "execution-1"),
    ),
  ).toEqual(COULD_NOT_COMPLETE);

  expect(pauses).toEqual(Array.from({ length: 29 }, () => 2000));
  expect(connector.graph.requests.setObjects).toEqual([]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "RETRYABLE_ERROR"]]);
  expect(connector.lines).toEqual([{ handler: "taskRunner", error: "SyncInProgress" }]);
});

// The key of a lease is state too, so a run reads its connection again before every
// try. A run that waits while its connection is deleted stops at its next try.
test("a run that waits for the lease while its connection is deleted reports that the connection is gone at its next try", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await leaseLeftBehind(connector.kv);
  let deleted: Promise<ConnectorAnswer> | undefined;

  expect(
    await taskRunner(
      {
        ...connector.deps,
        pause: async (ms) => {
          deleted ??= onConnectionChange(connector.deps, change("DELETED"));
          await deleted;
          await connector.deps.pause(ms);
        },
      },
      run("scan-1", "execution-1"),
    ),
  ).toEqual(COULD_NOT_COMPLETE);

  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines).toEqual([
    { handler: "onConnectionChange", error: "SyncInProgress" },
    { handler: "taskRunner", error: "ConnectionGone" },
  ]);
  expect(keysOf(connector.kv).filter((key) => !key.startsWith("v1:twg:lease:"))).toEqual([connectionKeyOf("connection-1"), `v1:twg:task:${TASK_1}`, tombstoneKeyOf("connection-1")]);
});

// Review of e461949, M4: in e461949 a delivery of a scan whose sync was under way reported
// success, also when that sync failed afterwards. It waits a minute for the lease
// first.
test("a delivery of a scan whose sync is under way reports a failure to try again, and success once that sync is done", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfTheFirst = gate();
  const read = connector.deps.findings;

  const first = taskRunner({ ...connector.deps, findings: () => readOfTheFirst.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfTheFirst.reached;
  expect(await taskRunner(connector.deps, run("scan-1", "execution-2"))).toEqual(COULD_NOT_COMPLETE);
  expect(connector.lines).toEqual([{ handler: "taskRunner", error: "SyncInProgress" }]);
  expect(connector.graph.requests.setObjects).toEqual([]);
  readOfTheFirst.open();
  expect(await first).toEqual({ success: true });
  expect(await taskRunner(connector.deps, run("scan-1", "execution-3"))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-2", "failure", "RETRYABLE_ERROR"],
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-3", "success", undefined],
  ]);
});

// A delivery of scan-1 that holds the answer of the write of its lease until the test lets it
// go, when the write fails. markerReadsThatFail: of the reads of the marker of scan-1 after the
// first, so many fail as when Forge storage fails.
function deliveryWithAHeldConflict(connector: Connector, markerReadsThatFail = 0): { deps: ConnectorDeps; conflict: Gate; readsOfTheMarker: () => number } {
  const { kv } = connector;
  const conflict = gate();
  let reads = 0;
  return {
    conflict,
    readsOfTheMarker: () => reads,
    deps: {
      ...connector.deps,
      kv: {
        ...kv,
        get(key) {
          if (key !== scanKeyOf("connection-1", "scan-1")) {
            return kv.get(key);
          }
          reads += 1;
          return reads > 1 && reads <= 1 + markerReadsThatFail ? Promise.reject(new Error("synthetic outage of the storage")) : kv.get(key);
        },
        async setExpiring(key, value, opts) {
          try {
            await kv.setExpiring(key, value, opts);
          } catch (error) {
            await conflict.pass();
            throw error;
          }
        },
      },
    },
  };
}

// Review of 7a9eef4, Major 2: run B read that scan-1 was not done, and the answer that its lease
// was held came after run A had synced scan-1, written its marker, let go of the lease and
// reported success. In 7a9eef4 B then reported a failure, and Teamwork Graph takes the later
// status of a scan. A run that finds the lease held reads the marker
// of its scan again, with the generation of its connection, before it reports.
test("a delivery whose lease is found held after the sync of its scan has ended reports success, and syncs nothing", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const b = deliveryWithAHeldConflict(connector);

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b.deps, run("scan-1", "execution-2"));
  await b.conflict.reached;
  readOfA.open();
  expect(await runA).toEqual({ success: true });
  b.conflict.open();

  expect(await runB).toEqual({ success: true });
  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([]);
});

// A read of the marker after the conflict that fails is tried again
// at most twice.
test("after the lease is found held, a read of the marker that fails twice is tried again, and the run reports success", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const b = deliveryWithAHeldConflict(connector, 2);

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b.deps, run("scan-1", "execution-2"));
  await b.conflict.reached;
  readOfA.open();
  await runA;
  b.conflict.open();

  expect(await runB).toEqual({ success: true });
  expect(b.readsOfTheMarker()).toBe(4);
  expect(deliveriesOf(connector.graph).at(-1)).toEqual(["scan-1", "execution-2", "success", undefined]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([]);
});

// The read after the conflict is tried three times, and the last check of the
// marker before a failure is reported three times more. A run whose six reads fail does not know
// whether its scan is done.
test("after the lease is found held, a run whose six reads of the marker fail reports a failure to try again, and logs the failed reads", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const b = deliveryWithAHeldConflict(connector, 6);

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b.deps, run("scan-1", "execution-2"));
  await b.conflict.reached;
  readOfA.open();
  await runA;
  b.conflict.open();

  expect(await runB).toEqual(COULD_NOT_COMPLETE);
  expect(b.readsOfTheMarker()).toBe(7);
  expect(deliveriesOf(connector.graph).at(-1)).toEqual(["scan-1", "execution-2", "failure", "RETRYABLE_ERROR"]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([
    { handler: "taskRunner", error: "Error", step: "checkMarkerAgain" },
    { handler: "taskRunner", error: "Error" },
  ]);
});

// What Forge storage answers to a read that fails for a moment: HTTP 503, or HTTP 429 when the
// reads of the installation are over their limit (review of 796b835, Major). Synthetic.
function storageOutage(status: 503 | 429): ForgeKvsAPIError {
  return new ForgeKvsAPIError({ status, statusText: status === 503 ? "Service Unavailable" : "Too Many Requests" }, { code: `SYNTHETIC_${String(status)}`, message: "synthetic outage of the storage" });
}

// The connector with a storage whose first reads of one key fail.
function withReadsThatFail(connector: Connector, key: string, failures: number, outage: Error): { deps: ConnectorDeps; reads: () => number } {
  let reads = 0;
  return {
    reads: () => reads,
    deps: {
      ...connector.deps,
      kv: {
        ...connector.kv,
        get(given) {
          if (given !== key) {
            return connector.kv.get(given);
          }
          reads += 1;
          return reads <= failures ? Promise.reject(outage) : connector.kv.get(given);
        },
      },
    },
  };
}

// Review of 796b835, Major, rows 2 and 3 of its table: A synced scan-1 and reported success. The
// platform delivered scan-1 again, and one read of B failed. In 796b835 B reported a failure, and
// Teamwork Graph takes the later status of a scan. The reads that
// decide what a delivery reports are tried again. The rows of the TaskInfo and of the record of
// the connection are the two other reads that the review names.
test.each([
  { name: "the marker of the scan, with HTTP 503", key: scanKeyOf("connection-1", "scan-1"), outage: storageOutage(503) },
  { name: "the marker of the scan, with HTTP 429", key: scanKeyOf("connection-1", "scan-1"), outage: storageOutage(429) },
  { name: "the TaskInfo, with HTTP 503", key: `v1:twg:task:${TASK_1}`, outage: storageOutage(503) },
  { name: "the record of the connection, with HTTP 503", key: connectionKeyOf("connection-1"), outage: storageOutage(503) },
])("a second delivery of a scan that is done, whose first read of $name fails, reports success and syncs nothing", async ({ key, outage }) => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  const b = withReadsThatFail(connector, key, 1, outage);

  expect(await taskRunner(b.deps, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(b.reads()).toBe(2);
  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([]);
});

// Review of 796b835, Major, row 4: B read that scan-1 was not done while A synced it, took the
// lease after A had let it go, and its read of the marker under the lease failed.
test("a delivery that takes the lease after the sync of its scan ended, and whose read of the marker then fails once, reports success and syncs nothing", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const leaseOfB = gate();
  const ofTheScan = scanKeyOf("connection-1", "scan-1");
  let readsOfB = 0;
  const b: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      get(key) {
        if (key !== ofTheScan) {
          return connector.kv.get(key);
        }
        readsOfB += 1;
        return readsOfB === 2 ? Promise.reject(storageOutage(503)) : connector.kv.get(key);
      },
      async setExpiring(key, value, opts) {
        if (key.startsWith("v1:twg:lease:")) {
          await leaseOfB.pass();
        }
        await connector.kv.setExpiring(key, value, opts);
      },
    },
  };

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b, run("scan-1", "execution-2"));
  await leaseOfB.reached;
  readOfA.open();
  expect(await runA).toEqual({ success: true });
  leaseOfB.open();

  expect(await runB).toEqual({ success: true });
  expect(readsOfB).toBe(3);
  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([]);
});

// Review of 796b835, Major, row 5: the read of the marker after the conflict was answered that
// the marker is not stored, and that answer reached B only after A had synced scan-1 and reported
// success. Before a failure to try again is reported, the marker is
// read once more, also when a read before said that it is not stored.
test("a delivery whose read after the conflict says that the scan is not done, and comes after the sync of the scan ended, reports success", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const answerOfTheRead = gate();
  const ofTheScan = scanKeyOf("connection-1", "scan-1");
  let readsOfB = 0;
  const b: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        if (key !== ofTheScan) {
          return connector.kv.get(key);
        }
        readsOfB += 1;
        const stored = await connector.kv.get(key);
        if (readsOfB === 2) {
          await answerOfTheRead.pass();
        }
        return stored;
      },
    },
  };

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b, run("scan-1", "execution-2"));
  await answerOfTheRead.reached;
  readOfA.open();
  expect(await runA).toEqual({ success: true });
  answerOfTheRead.open();

  expect(await runB).toEqual({ success: true });
  expect(readsOfB).toBe(3);
  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
  expect(connector.lines.filter((line) => "error" in line)).toEqual([]);
});

// A run whose three reads of its TaskInfo fail reads the record of its connection
// and the marker of its scan before it reports the failure.
test("a second delivery of a scan that is done, whose three reads of the TaskInfo fail, reports success from the last check of the marker", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  const b = withReadsThatFail(connector, `v1:twg:task:${TASK_1}`, 3, storageOutage(503));

  expect(await taskRunner(b.deps, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(b.reads()).toBe(3);
  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(deliveriesOf(connector.graph).at(-1)).toEqual(["scan-1", "execution-2", "success", undefined]);
});

// Review of 796b835: a scan that is not done is still reported as a failure to try again.
test("a delivery of a scan that is not done, whose three reads of the TaskInfo fail, reports a failure to try again", async () => {
  const connector = connectorOf(findingsForGraph(7));
  await onConnectionChange(connector.deps, change("CREATED"));
  const b = withReadsThatFail(connector, `v1:twg:task:${TASK_1}`, 3, storageOutage(503));

  expect(await taskRunner(b.deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(b.reads()).toBe(3);
  expect(connector.graph.requests.setObjects).toEqual([]);
  expect(deliveriesOf(connector.graph)).toEqual([["scan-1", "execution-1", "failure", "RETRYABLE_ERROR"]]);
  expect(connector.lines).toEqual([{ handler: "taskRunner", error: "ForgeKvsError" }]);
});

// The marker that is read again is of the scan of the run.
// The run waits for the lease, and syncs its own scan once it has it.
test("a delivery of another scan whose lease is found held after a sync has ended syncs its own scan once it gets the lease", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const readOfA = gate();
  const read = connector.deps.findings;
  const b = deliveryWithAHeldConflict(connector);

  const runA = taskRunner({ ...connector.deps, findings: () => readOfA.pass().then(read) }, run("scan-2", "execution-1"));
  await readOfA.reached;
  const runB = taskRunner(b.deps, run("scan-1", "execution-2"));
  await b.conflict.reached;
  readOfA.open();
  expect(await runA).toEqual({ success: true });
  b.conflict.open();

  expect(await runB).toEqual({ success: true });
  expect(connector.graph.requests.setObjects).toHaveLength(2);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-2", "execution-1", "success", undefined],
    ["scan-1", "execution-2", "success", undefined],
  ]);
});

// One writer for each connection, whatever the scan.
test("another scan of a connection whose sync is under way does not sync, and a scan of another connection does", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await onConnectionChange(connector.deps, change("CREATED", "connection-2"));
  const readOfTheFirst = gate();
  const read = connector.deps.findings;

  const first = taskRunner({ ...connector.deps, findings: () => readOfTheFirst.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfTheFirst.reached;
  expect(await taskRunner(connector.deps, run("scan-2", "execution-2"))).toEqual(COULD_NOT_COMPLETE);
  expect(await taskRunner(connector.deps, run("scan-1", "execution-3", TASK_2, "connection-2"))).toEqual({ success: true });
  readOfTheFirst.open();
  await first;

  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-2", "execution-2", "failure", "RETRYABLE_ERROR"],
    ["scan-1", "execution-3", "success", undefined],
    ["scan-1", "execution-1", "success", undefined],
  ]);
});

function errorNamed(name: string): Error {
  return Object.assign(new Error("synthetic outage"), { name });
}

// A storage in which the key of a lease cannot be deleted.
function withoutReleaseOfALease(kv: FakePrefixKv, outage: Error): ConnectorKv {
  return { ...kv, delete: (key) => (key.startsWith("v1:twg:lease:") ? Promise.reject(outage) : kv.delete(key)) };
}

// Review of e461949, M4: the scenario of the review. 150 documents; Teamwork Graph rejects one of
// the first batch and refuses the second batch with HTTP 429, and what the run stored for its
// scan cannot be deleted. In e461949 the key of the scan stayed, and the next delivery reported
// success without a call of setObjects.
test("a scan whose sync failed, and whose lease could not be released, is not reported as done by its next delivery", async () => {
  const connector = connectorOf(findingsForGraph(150));
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.graph.rejectDocuments([documentId(3)]);
  const refusedAfterTheFirstBatch: ConnectorDeps = {
    ...connector.deps,
    kv: withoutReleaseOfALease(connector.kv, new TypeError("synthetic outage")),
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        connector.graph.failEvery("setObjects", 429);
        return answer;
      },
    },
  };

  expect(await taskRunner(refusedAfterTheFirstBatch, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);
  connector.graph.succeedAgain("setObjects");
  expect(await taskRunner(connector.deps, run("scan-1", "execution-2"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 50]);
  expect(deliveriesOf(connector.graph)).toEqual([
    ["scan-1", "execution-1", "failure", "RATE_LIMITED"],
    ["scan-1", "execution-2", "failure", "RETRYABLE_ERROR"],
  ]);
  // Review Minor 1: the release that failed has a line of its own, and the line of the run has
  // the error of the sync.
  expect(connector.lines).toEqual([
    { handler: "taskRunner", error: "TypeError", step: "releaseLease" },
    { handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status: 429, accepted: 99, rejected: 1, unreadableProjects: 0, unreadableFindings: 0 },
    { handler: "taskRunner", error: "SyncInProgress" },
  ]);
  expect(keysOf(connector.kv).filter((key) => key.startsWith("v1:twg:scan:"))).toEqual([]);
  expect(keysOf(connector.kv)).toContain(leaseKeyOf("connection-1", WINDOW_OF_MIDNIGHT));

  // The lease that was left behind ends 16 minutes after its write. A delivery after that syncs.
  connector.at("2026-12-18T00:16:00.000Z");
  expect(await taskRunner(connector.deps, run("scan-1", "execution-3"))).toEqual({ success: true });
  expect(connector.graph.requests.setObjects.map((request) => request.objects.length)).toEqual([100, 50, 100, 50]);
});

// Review of e461949, Minor 1: a lease that could not be released ends by itself. The failure has
// a line of its own and does not change what the run reports.
test("a run whose lease cannot be released reports the success of its sync, and the failed release is logged without its text", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const withAnOutage: ConnectorDeps = { ...connector.deps, kv: withoutReleaseOfALease(connector.kv, errorNamed("synthetic.person@example.org")) };

  expect(await taskRunner(withAnOutage, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(deliveriesOf(connector.graph)).toEqual([["scan-1", "execution-1", "success", undefined]]);
  expect(connector.lines).toEqual([
    { handler: "taskRunner", accepted: 1, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 },
    { handler: "taskRunner", error: "UnexpectedError", step: "releaseLease" },
  ]);
  expect(JSON.stringify(connector.lines)).not.toMatch(/example.org|outage/);
  expect(connector.kv.entries().get(scanKeyOf("connection-1", "scan-1"))).toBe(GENERATION_1);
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
  // Review of e461949, Minor 2: a timeout of the request, which a later try can pass.
  { status: 408, failureReason: "RETRYABLE_ERROR" },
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

// Review of e461949, Minor 2: @forge/teamwork-graph 5.5.0 checks a request before it sends it,
// and throws. The same request fails the same way at every try. The connector sends no request
// that the SDK refuses, so the test gives the SDK one without an object; the error is the one
// that the SDK throws.
test("a run whose request the SDK refuses before it is sent reports the failure NON_RETRYABLE_ERROR", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const refusedByTheSdk: ConnectorDeps = {
    ...connector.deps,
    graph: { ...connector.graph.port, setObjects: (request) => sdkOfTeamworkGraph.setObjects({ ...request, objects: [] }) },
  };

  expect(await taskRunner(refusedByTheSdk, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(statusesOf(connector.graph)).toEqual([["failure", "NON_RETRYABLE_ERROR"]]);
  expect(connector.lines).toEqual([
    { handler: "taskRunner", error: "ForgeTeamWorkGraphValidationError", accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 },
  ]);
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

  // UPDATED reads the tombstone under the lease, which it then gives back.
  await onConnectionChange({ ...deps, kv: { ...kv, get: (key) => (key === tombstoneKeyOf("connection-1") ? withSuchAName() : kv.get(key)) } }, change("UPDATED"));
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

// What says that a scan is done is a marker that is
// written only after the sync of that scan ended. Its value is the generation of the connection,
// and Forge storage deletes it by itself, some time after 24 hours.
test("the marker of a scan is written after its sync, holds the generation of the connection and expires after 24 hours", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  const ofTheScan = scanKeyOf("connection-1", "scan-1");
  const steps: string[] = [];
  const noted: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      setObjects(request) {
        steps.push("setObjects");
        return connector.graph.port.setObjects(request);
      },
    },
    kv: {
      ...connector.kv,
      setExpiring(key, value, opts) {
        steps.push(key === ofTheScan ? "marker" : "lease");
        return connector.kv.setExpiring(key, value, opts);
      },
    },
  };

  await taskRunner(noted, run("scan-1", "execution-1"));

  expect(steps).toEqual(["lease", "setObjects", "marker"]);
  expect(connector.kv.entries().get(ofTheScan)).toBe(GENERATION_1);
  expect(connector.kv.hoursOf(ofTheScan)).toBe(24);
});

test("a second delivery of a scan hours later syncs nothing and reports success", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));

  connector.at("2026-12-18T02:00:00.000Z");
  expect(await taskRunner(connector.deps, run("scan-1", "execution-2"))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(statusesOf(connector.graph)).toEqual([
    ["success", undefined],
    ["success", undefined],
  ]);
});

// What an earlier version stored under the key of a scan, and what a connection of the same id
// stored before it was deleted and created again. None of them says that this connection has the
// documents of the scan.
test.each([
  { name: "true, as development 3.0.0 wrote", value: true },
  { name: "a time, as e461949 wrote when it took a scan", value: "2026-12-18T00:00:00.000Z" },
  { name: "the generation of a connection of before", value: "00000000-0000-4000-9000-000000000009" },
])("a key of a scan that holds $name is no marker of this connection: the scan syncs", async ({ value }) => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  await connector.kv.set(scanKeyOf("connection-1", "scan-1"), value);

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });

  expect(connector.graph.requests.setObjects).toHaveLength(1);
  expect(connector.kv.entries().get(scanKeyOf("connection-1", "scan-1"))).toBe(GENERATION_1);
});

// A failure leaves no marker. The number that the run stored
// before its first batch stays, as Teamwork Graph may hold documents with it.
test("a run whose sync fails leaves no marker of its scan and no lease, and keeps the number of the run", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.graph.failEvery("setObjects");

  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(keysOf(connector.kv)).toEqual([connectionKeyOf("connection-1"), runSequenceKeyOf("connection-1"), `v1:twg:task:${TASK_1}`]);
});

// The connection is read again before the marker is written. The documents
// of the second scan did not change, so no number is written, and the read before the marker is
// the one that finds the connection gone.
test("a run whose connection is deleted while its last batch is sent writes no marker and does not report success", async () => {
  const connector = connectorOf(findingsForGraph(3));
  await onConnectionChange(connector.deps, change("CREATED"));
  await taskRunner(connector.deps, run("scan-1", "execution-1"));
  const deleted = deletedDuringARun(connector);
  const deletedWhileItSends: ConnectorDeps = {
    ...connector.deps,
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        await deleted.begin();
        return answer;
      },
    },
  };

  expect(await taskRunner(deletedWhileItSends, run("scan-2", "execution-2"))).toEqual(COULD_NOT_COMPLETE);
  expect(await deleted.afterTheRun()).toEqual({ success: true });

  expect(keysOf(connector.kv)).toEqual([scanKeyOf("connection-1", "scan-1"), tombstoneKeyOf("connection-1")]);
  expect(statusesOf(connector.graph)).toEqual([
    ["success", undefined],
    ["failure", "ENTITY_NOT_FOUND"],
  ]);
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
  {
    // Review of e461949, Nit 2.
    name: "a scan id with a surrogate that has no pair",
    request: run("scan-\uD800", "execution-1"),
    line: { fields: ["scanId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(12) },
  },
  {
    name: "a connection id with a surrogate that has no pair",
    request: run("scan-1", "execution-1", TASK_1, "prefix\uD801"),
    line: { fields: ["connectionId"], request: "object", topLevelFields: FIELDS_OF_A_RUN, connectionId: textOf(7, { other: true }) },
  },
  {
    // Review of e461949, Nit 1.
    name: "a field that the connector does not know",
    request: { connectionId: "connection-1", taskId: TASK_1, taskExecutionId: "execution-1", syntheticPrivate01: true },
    line: { fields: ["scanId"], request: "object", topLevelFields: ["connectionId", "taskExecutionId", "taskId"], fieldsNotNamed: 1, connectionId: textOf(12) },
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

// Review of e461949 and of 796b835, Minor 3: e461949 stored a connection without a generation,
// and a TaskInfo of the form of today. In 796b835 every operation on such a record failed with
// ConnectorStateUnreadable. DELETED clears it, a run and UPDATED take
// its task for one that they do not know, and CREATED stores the connection in the form of today.
async function connectorWithARecordOfE461949(): Promise<Connector> {
  const connector = connectorOf(findingsForGraph(1));
  await connector.kv.set(connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1 });
  await connector.kv.set(`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" });
  return connector;
}

test("DELETED of a connection stored by e461949 removes its record and its TaskInfo", async () => {
  const { deps, kv, lines } = await connectorWithARecordOfE461949();

  expect(await onConnectionChange(deps, change("DELETED"))).toEqual({ success: true });

  expect(keysOf(kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(lines).toEqual([]);
});

test("a run of the task of a connection stored by e461949 is reported as not found, and syncs nothing", async () => {
  const { deps, graph, kv, lines } = await connectorWithARecordOfE461949();
  const stored = kv.entries();

  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.setObjects).toEqual([]);
  expect(statusesOf(graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(lines).toEqual([{ handler: "taskRunner", error: "TaskNotKnown" }]);
  expect(kv.entries()).toEqual(stored);
});

test("UPDATED of a connection stored by e461949 fails with TaskNotKnown, schedules nothing and writes nothing", async () => {
  const { deps, graph, kv, lines } = await connectorWithARecordOfE461949();
  const stored = kv.entries();

  expect(await onConnectionChange(deps, change("UPDATED"))).toEqual(COULD_NOT_COMPLETE);

  expect(graph.requests.scheduleOrUpdateTask).toEqual([]);
  expect(lines).toEqual([{ handler: "onConnectionChange", error: "TaskNotKnown" }]);
  expect(kv.entries()).toEqual(stored);
});

// The task id of the record stays, so the schedule of that task is
// updated.
test("CREATED of a connection stored by e461949 stores it in the form of today, under its task id, and schedules it", async () => {
  const { deps, graph, kv } = await connectorWithARecordOfE461949();

  expect(await onConnectionChange(deps, change("CREATED"))).toEqual({ success: true });

  expect(kv.entries()).toEqual(
    new Map<string, unknown>([
      [connectionKeyOf("connection-1"), { connectionId: "connection-1", taskId: TASK_1, generation: GENERATION_1, createdAt: 1797552000000, tombstonesSeen: 0 }],
      [`v1:twg:task:${TASK_1}`, { taskId: TASK_1, connection: sha256("connection-1"), taskType: "entity_ingestion_full" }],
    ]),
  );
  expect(graph.requests.scheduleOrUpdateTask.map((request) => request.task.taskId)).toEqual([TASK_1]);
  expect(await taskRunner(deps, run("scan-1", "execution-1"))).toEqual({ success: true });
});

function statusesOf(graph: FakeGraph): unknown[] {
  return graph.requests.updateTaskStatus.map((request) => [request.status, request.failureReason]);
}

// Review of e461949, M5: the order that the reviewer reproduced. A run of the task is past the
// check of its TaskInfo. UPDATED has begun. DELETED comes. UPDATED goes on, and then the run. In
// e461949 UPDATED stored a connection and a TaskInfo again, and the run tried its three batches.
// The run holds the lease while it reads, so UPDATED and DELETED wait for it;
// DELETED has written its tombstone, which the run reads before its first batch and UPDATED reads
// under the lease. DELETED clears the state last.
test("an UPDATED that goes on after DELETED brings nothing of the connection back, and the run that was under way sends no batch", async () => {
  const connector = connectorOf([]);
  await onConnectionChange(connector.deps, change("CREATED"));
  connector.holds(findingsForGraph(250));
  const readOfTheRun = gate();
  const pauseOfUpdated = gate();
  const pauseOfDeleted = gate();
  const read = connector.deps.findings;

  const running = taskRunner({ ...connector.deps, findings: () => readOfTheRun.pass().then(read) }, run("scan-1", "execution-1"));
  await readOfTheRun.reached;
  const updated = onConnectionChange({ ...connector.deps, pause: () => pauseOfUpdated.pass() }, change("UPDATED"));
  await Promise.race([updated, pauseOfUpdated.reached]);
  const deleted = onConnectionChange({ ...connector.deps, pause: () => pauseOfDeleted.pass() }, change("DELETED"));
  await Promise.race([deleted, pauseOfDeleted.reached]);
  readOfTheRun.open();
  expect(await running).toEqual(COULD_NOT_COMPLETE);
  pauseOfUpdated.open();
  expect(await updated).toEqual(COULD_NOT_COMPLETE);
  pauseOfDeleted.open();
  expect(await deleted).toEqual({ success: true });

  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(connector.graph.requests.scheduleOrUpdateTask).toHaveLength(1);
  expect(connector.graph.requests.setObjects).toEqual([]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
  expect(connector.lines).toEqual([
    { handler: "taskRunner", error: "ConnectionGone", accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 },
    { handler: "onConnectionChange", error: "ConnectionGone" },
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
  const deleted = deletedDuringARun(connector);
  const deletedWhileItReads: ConnectorDeps = {
    ...connector.deps,
    findings: async () => {
      await deleted.begin();
      return read();
    },
  };

  expect(await taskRunner(deletedWhileItReads, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);
  expect(await deleted.afterTheRun()).toEqual({ success: true });

  expect(keysOf(connector.kv)).toEqual([tombstoneKeyOf("connection-1")]);
  expect(statusesOf(connector.graph)).toEqual([["failure", "ENTITY_NOT_FOUND"]]);
});

// The run holds the generation of its start. A connection that was deleted
// and created again after the run read it is stored and has no tombstone, and is not the
// connection of the run. Both changes hold the lease, so they come before the run
// takes it, and the run reads the connection again before it writes its lease.
test("a run whose connection is deleted and created again before it takes the lease sends nothing", async () => {
  const connector = connectorOf(findingsForGraph(250));
  await onConnectionChange(connector.deps, change("CREATED"));
  let changed = false;
  const createdAgainAfterItsRead: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      async get(key) {
        const stored = await connector.kv.get(key);
        if (key === scanKeyOf("connection-1", "scan-1") && !changed) {
          changed = true;
          expect(await onConnectionChange(connector.deps, change("DELETED"))).toEqual({ success: true });
          // A CREATED less than 30 seconds after a DELETED fails. The
          // run tries the lease only until a minute after its start.
          connector.at("2026-12-18T00:00:31.000Z");
          expect(await onConnectionChange(connector.deps, change("CREATED"))).toEqual({ success: true });
        }
        return stored;
      },
    },
  };

  expect(await taskRunner(createdAgainAfterItsRead, run("scan-1", "execution-1"))).toEqual(COULD_NOT_COMPLETE);

  expect(connector.graph.requests.setObjects).toEqual([]);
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

// Review of e461949, Nit 2: a character outside the first plane is two surrogates that belong
// together, which is well-formed text.
test("a connection id and a scan id with a character of two surrogates are taken", async () => {
  const { deps, graph } = connectorOf(findingsForGraph(1));
  const connectionId = "synthetic-\uD83D\uDE00";

  expect(await onConnectionChange(deps, change("CREATED", connectionId))).toEqual({ success: true });
  expect(await taskRunner(deps, run("scan-\uD83D\uDE00", "execution-1", TASK_1, connectionId))).toEqual({ success: true });

  expect(graph.requests.setObjects).toHaveLength(1);
});

// Review of 7a9eef4, Major 1: Teamwork Graph accepted B, and the storage failed after that. In
// 7a9eef4 the connector remembered A with the number that A was accepted with, sent A again with
// that number, and Teamwork Graph kept B, which ContextGuard no longer shows.
// Every run stores one number above the number of the run before, before it sends
// its first batch, and sends every document with it.
test("A, then B that Teamwork Graph accepts before the storage fails, then A again: Teamwork Graph holds A, with a greater number than B", async () => {
  const connector = connectorOf(findingsForGraph(1));
  await onConnectionChange(connector.deps, change("CREATED"));
  expect(await taskRunner(connector.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  let outage = false;
  const failWhileOut = (): Promise<never> => Promise.reject(new Error("synthetic outage of the storage"));
  const storageFailsAfterTheBatch: ConnectorDeps = {
    ...connector.deps,
    kv: {
      ...connector.kv,
      set: (key, value, opts) => (outage ? failWhileOut() : connector.kv.set(key, value, opts)),
      setExpiring: (key, value, opts) => (outage ? failWhileOut() : connector.kv.setExpiring(key, value, opts)),
    },
    graph: {
      ...connector.graph.port,
      async setObjects(request) {
        const answer = await connector.graph.port.setObjects(request);
        outage = true;
        return answer;
      },
    },
  };

  connector.holds(findingsForGraph(1).map((given) => ({ ...given, verdict: "UNKNOWN" })));
  connector.at("2026-12-18T00:20:00.000Z");
  expect(await taskRunner(storageFailsAfterTheBatch, run("scan-2", "execution-2"))).toEqual(COULD_NOT_COMPLETE);
  const numberOfB = connector.graph.requests.setObjects.at(-1)?.objects[0]?.updateSequenceNumber ?? Number.POSITIVE_INFINITY;
  expect(connector.graph.documentOf("connection-1", documentId(0))).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Insufficient context", updateSequenceNumber: numberOfB });

  connector.holds(findingsForGraph(1));
  connector.at("2026-12-18T00:40:00.000Z");
  expect(await taskRunner(connector.deps, run("scan-3", "execution-3"))).toEqual({ success: true });

  const numberOfA = connector.graph.requests.setObjects.at(-1)?.objects[0]?.updateSequenceNumber ?? Number.NEGATIVE_INFINITY;
  expect(connector.graph.documentOf("connection-1", documentId(0))).toMatchObject({ displayName: "ContextGuard: Who requested the medication — Confirmed conflict", updateSequenceNumber: numberOfA });
  expect(numberOfA).toBeGreaterThan(numberOfB);
});
