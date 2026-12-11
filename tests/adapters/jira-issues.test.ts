import { expect, test } from "vitest";

import { DEFINITE_REJECTION_STATUSES, JiraError, JiraPathError, createJiraClient, type AdfDoc, type IssueBinding, type RequestJira } from "../../src/adapters/jira";

type Call = { path: string; method: string | undefined; body: unknown };
type Answer = { status: number; body: unknown };

function valueOf(json: string): unknown {
  const value: unknown = JSON.parse(json);
  return value;
}

// A RequestJira that notes (path, init) and gives the answers that the test
// prepared, one for each request. The body of a request is noted as the value that its JSON holds.
function jiraAnswering(...answers: Answer[]): { request: RequestJira; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    request: (path, init) => {
      const answer = answers.at(calls.length);
      calls.push({ path, method: init?.method, body: init?.body === undefined ? undefined : valueOf(init.body) });
      if (answer === undefined) {
        return Promise.reject(new Error("the test prepared no answer for this request"));
      }
      return Promise.resolve({ status: answer.status, json: () => Promise.resolve(answer.body) });
    },
  };
}

function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
}

async function expectJiraError(attempt: Promise<unknown>, status: number): Promise<void> {
  const rejection = await rejectionOf(attempt);
  expect(rejection).toBeInstanceOf(JiraError);
  expect(rejection).toHaveProperty("status", status);
}

const BINDING: IssueBinding = { findingId: `f_${"1".repeat(32)}`, correlationKey: "0123456789ab", artifactHash: "a".repeat(64) };
const LABEL = "cg-0123456789ab";

// The statuses as the spike saw them ("Hasil spike", statusCategory.key).
const TO_DO = { name: "To Do", id: "10000", statusCategory: { id: 2, key: "new", colorName: "blue-gray", name: "To Do" } };
const IN_PROGRESS = { name: "In Progress", id: "3", statusCategory: { id: 4, key: "indeterminate", colorName: "yellow", name: "In Progress" } };
const DONE = { name: "Done", id: "10002", statusCategory: { id: 3, key: "done", colorName: "green", name: "Done" } };

// One element of issues[] of search/jql, as the spike saw it: the property holds its value with no
// wrapper of key and value.
function found(id: string, key: string, fields: Record<string, unknown>, contextguard?: unknown): unknown {
  return { expand: "", id, key, properties: contextguard === undefined ? {} : { contextguard }, fields };
}

function searchAnswer(...issues: unknown[]): Answer {
  return { status: 200, body: { issues, isLast: true } };
}

const UNSAFE_PROJECT_IDS = ["10 OR 1", "", "10000/../1", "MHI", '10000 OR labels = "x"'];

// Tenant test: the array of createmeta is issueTypes, the subtask comes first, and "Task" in
// the space of the spike has the id 10005.
function issueTypesAnswer(...issueTypes: { id: string; name: string; subtask: boolean }[]): Answer {
  return {
    status: 200,
    body: {
      startAt: 0,
      maxResults: 50,
      total: issueTypes.length,
      issueTypes: issueTypes.map((issueType) => ({ ...issueType, description: "", untranslatedName: issueType.name, hierarchyLevel: issueType.subtask ? -1 : 0 })),
    },
  };
}

test("pickIssueTypeId asks for the issue types of the project, and picks the one named Task that is no subtask", async () => {
  const jira = jiraAnswering(
    issueTypesAnswer(
      { id: "10007", name: "Task", subtask: true },
      { id: "10006", name: "Epic", subtask: false },
      { id: "10005", name: "Task", subtask: false },
    ),
  );

  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("10005");
  expect(jira.calls).toEqual([{ path: "/rest/api/3/issue/createmeta/10000/issuetypes", method: undefined, body: undefined }]);
});

test("pickIssueTypeId picks the first issue type that is no subtask when none is named Task", async () => {
  const jira = jiraAnswering(
    issueTypesAnswer(
      { id: "10007", name: "Subtask", subtask: true },
      { id: "10006", name: "Epic", subtask: false },
      { id: "10008", name: "Story", subtask: false },
    ),
  );
  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("10006");
});

test.each([
  { name: "subtasks only", answer: issueTypesAnswer({ id: "10007", name: "Task", subtask: true }) },
  { name: "no issue type", answer: issueTypesAnswer() },
  { name: "an array under another name", answer: { status: 200, body: { values: [{ id: "10005", name: "Task", subtask: false }] } } },
  { name: "status 400", answer: { status: 400, body: { errorMessages: ["Synthetic failure"] } } },
  { name: "status 500", answer: { status: 500, body: {} } },
])("pickIssueTypeId is a JiraError with the status of the answer for $name", async ({ answer }) => {
  const jira = jiraAnswering(answer);
  await expectJiraError(createJiraClient(jira.request).pickIssueTypeId("10000"), answer.status);
});

