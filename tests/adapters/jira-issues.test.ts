import { NeedsAuthenticationError } from "@forge/api";
import { expect, test } from "vitest";

import {
  DEFINITE_REJECTION_STATUSES,
  JiraError,
  JiraPathError,
  LONGEST_ISSUE_REF,
  createJiraClient,
  type AdfDoc,
  type IssueBinding,
  type JiraClient,
  type RequestJira,
} from "../../src/adapters/jira";

type Call = { path: string; method: string | undefined; body: unknown };
type Answer = { status: number; body: unknown };

function valueOf(json: string): unknown {
  const value: unknown = JSON.parse(json);
  return value;
}

// A RequestJira that notes (path, init) and gives the answers that the test prepared, one for each
// request. The body of a request is noted as the value that its JSON holds.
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

async function expectJiraError(attempt: Promise<unknown>, status: number, message?: string): Promise<void> {
  const rejection = await rejectionOf(attempt);
  expect(rejection).toBeInstanceOf(JiraError);
  expect(rejection).toHaveProperty("status", status);
  if (message !== undefined) {
    expect(rejection).toHaveProperty("message", message);
  }
}

// The texts of a JiraError are fixed, and hold nothing of what Jira answered.
const MORE_PAGES_OF_ISSUES = "Jira has more pages of issues than are read.";
const MORE_PAGES_OF_ISSUE_TYPES = "Jira has more pages of issue types than are read.";
const BODY_NOT_READ = "Jira answered with a body that could not be read.";

// A body that is cut off, in a Response as the runtime gives it.
function jiraAnsweringWithCutOffBody(status: number): RequestJira {
  return () => Promise.resolve(new Response("{", { status }));
}

const BINDING: IssueBinding = { findingId: `f_${"1".repeat(32)}`, correlationKey: "0123456789ab", artifactHash: "a".repeat(64) };
const LABEL = "cg-0123456789ab";

// The statuses as a test on a tenant saw them (statusCategory.key).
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

// A page that is not the last: Jira names the next one by a token (REST API v3, search/jql).
function searchPage(nextPageToken: string, issues: unknown[]): Answer {
  return { status: 200, body: { issues, nextPageToken, isLast: false } };
}

// The issue of this number with the label of the search: MHI-1 has the id 10001.
function labelled(number: number, contextguard?: unknown): unknown {
  return found(String(10_000 + number), `MHI-${String(number)}`, { status: TO_DO }, contextguard);
}

const UNSAFE_PROJECT_IDS = ["10 OR 1", "", "10000/../1", "MHI", '10000 OR labels = "x"'];

type IssueType = { id: string; name: string; subtask: boolean };

// The spike ("Hasil spike"): the array of createmeta is issueTypes, beside startAt, maxResults and
// total.
function issueTypesPage(startAt: number, total: number, issueTypes: IssueType[]): Answer {
  return {
    status: 200,
    body: {
      startAt,
      maxResults: 50,
      total,
      issueTypes: issueTypes.map((issueType) => ({ ...issueType, description: "", untranslatedName: issueType.name, hierarchyLevel: issueType.subtask ? -1 : 0 })),
    },
  };
}

// The spike ("Hasil spike"): the subtask comes first, and "Task" in the space of the spike has the
// id 10005.
function issueTypesAnswer(...issueTypes: IssueType[]): Answer {
  return issueTypesPage(0, issueTypes.length, issueTypes);
}

// A full page of issue types that are no subtasks and are not named Task.
function fiftyIssueTypes(firstId: number): IssueType[] {
  return Array.from({ length: 50 }, (_, index) => ({ id: String(firstId + index), name: `Type ${String(firstId + index)}`, subtask: false }));
}

const ISSUE_TYPES_PATH = "/rest/api/3/issue/createmeta/10000/issuetypes";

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

// The createmeta endpoint gives fifty issue types to a page, so a Task on the second page is found
// before another type of the first page is taken.
test("pickIssueTypeId reads the second page of issue types, and picks the Task that is on it", async () => {
  const jira = jiraAnswering(issueTypesPage(0, 51, fiftyIssueTypes(101)), issueTypesPage(50, 51, [{ id: "999", name: "Task", subtask: false }]));

  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("999");
  expect(jira.calls).toEqual([
    { path: ISSUE_TYPES_PATH, method: undefined, body: undefined },
    { path: `${ISSUE_TYPES_PATH}?startAt=50`, method: undefined, body: undefined },
  ]);
});

