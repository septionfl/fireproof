import { expect, test } from "vitest";

import { JiraError, JiraPathError, createJiraClient, type RequestJira } from "../../src/adapters/jira";

type Call = { path: string; method: string | undefined };

function jiraAnswering(status: number, body: unknown): { request: RequestJira; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    request: (path, init) => {
      calls.push({ path, method: init?.method });
      return Promise.resolve({ status, json: () => Promise.resolve(body) });
    },
  };
}

// What Jira answers for mypermissions: every permission that was asked for, with more fields than
// the one that is read here.
function permissionsBody(have: Record<string, boolean>): unknown {
  return {
    permissions: Object.fromEntries(
      Object.entries(have).map(([key, havePermission]) => [key, { id: "0", key, name: key, type: "PROJECT", description: "", havePermission }]),
    ),
  };
}

// myPermissions.
test("myPermissions asks for the three permissions of one project, and gives the ones that the caller has", async () => {
  const jira = jiraAnswering(200, permissionsBody({ BROWSE_PROJECTS: true, ADMINISTER_PROJECTS: false, CREATE_ISSUES: true }));

  const permissions = await createJiraClient(jira.request).myPermissions("10000");

  expect([...permissions].sort()).toEqual(["BROWSE_PROJECTS", "CREATE_ISSUES"]);
  expect(jira.calls).toEqual([
    { path: "/rest/api/3/mypermissions?projectId=10000&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS,CREATE_ISSUES", method: undefined },
  ]);
});

test("a permission that the answer does not name, or names without havePermission true, is not given", async () => {
  const jira = jiraAnswering(200, permissionsBody({ ADMINISTER_PROJECTS: true, EDIT_ISSUES: true }));
  expect([...(await createJiraClient(jira.request).myPermissions("10000"))]).toEqual(["ADMINISTER_PROJECTS"]);
});

// The id goes into the path, so anything but digits is refused before a request is made.
test.each(["10 OR 1", "10000&permissions=ADMINISTER_JIRA", "", "10000/../1", "abc"])("a project id of %j is refused without a request", async (projectId) => {
  const jira = jiraAnswering(200, permissionsBody({ BROWSE_PROJECTS: true }));
  await expect(createJiraClient(jira.request).myPermissions(projectId)).rejects.toBeInstanceOf(JiraPathError);
  expect(jira.calls).toEqual([]);
});

// Permissions are read from an answer with 200 only, whatever the body holds.
test.each([202, 302])("an answer with status %i and permissions in its body is a JiraError with that status", async (status) => {
  const jira = jiraAnswering(status, permissionsBody({ BROWSE_PROJECTS: true, ADMINISTER_PROJECTS: true, CREATE_ISSUES: true }));
  const rejection: unknown = await createJiraClient(jira.request)
    .myPermissions("10000")
    .then(
      () => {
        throw new Error("the call was not refused");
      },
      (reason: unknown) => reason,
    );
  expect(rejection).toBeInstanceOf(JiraError);
  expect(rejection).toHaveProperty("status", status);
  expect(rejection).toHaveProperty("message", `Jira answered with status ${String(status)}.`);
});

test.each([400, 401, 403, 404, 500, 503])("an answer with status %i is a JiraError with that status", async (status) => {
  const jira = jiraAnswering(status, { errorMessages: ["Synthetic failure"] });
  const rejection: unknown = await createJiraClient(jira.request)
    .myPermissions("10000")
    .then(
      () => {
        throw new Error("the call was not refused");
      },
      (reason: unknown) => reason,
    );
  expect(rejection).toBeInstanceOf(JiraError);
  expect(rejection).toHaveProperty("status", status);
  // The message is for the log: it has the status and nothing of the answer.
  expect(rejection).toHaveProperty("message", `Jira answered with status ${String(status)}.`);
});

test.each([
  { name: "no permissions", body: {} },
  { name: "permissions that are no object", body: { permissions: ["BROWSE_PROJECTS"] } },
  { name: "a permission without havePermission", body: { permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS" } } } },
  { name: "havePermission that is no boolean", body: { permissions: { BROWSE_PROJECTS: { havePermission: "true" } } } },
  { name: "no object", body: "ok" },
])("an answer with $name is a JiraError, and gives no permission", async ({ body }) => {
  const jira = jiraAnswering(200, body);
  await expect(createJiraClient(jira.request).myPermissions("10000")).rejects.toBeInstanceOf(JiraError);
});