test.each(UNSAFE_PROJECT_IDS)("a project id of %j is refused without a request", async (projectId) => {
  const jira = jiraAnswering();
  const client = createJiraClient(jira.request);
  await expect(client.pickIssueTypeId(projectId)).rejects.toBeInstanceOf(JiraPathError);
  await expect(client.findIssuesByLabel(projectId, LABEL, BINDING)).rejects.toBeInstanceOf(JiraPathError);
  await expect(client.listRemediationIssues(projectId)).rejects.toBeInstanceOf(JiraPathError);
  expect(jira.calls).toEqual([]);
});

const DESCRIPTION: AdfDoc = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Synthetic description" }] }] };

const NEW_ISSUE = {
  projectId: "10000",
  issueTypeId: "10005",
  summary: "Resolve dosageInstruction conflict in case-t",
  description: DESCRIPTION,
  labels: ["contextguard", LABEL],
  binding: BINDING,
};

// createIssue: the property that binds the issue to its finding is in
// the same body (accepted at create).
test("createIssue posts the fields and the contextguard property in one body, and gives the id and the key of the answer", async () => {
  const jira = jiraAnswering({ status: 201, body: { id: "10001", key: "MHI-2", self: "https://example.invalid/rest/api/3/issue/10001" } });

  expect(await createJiraClient(jira.request).createIssue(NEW_ISSUE)).toEqual({ id: "10001", key: "MHI-2" });
  expect(jira.calls).toEqual([
    {
      path: "/rest/api/3/issue",
      method: "POST",
      body: {
        fields: {
          project: { id: "10000" },
          issuetype: { id: "10005" },
          summary: "Resolve dosageInstruction conflict in case-t",
          description: DESCRIPTION,
          labels: ["contextguard", LABEL],
        },
        properties: [{ key: "contextguard", value: { findingId: BINDING.findingId, correlationKey: "0123456789ab", artifactHash: BINDING.artifactHash } }],
      },
    },
  ]);
});

// Plan: anything but 201 is a JiraError with the status of the answer.
test.each([200, 400, 401, 403, 404, 409, 500, 504])("createIssue is a JiraError with status %i when Jira answers with it", async (status) => {
  const jira = jiraAnswering({ status, body: { id: "10001", key: "MHI-2" } });
  await expectJiraError(createJiraClient(jira.request).createIssue(NEW_ISSUE), status);
});

test("createIssue is a JiraError with status 201 when the answer names no issue", async () => {
  const jira = jiraAnswering({ status: 201, body: { key: "MHI-2" } });
  await expectJiraError(createJiraClient(jira.request).createIssue(NEW_ISSUE), 201);
});

// Tenant test: the three creates that Jira refused were all answered with 400, and no other
// status was seen for a refusal.
test("the only status of a definite rejection is 400", () => {
  expect([...DEFINITE_REJECTION_STATUSES]).toEqual([400]);
});

// findIssuesByLabel: the search asks for the property too.
test("findIssuesByLabel searches the project for the label, at most two issues, with the status and the contextguard property", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, BINDING)));

  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10001", key: "MHI-2" }]);
  expect(jira.calls).toEqual([
    {
      path: "/rest/api/3/search/jql",
      method: "POST",
      body: { jql: 'project = 10000 AND labels = "cg-0123456789ab"', fields: ["status"], properties: ["contextguard"], maxResults: 2 },
    },
  ]);
});

// Two creates of the same content give two issues with the same label and
// the same property, and the search gives both.
test("findIssuesByLabel gives both issues when two carry the label and the property", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, BINDING), found("10000", "MHI-1", { status: IN_PROGRESS }, BINDING)));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([
    { id: "10001", key: "MHI-2" },
    { id: "10000", key: "MHI-1" },
  ]);
});

// A label can be put on any issue in the Jira UI, so a candidate counts only when all three
// values of its property are the ones that were asked for.
test.each<{ name: string; contextguard: unknown }>([
  { name: "no contextguard property", contextguard: undefined },
  { name: "another finding", contextguard: { ...BINDING, findingId: `f_${"2".repeat(32)}` } },
  { name: "another correlation key", contextguard: { ...BINDING, correlationKey: "ba9876543210" } },
  { name: "another artifact revision", contextguard: { ...BINDING, artifactHash: "b".repeat(64) } },
  { name: "a property without the artifact revision", contextguard: { findingId: BINDING.findingId, correlationKey: BINDING.correlationKey } },
  { name: "a property with a value more", contextguard: { ...BINDING, trusted: true } },
  { name: "a property that is a text", contextguard: "0123456789ab" },
  { name: "a property in the wrapper of key and value", contextguard: { key: "contextguard", value: BINDING } },
])("findIssuesByLabel leaves out an issue that has the label and $name", async ({ contextguard }) => {
  const jira = jiraAnswering(searchAnswer(found("10003", "MHI-4", { status: TO_DO }, contextguard), found("10001", "MHI-2", { status: TO_DO }, BINDING)));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10001", key: "MHI-2" }]);
});