test("pickIssueTypeId picks the first issue type that is no subtask only after no page named a Task", async () => {
  const jira = jiraAnswering(issueTypesPage(0, 51, fiftyIssueTypes(101)), issueTypesPage(50, 51, [{ id: "999", name: "Story", subtask: false }]));

  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("101");
  expect(jira.calls.map((call) => call.path)).toEqual([ISSUE_TYPES_PATH, `${ISSUE_TYPES_PATH}?startAt=50`]);
});

test("pickIssueTypeId reads five pages of issue types", async () => {
  const lastPage = [...fiftyIssueTypes(1200).slice(0, 49), { id: "999", name: "Task", subtask: false }];
  const jira = jiraAnswering(...[0, 1, 2, 3].map((page) => issueTypesPage(page * 50, 250, fiftyIssueTypes(1000 + page * 50))), issueTypesPage(200, 250, lastPage));

  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("999");
  expect(jira.calls.map((call) => call.path)).toEqual([
    ISSUE_TYPES_PATH,
    `${ISSUE_TYPES_PATH}?startAt=50`,
    `${ISSUE_TYPES_PATH}?startAt=100`,
    `${ISSUE_TYPES_PATH}?startAt=150`,
    `${ISSUE_TYPES_PATH}?startAt=200`,
  ]);
});

// Task is given where it is found. "After every page" holds for the type that is taken when no Task
// exists, so pages that were not read cannot fail a call that found its Task.
test("pickIssueTypeId gives the Task of the first page without reading on, also when types are left after five pages", async () => {
  const firstPage = [...fiftyIssueTypes(1000).slice(0, 49), { id: "10005", name: "Task", subtask: false }];
  const jira = jiraAnswering(issueTypesPage(0, 251, firstPage), ...[1, 2, 3, 4].map((page) => issueTypesPage(page * 50, 251, fiftyIssueTypes(1000 + page * 50))));

  expect(await createJiraClient(jira.request).pickIssueTypeId("10000")).toBe("10005");
  expect(jira.calls).toHaveLength(1);
});

test("pickIssueTypeId is a JiraError when issue types are left after five pages", async () => {
  const jira = jiraAnswering(...[0, 1, 2, 3, 4].map((page) => issueTypesPage(page * 50, 251, fiftyIssueTypes(1000 + page * 50))));

  await expectJiraError(createJiraClient(jira.request).pickIssueTypeId("10000"), 200, MORE_PAGES_OF_ISSUE_TYPES);
  expect(jira.calls).toHaveLength(5);
});

