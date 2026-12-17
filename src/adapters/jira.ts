import { z } from "zod";

export type Permission = "BROWSE_PROJECTS" | "ADMINISTER_PROJECTS" | "CREATE_ISSUES";

const PERMISSIONS: readonly Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];

export type RequestJira = (path: string, init?: { method?: "GET" | "POST"; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

// The message is for the log. It has the status and nothing of what Jira answered, which can
// hold text of the site.
export class JiraError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "JiraError";
    this.status = status;
  }
}

// What asUser().requestJira rejects with when the user has not allowed the app access.
// Forge asks for that access when the error leaves the resolver, so it is never made into
// another error or into a Result. It is known by its name, as isForgePlatformError of @forge/api
// 8.6.0 knows it (out/api/errors.js).
export function isNeedsAuthenticationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "NEEDS_AUTHENTICATION_ERR";
}

// The route is built from text without validation (tenant test, assumeTrustedRoute), so a
// value goes into a path only after it passed its pattern.
export class JiraPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraPathError";
  }
}

export type IssueRef = { id: string; key: string };
export type IssueStatus = { statusName: string; category: "new" | "indeterminate" | "done" };

export type AdfDoc = { type: "doc"; version: 1; content: unknown[] };

// A label can be put on any issue in the Jira UI, so an issue is bound to its finding by the
// issue property "contextguard", which holds these three values.
export type IssueBinding = { findingId: string; correlationKey: string; artifactHash: string };

// binding is undefined for an issue that has the label and no property that createIssue writes.
export type RemediationIssue = IssueRef & { status: IssueStatus; binding: IssueBinding | undefined };

// Tenant test: the creates that Jira refused were all answered with 400. No
// other status was seen for a refusal, so after any other one an issue may exist.
export const DEFINITE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400]);

export interface JiraClient {
  myPermissions(projectId: string): Promise<Set<Permission>>;
  pickIssueTypeId(projectId: string): Promise<string>;
  createIssue(input: { projectId: string; issueTypeId: string; summary: string; description: AdfDoc; labels: string[]; binding: IssueBinding }): Promise<IssueRef>;
  // Every issue that has the label and whose property holds this binding.
  // When Jira has more pages than are read, the call fails and gives none.
  findIssuesByLabel(projectId: string, label: string, binding: IssueBinding): Promise<IssueRef[]>;
  getIssueStatus(issueId: string): Promise<IssueStatus | "UNAVAILABLE">;
  // By label cg-<key>, and a list for each label, so that two issues with one label are
  // both there. One page of a hundred issues, for the page of an assessment.
  listRemediationIssues(projectId: string): Promise<Map<string, RemediationIssue[]>>;
  getProjectIdByKey(projectKey: string): Promise<string | undefined>;
}

const PROJECT_ID = /^\d+$/;
// An id and the number of a key have 19 digits at most, which is as long as a
// 64-bit number gets. With a longest form, a create can ask whether the finding has room for the
// issue before Jira is asked to make one.
const ISSUE_ID = /^\d{1,19}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
// The key of an issue is the key of its project, a hyphen and the number of the issue.
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,18}$/;
// The longest id and the longest key that pass the two patterns above.
export const LONGEST_ISSUE_REF: IssueRef = { id: "9".repeat(19), key: `${"Z".repeat(10)}-${"9".repeat(19)}` };
const REMEDIATION_LABEL = /^cg-[0-9a-f]{12}$/;

// A search for a label and a list of issue types are followed for this many pages.
const MAX_PAGES = 5;
const FOUND_ISSUES_PER_PAGE = 50;

// None of these schemas is strict, because Jira answers with more fields than the
// app reads and may add one. A field that the app reads is held to its form.
const MyPermissionsSchema = z.object({ permissions: z.record(z.string(), z.object({ havePermission: z.boolean() })) });

// Tenant test: the array of createmeta is named issueTypes, and total is beside it. REST API
// v3: total counts the issue types of all pages.
const IssueTypesSchema = z.object({
  total: z.int().nonnegative(),
  issueTypes: z.array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean() })),
});

// The id goes into a path later (getIssueStatus), so
// an issue that is not named as Jira names issues is refused where it arrives.
const IssueRefShape = { id: z.string().regex(ISSUE_ID), key: z.string().regex(ISSUE_KEY) };
const CreatedIssueSchema = z.object(IssueRefShape);

// Tenant test: fields.status.name and fields.status.statusCategory.key, in an issue and in an
// issue of a search alike.
const StatusSchema = z.object({ name: z.string(), statusCategory: z.object({ key: z.enum(["new", "indeterminate", "done"]) }) });
const IssueSchema = z.object({ fields: z.object({ status: StatusSchema }) });

// Tenant test: an issue of a search has the value of the property at properties.contextguard,
// with no wrapper of key and value.
const PropertiesSchema = z.object({ contextguard: z.unknown().optional() }).optional();