// The label goes into the JQL text, so anything but cg- and twelve hex digits is refused before a
// request is made.
test.each(["cg-0123456789AB", "cg-0123456789a", "cg-0123456789abc", "contextguard", 'cg-0123456789ab" OR labels = "contextguard', " cg-0123456789ab", ""])(
  "findIssuesByLabel refuses the label %j without a request",
  async (label) => {
    const jira = jiraAnswering();
    await expect(createJiraClient(jira.request).findIssuesByLabel("10000", label, BINDING)).rejects.toBeInstanceOf(JiraPathError);
    expect(jira.calls).toEqual([]);
  },
);

test.each([
  { name: "status 400", answer: { status: 400, body: { errorMessages: ["Synthetic failure"] } } },
  { name: "status 500", answer: { status: 500, body: {} } },
  { name: "an answer without issues", answer: { status: 200, body: { isLast: true } } },
  { name: "an issue without an id", answer: searchAnswer({ key: "MHI-2", properties: { contextguard: BINDING }, fields: { status: TO_DO } }) },
])("findIssuesByLabel and listRemediationIssues are a JiraError with the status of the answer for $name", async ({ answer }) => {
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).findIssuesByLabel("10000", LABEL, BINDING), answer.status);
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).listRemediationIssues("10000"), answer.status);
});

// getIssueStatus. The name is fields.status.name and the category
// fields.status.statusCategory.key.
test.each([
  { status: TO_DO, expected: { statusName: "To Do", category: "new" } },
  { status: IN_PROGRESS, expected: { statusName: "In Progress", category: "indeterminate" } },
  { status: DONE, expected: { statusName: "Done", category: "done" } },
])("getIssueStatus gives the name and the category of the status $status.name", async ({ status, expected }) => {
  const jira = jiraAnswering({ status: 200, body: { expand: "", id: "10001", key: "MHI-2", fields: { status } } });

  expect(await createJiraClient(jira.request).getIssueStatus("10001")).toEqual(expected);
  expect(jira.calls).toEqual([{ path: "/rest/api/3/issue/10001?fields=status", method: undefined, body: undefined }]);
});

// asUser: an issue that the caller may not see, or that is gone, has no status to show.
test.each([403, 404])("getIssueStatus is UNAVAILABLE when Jira answers with %i", async (status) => {
  const jira = jiraAnswering({ status, body: { errorMessages: ["Synthetic failure"] } });
  expect(await createJiraClient(jira.request).getIssueStatus("10001")).toBe("UNAVAILABLE");
});

test.each([
  { name: "status 400", answer: { status: 400, body: {} } },
  { name: "status 401", answer: { status: 401, body: {} } },
  { name: "status 500", answer: { status: 500, body: {} } },
  { name: "an issue without a status", answer: { status: 200, body: { id: "10001", key: "MHI-2", fields: {} } } },
  {
    name: "a status category that is none of the three",
    answer: { status: 200, body: { id: "10001", key: "MHI-2", fields: { status: { name: "Odd", statusCategory: { key: "undefined" } } } } },
  },
])("getIssueStatus is a JiraError with the status of the answer for $name", async ({ answer }) => {
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).getIssueStatus("10001"), answer.status);
});

test.each(["MHI-2", "10001/../10002", "10001?fields=description", "", "1e3"])("getIssueStatus refuses the issue id %j without a request", async (issueId) => {
  const jira = jiraAnswering();
  await expect(createJiraClient(jira.request).getIssueStatus(issueId)).rejects.toBeInstanceOf(JiraPathError);
  expect(jira.calls).toEqual([]);
});