test.each([
  { name: "subtasks only", answer: issueTypesAnswer({ id: "10007", name: "Task", subtask: true }) },
  { name: "no issue type", answer: issueTypesAnswer() },
  { name: "an array under another name", answer: { status: 200, body: { startAt: 0, maxResults: 50, total: 1, values: [{ id: "10005", name: "Task", subtask: false }] } } },
  { name: "no total", answer: { status: 200, body: { startAt: 0, maxResults: 50, issueTypes: [{ id: "10005", name: "Task", subtask: false }] } } },
  { name: "status 202", answer: { ...issueTypesAnswer({ id: "10005", name: "Task", subtask: false }), status: 202 } },
  { name: "status 302", answer: { ...issueTypesAnswer({ id: "10005", name: "Task", subtask: false }), status: 302 } },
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

// The property that binds the issue to its finding is in the same body (the spike: accepted at
// create).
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

// Anything but 201 is a JiraError with the status of the answer.
test.each([200, 400, 401, 403, 404, 409, 500, 504])("createIssue is a JiraError with status %i when Jira answers with it", async (status) => {
  const jira = jiraAnswering({ status, body: { id: "10001", key: "MHI-2" } });
  await expectJiraError(createJiraClient(jira.request).createIssue(NEW_ISSUE), status);
});

// The id of the answer goes into a path later, so an answer that does not name an issue as Jira
// names one is refused where it arrives.
test.each([
  { name: "no id", body: { key: "MHI-2" } },
  { name: "an id that is not made of digits", body: { id: "invalid", key: "MHI-1" } },
  { name: "no key", body: { id: "10001" } },
  { name: "a key in small letters", body: { id: "10001", key: "mhi-2" } },
  { name: "a key without a number", body: { id: "10001", key: "MHI-" } },
  // An id and the number of a key have 19 digits at most.
  { name: "an id of 20 digits", body: { id: "1".repeat(20), key: "MHI-2" } },
  { name: "a key whose number has 20 digits", body: { id: "10001", key: `MHI-${"1".repeat(20)}` } },
])("createIssue is a JiraError with status 201 when the answer has $name", async ({ body }) => {
  const jira = jiraAnswering({ status: 201, body });
  await expectJiraError(createJiraClient(jira.request).createIssue(NEW_ISSUE), 201, "Jira answered with a created issue in a form that is not known.");
});

// A create asks, before its first write, whether the finding can hold the issue that Jira will
// name. So the names of an issue have a longest form: an id of 19 digits, which is as long as a
// 64-bit number gets, and a key of a project key of 10 characters (as getProjectIdByKey takes it)
// and a number of 19 digits.
test("the longest issue that the client takes has an id of 19 digits and a key of 10 characters, a hyphen and 19 digits", async () => {
  expect(LONGEST_ISSUE_REF).toEqual({ id: "9".repeat(19), key: `${"Z".repeat(10)}-${"9".repeat(19)}` });

  const jira = jiraAnswering({ status: 201, body: LONGEST_ISSUE_REF });
  expect(await createJiraClient(jira.request).createIssue(NEW_ISSUE)).toEqual(LONGEST_ISSUE_REF);
});

// The status stays known, because after 201 an issue exists.
test("createIssue is a JiraError with status 201 when the body of the answer is cut off", async () => {
  await expectJiraError(createJiraClient(jiraAnsweringWithCutOffBody(201)).createIssue(NEW_ISSUE), 201, BODY_NOT_READ);
});

// The spike ("Hasil spike"): the three creates that Jira refused were all answered with 400, and no
// other status was seen for a refusal.
test("the only status of a definite rejection is 400", () => {
  expect([...DEFINITE_REJECTION_STATUSES]).toEqual([400]);
});

// The tests of findIssuesByLabel. The search asks for the property too, and for fifty issues to a
// page.
const FIND_BODY = { jql: 'project = 10000 AND labels = "cg-0123456789ab"', fields: ["status"], properties: ["contextguard"], maxResults: 50 };

test("findIssuesByLabel searches the project for the label, fifty issues to a page, with the status and the contextguard property", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, BINDING)));

  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10001", key: "MHI-2" }]);
  expect(jira.calls).toEqual([{ path: "/rest/api/3/search/jql", method: "POST", body: FIND_BODY }]);
});

// Of 51 issues with the label, the first and the 51st carry the binding. One page would show a
// single issue, and the create of a work item would link it as the only one.
test("findIssuesByLabel reads the next page, and gives the issues of both pages that carry the binding", async () => {
  const firstPage = [labelled(1, BINDING), ...Array.from({ length: 49 }, (_, index) => labelled(index + 2))];
  const jira = jiraAnswering(searchPage("synthetic-token-2", firstPage), { status: 200, body: { issues: [labelled(51, BINDING)], nextPageToken: null, isLast: true } });

  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([
    { id: "10001", key: "MHI-1" },
    { id: "10051", key: "MHI-51" },
  ]);
  expect(jira.calls).toEqual([
    { path: "/rest/api/3/search/jql", method: "POST", body: FIND_BODY },
    { path: "/rest/api/3/search/jql", method: "POST", body: { ...FIND_BODY, nextPageToken: "synthetic-token-2" } },
  ]);
});

test("findIssuesByLabel reads five pages", async () => {
  const jira = jiraAnswering(...[1, 2, 3, 4].map((page) => searchPage(`synthetic-token-${String(page + 1)}`, [labelled(page)])), searchAnswer(labelled(5, BINDING)));

  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10005", key: "MHI-5" }]);
  expect(jira.calls.map((call) => call.body)).toEqual([FIND_BODY, ...[2, 3, 4, 5].map((page) => ({ ...FIND_BODY, nextPageToken: `synthetic-token-${String(page)}` }))]);
});

// The pages that were read hold the binding, and still nothing is given: whether one issue carries
// it or more is not known, so the create of a work item links none and creates none.
test("findIssuesByLabel is a JiraError when Jira names a page after the fifth", async () => {
  const jira = jiraAnswering(...[1, 2, 3, 4, 5].map((page) => searchPage(`synthetic-token-${String(page + 1)}`, [labelled(page, BINDING)])));

  await expectJiraError(createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING), 200, MORE_PAGES_OF_ISSUES);
  expect(jira.calls).toHaveLength(5);
});

