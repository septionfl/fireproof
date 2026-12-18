import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";

import { kvsAsKvLike } from "../../src/adapters/kv";
import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { onConnectionChange, taskRunner } from "../../src/connector/index";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";
import { seqGen } from "../helpers/generation-ids";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SITE_OF_JIRA = "ari:cloud:jira::site/synthetic-cloud-id";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ToGateway = { target: unknown; method: string; path: string; connection: unknown; body: unknown };

type Runtime = {
  // Every request to the gateway of Atlassian, in call order: GraphQL and Teamwork Graph.
  toGateway: ToGateway[];
  // The target and the path of every request to Jira.
  toJira: unknown[];
  storedKeys(): string[];
};

const InitSchema = z.object({ method: z.string().optional(), body: z.string().optional(), headers: z.record(z.string(), z.unknown()).optional() });
const EntitiesSchema = z.object({ entities: z.array(z.object({ id: z.string() })) });

// What the gateway answers. The paths and bodies of Teamwork Graph are the ones that
// @forge/teamwork-graph 5.5.0 sends (out/graph.js and out/utils/endpoints.js): the path has the
// text {contextAri} when the function runs for a Jira site, and Forge fills it in.
function gatewayResponseTo(path: string, body: unknown, hostName: string | null, toDocuments: (() => Response) | undefined): Response {
  if (path === "/graphql") {
    return Response.json({ data: { tenantContexts: hostName === null ? [null] : [{ hostName }] } });
  }
  if (path === "/graph/connector/{contextAri}/entities" && toDocuments !== undefined) {
    return toDocuments();
  }
  if (path === "/graph/connector/{contextAri}/entities") {
    const accepted = EntitiesSchema.parse(body).entities.map((entity) => ({ entityType: "atlassian:document", entityId: { id: entity.id } }));
    return Response.json({ accepted, rejected: [], validEntities: [] });
  }
  if (path === "/graph/connector/{contextAri}/task/schedule") {
    return Response.json({ status: "ACCEPTED", message: "synthetic" }, { status: 202 });
  }
  if (/^\/graph\/connector\/\{contextAri\}\/scan\/[^/]+\/taskExecution\/[^/]+\/status$/.test(path)) {
    return Response.json({ status: "ACCEPTED", message: "synthetic" }, { status: 202 });
  }
  return new Response(null, { status: 404 });
}

// The runtime of Forge, as @forge/api, @forge/kvs and @forge/teamwork-graph reach it: one
// function for every request (tests/rovo/index.test.ts), and the context of the installation.
// hostName null: the gateway knows no tenant for the cloud id. jira: what Jira answers to a
// request, which is a 404 unless a test gives its server info. toDocuments: what the gateway
// answers to documents, in the place of accepting them all.
function forgeRuntime(
  hostName: string | null = "example.atlassian.net",
  jira: () => Response = () => new Response(null, { status: 404 }),
  toDocuments?: () => Response,
): Runtime {
  const storage = fakeForgeStorage();
  const toGateway: ToGateway[] = [];
  const toJira: unknown[] = [];
  vi.stubGlobal("__forge_runtime__", {
    contextAri: SITE_OF_JIRA,
    lambdaContext: {},
    appContext: {
      appId: "synthetic-app",
      environmentId: "synthetic-environment",
      installationId: "synthetic-installation",
      installation: { ari: { installationId: "synthetic-installation" }, contexts: [{ cloudId: "synthetic-cloud-id", toString: () => SITE_OF_JIRA }] },
    },
  });
  vi.stubGlobal("__forge_fetch__", (target: object, path: string, init: unknown) => {
    const { method = "GET", body = "", headers = {} } = InitSchema.parse(init);
    if ("remote" in target && target.remote === "stargate") {
      const sent: unknown = body === "" ? undefined : JSON.parse(body);
      toGateway.push({ target, method, path, connection: headers["Atl-Connection-Id"], body: sent });
      return Promise.resolve(gatewayResponseTo(path, sent, hostName, toDocuments));
    }
    if ("remote" in target && target.remote === "jira") {
      toJira.push({ target, method, path });
      return Promise.resolve(jira());
    }
    return storage.fetch(target, path, { body });
  });
  return { toGateway, toJira, storedKeys: () => [...storage.stored.keys()].sort() };
}