// The search for a label reads no field of an issue: its status is asked for and
// is not held to a form. REST API v3, search/jql: nextPageToken names the next page and is null
// or missing on the last one. A page that is not the last and names no next one cannot be
// followed, so it is no answer that the search can rest on.
const FoundIssuesSchema = z
  .object({
    issues: z.array(z.object({ ...IssueRefShape, properties: PropertiesSchema })),
    nextPageToken: z.string().min(1).nullish(),
    isLast: z.boolean().optional(),
  })
  .refine((page) => typeof page.nextPageToken === "string" || page.isLast !== false);

const ListedIssuesSchema = z.object({
  issues: z.array(z.object({ ...IssueRefShape, properties: PropertiesSchema, fields: z.object({ status: StatusSchema, labels: z.array(z.string()) }) })),
});

// The three values decide, and whatever else
// the property holds is left out. Anyone who may edit the issue can write the property over REST,
// so a property without the three values binds the issue to nothing.
const BindingSchema = z.object({ findingId: z.string(), correlationKey: z.string(), artifactHash: z.string() });

const ProjectSchema = z.object({ id: z.string().regex(PROJECT_ID) });

function assertProjectId(projectId: string): void {
  if (!PROJECT_ID.test(projectId)) {
    throw new JiraPathError("A project id is made of digits.");
  }
}

type JiraResponse = Awaited<ReturnType<RequestJira>>;

function refusal(response: JiraResponse): JiraError {
  return new JiraError(response.status, `Jira answered with status ${String(response.status)}.`);
}

// whatItIs is a fixed text of this module: the message of a JiraError holds nothing of the answer.
function morePagesThanRead(response: JiraResponse, whatItIs: string): JiraError {
  return new JiraError(response.status, `Jira has more pages of ${whatItIs} than are read.`);
}

// Jira did answer, so its status is kept when the
// body cannot be read; after a 201 that status says that an issue exists. What json() threw is
// not kept as a cause, because its message can quote the body.
async function bodyOf(response: JiraResponse): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new JiraError(response.status, "Jira answered with a body that could not be read.");
  }
}

async function readAs<T>(response: JiraResponse, schema: z.ZodType<T>, whatItIs: string): Promise<T> {
  const answer = schema.safeParse(await bodyOf(response));
  if (!answer.success) {
    throw new JiraError(response.status, `Jira answered with ${whatItIs} in a form that is not known.`);
  }
  return answer.data;
}

// A read was done when Jira answers with 200, and
// with no other status.
async function readWhenOk<T>(response: JiraResponse, schema: z.ZodType<T>, whatItIs: string): Promise<T> {
  if (response.status !== 200) {
    throw refusal(response);
  }
  return readAs(response, schema, whatItIs);
}

function statusOf(status: z.infer<typeof StatusSchema>): IssueStatus {
  return { statusName: status.name, category: status.statusCategory.key };
}

function bindingOf(properties: z.infer<typeof PropertiesSchema>): IssueBinding | undefined {
  const binding = BindingSchema.safeParse(properties?.contextguard);
  return binding.success ? binding.data : undefined;
}

function isSameBinding(left: IssueBinding | undefined, right: IssueBinding): boolean {
  return left?.findingId === right.findingId && left.correlationKey === right.correlationKey && left.artifactHash === right.artifactHash;
}