// An answer that is not the last page and names no next page cannot be followed, so the search is
// not known to be complete.
test("findIssuesByLabel is a JiraError when the answer is not the last page and names no next one", async () => {
  const jira = jiraAnswering({ status: 200, body: { issues: [labelled(1, BINDING)], isLast: false } });
  await expectJiraError(createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING), 200, "Jira answered with issues in a form that is not known.");
});

// The three values of the binding decide. A property that holds them and a value more is the
// binding still; an empty result here would open "Create anyway" for an issue that exists.
test("findIssuesByLabel takes an issue whose property holds the three values and a value more", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, { ...BINDING, version: 1 })));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10001", key: "MHI-2" }]);
});

// The search for a label reads the id, the key and the property of an issue. Its status is asked
// for and not read, so a status that the app does not know does not fail the search.
test("findIssuesByLabel takes an issue whose status category the app does not know", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: { name: "Odd", statusCategory: { key: "undefined" } } }, BINDING)));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10001", key: "MHI-2" }]);
});

test.each<{ name: string; changed: Partial<IssueBinding> }>([
  { name: "another finding", changed: { findingId: `f_${"2".repeat(32)}` } },
  { name: "another correlation key", changed: { correlationKey: "ba9876543210" } },
  { name: "another artifact revision", changed: { artifactHash: "b".repeat(64) } },
])("findIssuesByLabel gives nothing for the one issue whose property has a value more and $name", async ({ changed }) => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, { ...BINDING, version: 1, ...changed })));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([]);
});

// The spike: two creates of the same content give two issues with the same label and the same
// property, and the search gives both.
test("findIssuesByLabel gives both issues when two carry the label and the property", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { status: TO_DO }, BINDING), found("10000", "MHI-1", { status: IN_PROGRESS }, BINDING)));
  expect(await createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING)).toEqual([
    { id: "10001", key: "MHI-2" },
    { id: "10000", key: "MHI-1" },
  ]);
});

// A label can be put on any issue in the Jira UI, so a candidate counts only when all three values
// of its property are the ones that were asked for.
test.each<{ name: string; contextguard: unknown }>([
  { name: "no contextguard property", contextguard: undefined },
  { name: "another finding", contextguard: { ...BINDING, findingId: `f_${"2".repeat(32)}` } },
  { name: "another correlation key", contextguard: { ...BINDING, correlationKey: "ba9876543210" } },
  { name: "another artifact revision", contextguard: { ...BINDING, artifactHash: "b".repeat(64) } },
  { name: "a property without the artifact revision", contextguard: { findingId: BINDING.findingId, correlationKey: BINDING.correlationKey } },
  { name: "a property whose artifact revision is no text", contextguard: { ...BINDING, artifactHash: 1 } },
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

// The fields of an issue that both searches read, so that each row below fails for its one reason.
const SEARCHED_FIELDS = { status: TO_DO, labels: ["contextguard", LABEL] };

// Only status 200 says that a search was done, and an issue of the answer has an id of digits and a
// key as Jira forms one.
test.each([
  { name: "status 202", answer: { ...searchAnswer(found("10001", "MHI-2", SEARCHED_FIELDS, BINDING)), status: 202 } },
  { name: "status 302", answer: { ...searchAnswer(found("10001", "MHI-2", SEARCHED_FIELDS, BINDING)), status: 302 } },
  { name: "status 400", answer: { status: 400, body: { errorMessages: ["Synthetic failure"] } } },
  { name: "status 500", answer: { status: 500, body: {} } },
  { name: "an answer without issues", answer: { status: 200, body: { isLast: true } } },
  { name: "an issue without an id", answer: searchAnswer({ key: "MHI-2", properties: { contextguard: BINDING }, fields: SEARCHED_FIELDS }) },
  { name: "an issue whose id is not made of digits", answer: searchAnswer(found("invalid", "MHI-2", SEARCHED_FIELDS, BINDING)) },
  { name: "an issue whose key is in small letters", answer: searchAnswer(found("10001", "mhi-2", SEARCHED_FIELDS, BINDING)) },
  { name: "an issue whose key has no number", answer: searchAnswer(found("10001", "MHI", SEARCHED_FIELDS, BINDING)) },
])("findIssuesByLabel and listRemediationIssues are a JiraError with the status of the answer for $name", async ({ answer }) => {
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).findIssuesByLabel("10000", LABEL, BINDING), answer.status);
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).listRemediationIssues("10000"), answer.status);
});