// listRemediationIssues: the issues of a label are a list, so that two
// issues with one label do not hide each other, and each one comes with what its property says.
test("listRemediationIssues gives the issues with the label contextguard by their cg label, with status and binding", async () => {
  const otherBinding: IssueBinding = { findingId: `f_${"3".repeat(32)}`, correlationKey: "ffffffffffff", artifactHash: "c".repeat(64) };
  const jira = jiraAnswering(
    searchAnswer(
      found("10001", "MHI-2", { labels: ["contextguard", LABEL], status: TO_DO }, BINDING),
      found("10000", "MHI-1", { labels: [LABEL, "contextguard"], status: IN_PROGRESS }, BINDING),
      found("10004", "MHI-5", { labels: ["contextguard", "cg-ffffffffffff"], status: DONE }, otherBinding),
    ),
  );

  const issues = await createJiraClient(jira.request).listRemediationIssues("10000");

  expect([...issues]).toEqual([
    [
      LABEL,
      [
        { id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: BINDING },
        { id: "10000", key: "MHI-1", status: { statusName: "In Progress", category: "indeterminate" }, binding: BINDING },
      ],
    ],
    ["cg-ffffffffffff", [{ id: "10004", key: "MHI-5", status: { statusName: "Done", category: "done" }, binding: otherBinding }]],
  ]);
  expect(jira.calls).toEqual([
    {
      path: "/rest/api/3/search/jql",
      method: "POST",
      body: { jql: 'project = 10000 AND labels = "contextguard"', fields: ["labels", "status"], properties: ["contextguard"], maxResults: 100 },
    },
  ]);
});

test("listRemediationIssues ignores every label that is not cg- and twelve hex digits, and an issue with none of them", async () => {
  const jira = jiraAnswering(
    searchAnswer(
      found("10001", "MHI-2", { labels: ["contextguard", "cg-0123456789AB", "cg-123", "cg-0123456789abc", "urgent", LABEL], status: TO_DO }, BINDING),
      found("10005", "MHI-6", { labels: ["contextguard", "cg-not-a-key"], status: TO_DO }),
      found("10006", "MHI-7", { labels: ["contextguard"], status: TO_DO }, BINDING),
    ),
  );

  expect([...(await createJiraClient(jira.request).listRemediationIssues("10000"))]).toEqual([
    [LABEL, [{ id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: BINDING }]],
  ]);
});

// A property that is missing, or that is not what createIssue writes, binds the issue to
// nothing. The issue is still listed: whoever reads the list sees that the label is taken.
test.each<{ name: string; contextguard: unknown }>([
  { name: "no contextguard property", contextguard: undefined },
  { name: "a property with a value more", contextguard: { ...BINDING, trusted: true } },
  { name: "a property that is a text", contextguard: LABEL },
])("listRemediationIssues lists an issue with $name without a binding", async ({ contextguard }) => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { labels: ["contextguard", LABEL], status: TO_DO }, contextguard)));
  expect([...(await createJiraClient(jira.request).listRemediationIssues("10000"))]).toEqual([
    [LABEL, [{ id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: undefined }]],
  ]);
});

// getProjectIdByKey.
test("getProjectIdByKey asks for the project of the key, and gives its id", async () => {
  const jira = jiraAnswering({ status: 200, body: { id: "10000", key: "MHI", name: "Synthetic space" } });

  expect(await createJiraClient(jira.request).getProjectIdByKey("MHI")).toBe("10000");
  expect(jira.calls).toEqual([{ path: "/rest/api/3/project/MHI", method: undefined, body: undefined }]);
});

test("getProjectIdByKey gives nothing when Jira answers with 404", async () => {
  const jira = jiraAnswering({ status: 404, body: { errorMessages: ["Synthetic failure"] } });
  expect(await createJiraClient(jira.request).getProjectIdByKey("MHI")).toBeUndefined();
});

// The key goes into the path, so a text that is no project key is answered without a request.
test.each(["mhi", "M", "MHI/../X", "ABCDEFGHIJK", "1MHI", "MHI?expand=lead", "MH-I", ""])("getProjectIdByKey gives nothing for the key %j, without a request", async (key) => {
  const jira = jiraAnswering();
  expect(await createJiraClient(jira.request).getProjectIdByKey(key)).toBeUndefined();
  expect(jira.calls).toEqual([]);
});

test.each(["AB", "A1", "A_B", "ABCDEFGHIJ"])("getProjectIdByKey takes the key %j", async (key) => {
  const jira = jiraAnswering({ status: 200, body: { id: "10001", key } });
  expect(await createJiraClient(jira.request).getProjectIdByKey(key)).toBe("10001");
  expect(jira.calls.map((call) => call.path)).toEqual([`/rest/api/3/project/${key}`]);
});

test.each([
  { name: "status 400", answer: { status: 400, body: {} } },
  { name: "status 403", answer: { status: 403, body: {} } },
  { name: "status 500", answer: { status: 500, body: {} } },
  { name: "a project without an id", answer: { status: 200, body: { key: "MHI" } } },
  { name: "an id that is no number", answer: { status: 200, body: { id: "10000 OR 1", key: "MHI" } } },
])("getProjectIdByKey is a JiraError with the status of the answer for $name", async ({ answer }) => {
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).getProjectIdByKey("MHI"), answer.status);
});