async function projectWithTheSample(projectId: string): Promise<void> {
  const repo = await openKvsRepository(kvsAsKvLike, projectId, seqGen());
  await importBundle({ repo, now: () => "2026-12-10T03:00:00.000Z" }, buildSampleBundle(), { accountId: "synthetic-account-1" }, "BUNDLED");
}

function logged(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls.map(([line]) => (typeof line === "string" ? (JSON.parse(line) as unknown) : line));
}

const AS_APP = { type: "fpp", provider: "app", remote: "stargate" };

// The id of the task that Connect scheduled.
function scheduledTaskId(runtime: Runtime): string {
  return z.object({ task: z.object({ taskId: z.string() }) }).parse(runtime.toGateway[0]?.body).task.taskId;
}

// Connect stores the connection and schedules its task. It reads no finding and
// sends no document.
test("Connect schedules the task as the app, stores the connection, and sends no document", async () => {
  const runtime = forgeRuntime();
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");

  expect(await onConnectionChange({ action: "CREATED", connectionId: "connection-1", configProperties: {} })).toEqual({ success: true });

  expect(runtime.toGateway).toHaveLength(1);
  expect(runtime.toGateway[0]).toMatchObject({
    target: AS_APP,
    method: "PUT",
    path: "/graph/connector/{contextAri}/task/schedule",
    connection: "connection-1",
    body: { connectionId: "connection-1", scheduleInterval: { value: 5, timeUnit: "minutes" }, task: { taskType: "entity_ingestion_full", taskId: expect.stringMatching(UUID_V4) as unknown } },
  });
  expect(runtime.storedKeys().filter((key) => key.startsWith("v1:twg:")).map((key) => key.split(":")[2])).toEqual(["connection", "task"]);
  expect(logged(info)).toEqual([]);
});