// The issue that a search finds is stored as the work item too.
test("findIssuesByLabel is a JiraError with status 200 when an issue has an id of 20 digits", async () => {
  const jira = jiraAnswering(searchAnswer(found("1".repeat(20), "MHI-1", { status: TO_DO }, BINDING)));
  await expectJiraError(createJiraClient(jira.request).findIssuesByLabel("10000", LABEL, BINDING), 200, "Jira answered with issues in a form that is not known.");
});

test("findIssuesByLabel and listRemediationIssues are a JiraError with status 200 when the body of the answer is cut off", async () => {
  await expectJiraError(createJiraClient(jiraAnsweringWithCutOffBody(200)).findIssuesByLabel("10000", LABEL, BINDING), 200, BODY_NOT_READ);
  await expectJiraError(createJiraClient(jiraAnsweringWithCutOffBody(200)).listRemediationIssues("10000"), 200, BODY_NOT_READ);
});

// The tests of getIssueStatus. A test on a tenant found the name in fields.status.name and the
// category in fields.status.statusCategory.key.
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

// A status is read from an answer with 200 only. The first two rows have the body that gives "To
// Do" with 200.
test.each([
  { name: "status 202", answer: { status: 202, body: { expand: "", id: "10001", key: "MHI-2", fields: { status: TO_DO } } } },
  { name: "status 302", answer: { status: 302, body: { expand: "", id: "10001", key: "MHI-2", fields: { status: TO_DO } } } },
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

test("getIssueStatus is a JiraError with status 200 when the body of the answer is cut off", async () => {
  await expectJiraError(createJiraClient(jiraAnsweringWithCutOffBody(200)).getIssueStatus("10001"), 200, BODY_NOT_READ);
});

test.each(["MHI-2", "10001/../10002", "10001?fields=description", "", "1e3", "1".repeat(20)])("getIssueStatus refuses the issue id %j without a request", async (issueId) => {
  const jira = jiraAnswering();
  await expect(createJiraClient(jira.request).getIssueStatus(issueId)).rejects.toBeInstanceOf(JiraPathError);
  expect(jira.calls).toEqual([]);
});

// The issues of a label are a list, so that two issues with one label do not hide each other, and
// each one comes with what its property says.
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

// The list is for the page of an assessment, and stays one page of a hundred. What guards against a
// second work item is findIssuesByLabel.
test("listRemediationIssues reads one page, also when Jira names a next one", async () => {
  const jira = jiraAnswering(searchPage("synthetic-token-2", [found("10001", "MHI-2", { labels: ["contextguard", LABEL], status: TO_DO }, BINDING)]));

  expect([...(await createJiraClient(jira.request).listRemediationIssues("10000"))]).toEqual([
    [LABEL, [{ id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: BINDING }]],
  ]);
  expect(jira.calls).toHaveLength(1);
});

// The binding of a listed issue is the three values of the binding, and nothing else that its
// property holds.
test("listRemediationIssues gives the three values of a property that holds a value more", async () => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { labels: ["contextguard", LABEL], status: TO_DO }, { ...BINDING, version: 1 })));
  expect([...(await createJiraClient(jira.request).listRemediationIssues("10000"))]).toEqual([
    [LABEL, [{ id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: BINDING }]],
  ]);
});

// A property that is missing, or that does not hold the three values, binds the issue to nothing.
// The issue is still listed: whoever reads the list sees that the label is taken.
test.each<{ name: string; contextguard: unknown }>([
  { name: "no contextguard property", contextguard: undefined },
  { name: "a property without the artifact revision", contextguard: { findingId: BINDING.findingId, correlationKey: BINDING.correlationKey } },
  { name: "a property that is a text", contextguard: LABEL },
])("listRemediationIssues lists an issue with $name without a binding", async ({ contextguard }) => {
  const jira = jiraAnswering(searchAnswer(found("10001", "MHI-2", { labels: ["contextguard", LABEL], status: TO_DO }, contextguard)));
  expect([...(await createJiraClient(jira.request).listRemediationIssues("10000"))]).toEqual([
    [LABEL, [{ id: "10001", key: "MHI-2", status: { statusName: "To Do", category: "new" }, binding: undefined }]],
  ]);
});