export function createJiraClient(requestJira: RequestJira): JiraClient {
  // A request whose promise is rejected was not
  // answered, so it has no status, and gets 0, which no answer has. What the transport threw is
  // not kept as a cause: its message can name the path, and with it the id of an issue.
  // The one rejection that is passed on as it is asks the user to allow access.
  const request: RequestJira = async (path, init) => {
    try {
      return await requestJira(path, init);
    } catch (error: unknown) {
      if (isNeedsAuthenticationError(error)) {
        throw error;
      }
      throw new JiraError(0, "Jira did not answer the request.");
    }
  };

  return {
    async myPermissions(projectId) {
      assertProjectId(projectId);
      const response = await request(`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${PERMISSIONS.join(",")}`);
      const answered = new Map(Object.entries((await readWhenOk(response, MyPermissionsSchema, "permissions")).permissions));
      return new Set(PERMISSIONS.filter((permission) => answered.get(permission)?.havePermission === true));
    },

    // The type
    // named Task that is no subtask is given where it is found. The first type that is no subtask
    // is taken only after every page was read and none named a Task. createmeta gives a page of
    // issue types (REST API v3: fifty unless asked otherwise, from startAt), and the first
    // request is the plan's, with no query.
    async pickIssueTypeId(projectId) {
      assertProjectId(projectId);
      const path = `/rest/api/3/issue/createmeta/${projectId}/issuetypes`;
      let received = 0;
      let firstOfWorkItems: string | undefined;
      for (let pageNumber = 1; ; pageNumber += 1) {
        const response = await request(pageNumber === 1 ? path : `${path}?startAt=${String(received)}`);
        const page = await readWhenOk(response, IssueTypesSchema, "issue types");
        const ofWorkItems = page.issueTypes.filter((issueType) => !issueType.subtask);
        const task = ofWorkItems.find((issueType) => issueType.name === "Task");
        if (task !== undefined) {
          return task.id;
        }
        firstOfWorkItems ??= ofWorkItems.at(0)?.id;
        received += page.issueTypes.length;
        if (received >= page.total) {
          if (firstOfWorkItems === undefined) {
            throw new JiraError(response.status, "Jira named no issue type that is not a subtask.");
          }
          return firstOfWorkItems;
        }
        if (pageNumber === MAX_PAGES) {
          throw morePagesThanRead(response, "issue types");
        }
      }
    },

    // The property is set in the body of the create (accepted in the tenant test).
    async createIssue({ projectId, issueTypeId, summary, description, labels, binding }) {
      const response = await request("/rest/api/3/issue", {
        method: "POST",
        body: JSON.stringify({
          fields: { project: { id: projectId }, issuetype: { id: issueTypeId }, summary, description, labels },
          properties: [{ key: "contextguard", value: binding }],
        }),
      });
      if (response.status !== 201) {
        throw refusal(response);
      }
      const { id, key } = await readAs(response, CreatedIssueSchema, "a created issue");
      return { id, key };
    },

    // One page can show a single issue with the
    // binding while a later page holds another, so every page is read before an issue is given.
    // When Jira names a page after the last one that is read, nothing is given:
    // the caller would link an issue as the only one, or create one beside it.
    async findIssuesByLabel(projectId, label, binding) {
      assertProjectId(projectId);
      if (!REMEDIATION_LABEL.test(label)) {
        throw new JiraPathError("A work item label is cg- and twelve hexadecimal digits.");
      }
      const search = { jql: `project = ${projectId} AND labels = "${label}"`, fields: ["status"], properties: ["contextguard"], maxResults: FOUND_ISSUES_PER_PAGE };
      const bound: IssueRef[] = [];
      let nextPageToken: string | undefined;
      for (let pageNumber = 1; ; pageNumber += 1) {
        const response = await request("/rest/api/3/search/jql", { method: "POST", body: JSON.stringify(nextPageToken === undefined ? search : { ...search, nextPageToken }) });
        const page = await readWhenOk(response, FoundIssuesSchema, "issues");
        bound.push(...page.issues.filter((issue) => isSameBinding(bindingOf(issue.properties), binding)).map(({ id, key }) => ({ id, key })));
        nextPageToken = page.nextPageToken ?? undefined;
        if (nextPageToken === undefined) {
          return bound;
        }
        if (pageNumber === MAX_PAGES) {
          throw morePagesThanRead(response, "issues");
        }
      }
    },

    // asUser: an issue that the caller may not see, or that is gone, is answered with 403 or 404.
    async getIssueStatus(issueId) {
      if (!ISSUE_ID.test(issueId)) {
        throw new JiraPathError("An issue id is made of digits.");
      }
      const response = await request(`/rest/api/3/issue/${issueId}?fields=status`);
      if (response.status === 403 || response.status === 404) {
        return "UNAVAILABLE";
      }
      return statusOf((await readWhenOk(response, IssueSchema, "an issue")).fields.status);
    },

    // One page of 100 issues, which the README names as a limit.
    // A next page is not followed: the list is for the page of an assessment, and what guards
    // against a second work item is findIssuesByLabel.
    async listRemediationIssues(projectId) {
      assertProjectId(projectId);
      const search = { jql: `project = ${projectId} AND labels = "contextguard"`, fields: ["labels", "status"], properties: ["contextguard"], maxResults: 100 };
      const response = await request("/rest/api/3/search/jql", { method: "POST", body: JSON.stringify(search) });
      const { issues } = await readWhenOk(response, ListedIssuesSchema, "issues");
      const byLabel = new Map<string, RemediationIssue[]>();
      for (const issue of issues) {
        const listed = { id: issue.id, key: issue.key, status: statusOf(issue.fields.status), binding: bindingOf(issue.properties) };
        for (const label of issue.fields.labels.filter((candidate) => REMEDIATION_LABEL.test(candidate))) {
          byLabel.set(label, [...(byLabel.get(label) ?? []), listed]);
        }
      }
      return byLabel;
    },

    async getProjectIdByKey(projectKey) {
      if (!PROJECT_KEY.test(projectKey)) {
        return undefined;
      }
      const response = await request(`/rest/api/3/project/${projectKey}`);
      if (response.status === 404) {
        return undefined;
      }
      return (await readWhenOk(response, ProjectSchema, "a project")).id;
    },
  };
}