test("the first run of the scheduled task sends the findings of the site to Teamwork Graph as the app", async () => {
  const runtime = forgeRuntime();
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1", configProperties: {} });

  expect(await taskRunner({ connectionId: "connection-1", taskId: scheduledTaskId(runtime), scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({ success: true });

  const [, site, entities] = runtime.toGateway;
  expect(runtime.toGateway).toHaveLength(4);
  expect(site).toMatchObject({ target: AS_APP, method: "POST", path: "/graphql", body: { variables: { cloudIds: ["synthetic-cloud-id"] } } });
  expect(entities).toMatchObject({ target: AS_APP, method: "POST", path: "/graph/connector/{contextAri}/entities", connection: "connection-1" });
  const sent = z.object({ entities: z.array(z.object({ id: z.string(), url: z.string(), displayName: z.string() })) }).parse(entities.body).entities;
  expect(sent).toHaveLength(7);
  expect(new Set(sent.map((document) => document.url))).toEqual(new Set(["https://example.atlassian.net"]));
  expect(sent.map((document) => document.displayName)).toContain("ContextGuard: Dosage instructions — Revalidation required");
  // The connector stores the connection, its TaskInfo, the key of the scan and the
  // numbers of the documents that it sent.
  expect(new Set(runtime.storedKeys().filter((key) => key.startsWith("v1:twg:")).map((key) => key.split(":")[2]))).toEqual(new Set(["connection", "scan", "sequence", "task"]));
  // The one line of a sync, with numbers only.
  expect(logged(info)).toEqual([{ handler: "taskRunner", accepted: 7, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});

// The id of a connection is not held to letters, digits,
// dot, underscore and hyphen. It goes to Teamwork Graph as it came, and no stored key holds it.
test("a connection id with colons and a slash reaches Teamwork Graph under that id, at Connect and in a run", async () => {
  const runtime = forgeRuntime();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  const connectionId = "synthetic:cloud::connection/7f3a";

  expect(await onConnectionChange({ action: "CREATED", connectionId, configProperties: {} })).toEqual({ success: true });
  expect(await taskRunner({ connectionId, taskId: scheduledTaskId(runtime), scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({ success: true });

  const [schedule, , entities] = runtime.toGateway;
  expect(schedule).toMatchObject({ path: "/graph/connector/{contextAri}/task/schedule", connection: connectionId, body: { connectionId } });
  expect(entities).toMatchObject({ path: "/graph/connector/{contextAri}/entities", connection: connectionId });
  const ofTheConnector = runtime.storedKeys().filter((key) => key.startsWith("v1:twg:"));
  expect(ofTheConnector.filter((key) => !/^v1:twg:(connection:[0-9a-f]{64}|scan:[0-9a-f]{64}:[0-9a-f]{64}|sequence:[0-9a-f]{64}:[0-9a-f]|task:[0-9a-f-]{36})$/.test(key))).toEqual([]);
  expect(ofTheConnector.filter((key) => !key.startsWith("v1:twg:sequence:"))).toHaveLength(3);
});

// After a reset the findings are gone, and the next run asks
// Teamwork Graph for no deletion. Its only requests are the site and the status.
test("a run after a reset of the project sends no document and asks for no deletion", async () => {
  const runtime = forgeRuntime();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });
  const taskId = z.object({ task: z.object({ taskId: z.string() }) }).parse(runtime.toGateway[0]?.body).task.taskId;
  await (await openKvsRepository(kvsAsKvLike, "10000", seqGen())).reset();
  const before = runtime.toGateway.length;

  expect(await taskRunner({ connectionId: "connection-1", taskId, scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({ success: true });

  expect(runtime.toGateway.slice(before).map((sent) => [sent.method, sent.path])).toEqual([
    ["POST", "/graphql"],
    ["POST", "/graph/connector/{contextAri}/scan/scan-1/taskExecution/execution-1/status"],
  ]);
});

test("a run of the scheduled task syncs and reports its status under the ids of the run", async () => {
  const runtime = forgeRuntime();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });
  const taskId = z.object({ task: z.object({ taskId: z.string() }) }).parse(runtime.toGateway[0]?.body).task.taskId;

  expect(await taskRunner({ connectionId: "connection-1", taskId, scanId: "scan-1", taskExecutionId: "execution-1", connectorFormFields: {} })).toEqual({ success: true });

  expect(runtime.toGateway.at(-1)).toMatchObject({
    target: AS_APP,
    method: "POST",
    path: "/graph/connector/{contextAri}/scan/scan-1/taskExecution/execution-1/status",
    connection: "connection-1",
    body: { connectionId: "connection-1", status: "success", task: { taskId } },
  });
});

// The ids of a scan and of
// an execution have no documented form. The connector gives them back as they came, and holds
// neither in a key.
test("a run under ids with colons and other characters that leave a path whole reports its status under those ids", async () => {
  const runtime = forgeRuntime();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });
  const taskId = z.object({ task: z.object({ taskId: z.string() }) }).parse(runtime.toGateway[0]?.body).task.taskId;
  const scanId = "synthetic:scan::7f3a=1~b";
  const taskExecutionId = "synthetic.execution:2";

  expect(await taskRunner({ connectionId: "connection-1", taskId, scanId, taskExecutionId })).toEqual({ success: true });

  expect(runtime.toGateway.at(-1)).toMatchObject({
    method: "POST",
    path: "/graph/connector/{contextAri}/scan/synthetic:scan::7f3a=1~b/taskExecution/synthetic.execution:2/status",
    body: { connectionId: "connection-1", status: "success", task: { taskId } },
  });
  const ofScans = runtime.storedKeys().filter((key) => key.startsWith("v1:twg:scan:"));
  expect(ofScans).toHaveLength(1);
  expect(ofScans.filter((key) => !/^v1:twg:scan:[0-9a-f]{64}:[0-9a-f]{64}$/.test(key))).toEqual([]);
});

// The limit of @forge/teamwork-graph 5.5.0 that the SDK implements (out/graph.js,
// updateTaskStatus): the SDK puts both ids into the path with a text replacement and encodes
// neither. A slash adds a segment, a question mark and a number sign end the path, and the SDK
// reads a pattern of the replacement in the place of the characters that came. The connector
// does not change an id, so the path is what the SDK makes of it; what the gateway does with such
// a path is not known.
test.each([
  { what: "a slash", scanId: "synthetic/scan", path: "/graph/connector/{contextAri}/scan/synthetic/scan/taskExecution/execution-1/status" },
  { what: "a question mark and a number sign", scanId: "synthetic?scan#1", path: "/graph/connector/{contextAri}/scan/synthetic?scan#1/taskExecution/execution-1/status" },
  { what: "a pattern of a text replacement", scanId: "synthetic$&scan", path: "/graph/connector/{contextAri}/scan/synthetic{scanId}scan/taskExecution/execution-1/status" },
])("the SDK puts a scan id with $what into the path of the status without encoding it", async ({ scanId, path }) => {
  const runtime = forgeRuntime();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });
  const taskId = z.object({ task: z.object({ taskId: z.string() }) }).parse(runtime.toGateway[0]?.body).task.taskId;
  const before = runtime.toGateway.length;

  await taskRunner({ connectionId: "connection-1", taskId, scanId, taskExecutionId: "execution-1" });

  expect(runtime.toGateway.slice(before).map((sent) => [sent.method, sent.path])).toEqual([
    ["POST", "/graphql"],
    ["POST", "/graph/connector/{contextAri}/entities"],
    ["POST", path],
  ]);
});

// Decided 18 Dec: when the gateway names no site, Jira is asked for its base URL, as the app.
test("a site that the gateway does not name is taken from the server info of Jira, and the log says so", async () => {
  const runtime = forgeRuntime(null, () => Response.json({ baseUrl: "https://example.atlassian.net", version: "1001.0.0-SNAPSHOT" }));
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });

  expect(await taskRunner({ connectionId: "connection-1", taskId: scheduledTaskId(runtime), scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({ success: true });

  expect(runtime.toJira).toEqual([{ target: { type: "fpp", provider: "app", remote: "jira" }, method: "GET", path: "/rest/api/3/serverInfo" }]);
  const sent = z.object({ entities: z.array(z.object({ url: z.string() })) }).parse(runtime.toGateway.at(-2)?.body).entities;
  expect(sent).toHaveLength(7);
  expect(new Set(sent.map((document) => document.url))).toEqual(new Set(["https://example.atlassian.net"]));
  expect(logged(error)).toEqual([{ handler: "siteUrl", error: "GatewayGaveNoSite", gateway: "NO_HOST_NAME" }]);
});

// Without the site no link can be built, so nothing is sent, and the log says why.
test("a site that neither the gateway nor Jira names sends nothing and is logged as an error", async () => {
  const runtime = forgeRuntime(null);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });

  expect(await taskRunner({ connectionId: "connection-1", taskId: scheduledTaskId(runtime), scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({
    success: false,
    message: "ContextGuard could not complete this request. Try again.",
  });

  expect(runtime.toGateway.map((sent) => sent.path)).toEqual([
    "/graph/connector/{contextAri}/task/schedule",
    "/graphql",
    "/graph/connector/{contextAri}/scan/scan-1/taskExecution/execution-1/status",
  ]);
  expect(runtime.toGateway.at(-1)?.body).toMatchObject({ status: "failure", failureReason: "RETRYABLE_ERROR" });
  expect(logged(error)).toEqual([
    { handler: "siteUrl", error: "GatewayGaveNoSite", gateway: "NO_HOST_NAME" },
    { handler: "taskRunner", error: "SiteUrlUnavailable", gateway: "NO_HOST_NAME", jira: "REQUEST_REFUSED 404" },
  ]);
});

// Review of e461949, Minor 2: the reason of a failure, with the answer of the gateway going
// through @forge/teamwork-graph 5.5.0. HTTP 408 is a timeout of the request, which a later try
// can pass (RFC 9110, section 15.5.9).
test.each([
  { status: 400, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 401, failureReason: "UNAUTHORIZED" },
  { status: 403, failureReason: "UNAUTHORIZED" },
  { status: 404, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 408, failureReason: "RETRYABLE_ERROR" },
  { status: 413, failureReason: "NON_RETRYABLE_ERROR" },
  { status: 429, failureReason: "RATE_LIMITED" },
  { status: 500, failureReason: "RETRYABLE_ERROR" },
  { status: 503, failureReason: "RETRYABLE_ERROR" },
])("documents that the gateway refuses with HTTP $status are reported through the SDK as the failure $failureReason", async ({ status, failureReason }) => {
  const runtime = forgeRuntime("example.atlassian.net", undefined, () => Response.json({ message: "synthetic refusal" }, { status }));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await projectWithTheSample("10000");
  await onConnectionChange({ action: "CREATED", connectionId: "connection-1" });

  expect(await taskRunner({ connectionId: "connection-1", taskId: scheduledTaskId(runtime), scanId: "scan-1", taskExecutionId: "execution-1" })).toEqual({
    success: false,
    message: "ContextGuard could not complete this request. Try again.",
  });

  expect(runtime.toGateway.at(-1)).toMatchObject({
    path: "/graph/connector/{contextAri}/scan/scan-1/taskExecution/execution-1/status",
    body: { status: "failure", failureReason },
  });
  expect(logged(error)).toEqual([{ handler: "taskRunner", error: "GraphRefused", operation: "setObjects", status, accepted: 0, rejected: 0, unreadableProjects: 0, unreadableFindings: 0 }]);
});