// A request whose promise is rejected was not answered, so the error has the status 0, which no
// answer has. Its text is fixed, and what the transport threw is not kept: that can name the path
// of the request, and with it an issue.
test.each<{ name: string; call: (jira: JiraClient) => Promise<unknown> }>([
  { name: "myPermissions", call: (jira) => jira.myPermissions("10000") },
  { name: "pickIssueTypeId", call: (jira) => jira.pickIssueTypeId("10000") },
  { name: "createIssue", call: (jira) => jira.createIssue(NEW_ISSUE) },
  { name: "findIssuesByLabel", call: (jira) => jira.findIssuesByLabel("10000", LABEL, BINDING) },
  { name: "getIssueStatus", call: (jira) => jira.getIssueStatus("10001") },
  { name: "listRemediationIssues", call: (jira) => jira.listRemediationIssues("10000") },
  { name: "getProjectIdByKey", call: (jira) => jira.getProjectIdByKey("MHI") },
])("$name is a JiraError with status 0 and a fixed text when the request is not answered", async ({ call }) => {
  const unanswered: RequestJira = (path) => Promise.reject(new TypeError(`fetch failed for ${path}`));

  const rejection = await rejectionOf(call(createJiraClient(unanswered)));

  expect(rejection).toBeInstanceOf(JiraError);
  expect(rejection).toMatchObject({ status: 0, message: "Jira did not answer the request." });
  expect(rejection instanceof Error ? rejection.cause : "no error").toBeUndefined();
  expect(DEFINITE_REJECTION_STATUSES.has(0)).toBe(false);
});

// The one rejection that is not wrapped. Forge asks the user to allow access when this error leaves
// the resolver, so the client passes on the error that the transport threw, itself. It is the error
// of @forge/api 8.6.0, as requestJira makes it (out/api/fetch.js).
test.each<{ name: string; call: (jira: JiraClient) => Promise<unknown> }>([
  { name: "myPermissions", call: (jira) => jira.myPermissions("10000") },
  { name: "pickIssueTypeId", call: (jira) => jira.pickIssueTypeId("10000") },
  { name: "createIssue", call: (jira) => jira.createIssue(NEW_ISSUE) },
  { name: "findIssuesByLabel", call: (jira) => jira.findIssuesByLabel("10000", LABEL, BINDING) },
  { name: "getIssueStatus", call: (jira) => jira.getIssueStatus("10001") },
  { name: "listRemediationIssues", call: (jira) => jira.listRemediationIssues("10000") },
  { name: "getProjectIdByKey", call: (jira) => jira.getProjectIdByKey("MHI") },
])("$name is rejected with the error of Forge itself when the user has not allowed access", async ({ call }) => {
  const needsAccess = new NeedsAuthenticationError("Authentication Required", "atlassian-token-service-key");

  expect(await rejectionOf(call(createJiraClient(() => Promise.reject(needsAccess))))).toBe(needsAccess);
});

// The error is known by its name, as isForgePlatformError of @forge/api knows it. Another error
// with the status 401 is a request that was not answered.
test("a rejection with the status 401 and another name is a JiraError with status 0", async () => {
  const other = Object.assign(new Error("synthetic"), { status: 401 });
  await expectJiraError(createJiraClient(() => Promise.reject(other)).getIssueStatus("10001"), 0, "Jira did not answer the request.");
});

// The tests of getProjectIdByKey.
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
  { name: "status 202", answer: { status: 202, body: { id: "10000", key: "MHI" } } },
  { name: "status 302", answer: { status: 302, body: { id: "10000", key: "MHI" } } },
  { name: "status 400", answer: { status: 400, body: {} } },
  { name: "status 403", answer: { status: 403, body: {} } },
  { name: "status 500", answer: { status: 500, body: {} } },
  { name: "a project without an id", answer: { status: 200, body: { key: "MHI" } } },
  { name: "an id that is no number", answer: { status: 200, body: { id: "10000 OR 1", key: "MHI" } } },
])("getProjectIdByKey is a JiraError with the status of the answer for $name", async ({ answer }) => {
  await expectJiraError(createJiraClient(jiraAnswering(answer).request).getProjectIdByKey("MHI"), answer.status);
});
