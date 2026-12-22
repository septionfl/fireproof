import { z } from "zod";

export type Permission = "BROWSE_PROJECTS" | "ADMINISTER_PROJECTS" | "CREATE_ISSUES";

const PERMISSIONS: readonly Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];

export type RequestJira = (path: string, init?: { method?: "GET" | "POST"; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

// The message is for the log. It holds the status and nothing from Jira's answer, which can contain
// site text.
export class JiraError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "JiraError";
    this.status = status;
  }
}

// What asUser().requestJira rejects with when the user has not allowed the app access. Forge asks
// for that access when the error leaves the resolver, so it is never turned into another error or a
// Result. It is recognised by its name, as @forge/api 8.6.0's isForgePlatformError does
// (out/api/errors.js).
export function isNeedsAuthenticationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "NEEDS_AUTHENTICATION_ERR";
}

// assumeTrustedRoute does not validate the route, so a value goes into a path only after it passed
// its pattern.
export class JiraPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraPathError";
  }
}

export type IssueRef = { id: string; key: string };
export type IssueStatus = { statusName: string; category: "new" | "indeterminate" | "done" };

export type AdfDoc = { type: "doc"; version: 1; content: unknown[] };

// A label can be added to any issue in the Jira UI. So an issue is bound to its finding by the
// issue property "contextguard", which holds these three values.
// The stored name keeps its first form, so that what is already stored stays readable.
export type IssueBinding = { findingId: string; correlationKey: string; artifactHash: string };

// binding is undefined for an issue that has the label and no property that createIssue writes.
export type RemediationIssue = IssueRef & { status: IssueStatus; binding: IssueBinding | undefined };

// In a tenant test, Jira answered every refused create with 400, and no other status was seen for a
// refusal. So after any other status an issue may exist.
export const DEFINITE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400]);

export interface JiraClient {
  myPermissions(projectId: string): Promise<Set<Permission>>;
  pickIssueTypeId(projectId: string): Promise<string>;
  createIssue(input: { projectId: string; issueTypeId: string; summary: string; description: AdfDoc; labels: string[]; binding: IssueBinding }): Promise<IssueRef>;
  // Every issue that has the label and whose property holds this binding. If Jira has more pages
  // than are read, the call fails and returns none.
  findIssuesByLabel(projectId: string, label: string, binding: IssueBinding): Promise<IssueRef[]>;
  getIssueStatus(issueId: string): Promise<IssueStatus | "UNAVAILABLE">;
  // By label cg-<key>, with a list per label, so that two issues with one label both appear. One
  // page of a hundred issues, for an assessment page.
  listRemediationIssues(projectId: string): Promise<Map<string, RemediationIssue[]>>;
  getProjectIdByKey(projectKey: string): Promise<string | undefined>;
}

const PROJECT_ID = /^\d+$/;
// An id and a key's number have at most 19 digits, the length of the largest 64-bit number. With a
// longest form, a create can check whether the finding has room for the issue before asking Jira to
// make one.
const ISSUE_ID = /^\d{1,19}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,18}$/;
// The longest id and the longest key that pass the two patterns above.
export const LONGEST_ISSUE_REF: IssueRef = { id: "9".repeat(19), key: `${"Z".repeat(10)}-${"9".repeat(19)}` };
const REMEDIATION_LABEL = /^cg-[0-9a-f]{12}$/;

// A search for a label and a list of issue types are followed for this many pages.
const MAX_PAGES = 5;
const FOUND_ISSUES_PER_PAGE = 50;

// None of these schemas is strict, because Jira answers with more fields than the app reads and may
// add one. Each field that the app reads must have its form.
const MyPermissionsSchema = z.object({ permissions: z.record(z.string(), z.object({ havePermission: z.boolean() })) });

// As seen on a tenant: createmeta names its array issueTypes, with total beside it. In REST API v3,
// total counts the issue types across all pages.
const IssueTypesSchema = z.object({
  total: z.int().nonnegative(),
  issueTypes: z.array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean() })),
});

// The id later goes into a path (getIssueStatus), so an issue whose id or key does not have Jira's
// form is refused on arrival.
const IssueRefShape = { id: z.string().regex(ISSUE_ID), key: z.string().regex(ISSUE_KEY) };
const CreatedIssueSchema = z.object(IssueRefShape);

// As seen on a tenant: fields.status.name and fields.status.statusCategory.key, in an issue and in
// a search result alike.
const StatusSchema = z.object({ name: z.string(), statusCategory: z.object({ key: z.enum(["new", "indeterminate", "done"]) }) });
const IssueSchema = z.object({ fields: z.object({ status: StatusSchema }) });

// As seen on a tenant: a search result holds the property's value at properties.contextguard,
// without a key-and-value wrapper.
const PropertiesSchema = z.object({ contextguard: z.unknown().optional() }).optional();

// The label search reads no issue field; the status is requested separately. In REST API v3
// search/jql, nextPageToken names the next page and is null or missing on the last one. A page that
// is not the last but names no next one cannot be followed, so the search cannot rely on it.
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

// The three values decide, and anything else in the property is ignored. Anyone who may edit the
// issue can write the property over REST. So a property without the three values binds the issue to
// nothing.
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

// whatItIs is a fixed text of this module, so a JiraError's message holds nothing of the answer.
function morePagesThanRead(response: JiraResponse, whatItIs: string): JiraError {
  return new JiraError(response.status, `Jira has more pages of ${whatItIs} than are read.`);
}

// Jira did answer, so its status is kept when the body cannot be read. After a 201, that status
// says an issue exists. What json() threw is not kept as a cause, because its message can quote the
// body.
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

// A read succeeded when Jira answers with 200, and with no other status.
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
  // A request whose promise is rejected was not answered. It has no status, so it gets 0, which no
  // answer has. What the transport threw is not kept as a cause: its message can name the path, and
  // with it an issue id. The only rejection passed on as it is asks the user to allow access.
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

    // A non-subtask type named Task is taken as soon as it is found. The first non-subtask type is
    // taken only after every page was read and none was named Task. createmeta returns a page of
    // issue types (REST API v3: fifty unless asked otherwise, from startAt). The first request has
    // no query.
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

    // The property is set in the create's body, which a tenant accepted.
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

    // One page can show a single issue with the binding while a later page holds another. So every
    // page is read before an issue is returned. If Jira names a page after the last one read,
    // nothing is returned. Otherwise the caller would link an issue as the only one, or create one
    // beside it.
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

    // One page of 100 issues, a limit that docs/LIMITATIONS.md names. A next page is not followed:
    // the list is for an assessment page, and findIssuesByLabel is what guards against a second
    // work item.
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
