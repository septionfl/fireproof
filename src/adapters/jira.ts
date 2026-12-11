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

// The route is built from text without validation, so a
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
  // The issues, at most two, that have the label and whose property holds this binding.
  findIssuesByLabel(projectId: string, label: string, binding: IssueBinding): Promise<IssueRef[]>;
  getIssueStatus(issueId: string): Promise<IssueStatus | "UNAVAILABLE">;
  // By label cg-<key>, and a list for each label, so that two issues with one label are
  // both there.
  listRemediationIssues(projectId: string): Promise<Map<string, RemediationIssue[]>>;
  getProjectIdByKey(projectKey: string): Promise<string | undefined>;
}

// Not strict: Jira answers with more fields than the app reads, and may add one.
const MyPermissionsSchema = z.object({ permissions: z.record(z.string(), z.object({ havePermission: z.boolean() })) });

// Tenant test: the array of createmeta is named issueTypes.
const IssueTypesSchema = z.object({ issueTypes: z.array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean() })) });
const CreatedIssueSchema = z.object({ id: z.string(), key: z.string() });
// Tenant test: fields.status.name and fields.status.statusCategory.key, in an issue and in an
// issue of a search alike.
const StatusSchema = z.object({ name: z.string(), statusCategory: z.object({ key: z.enum(["new", "indeterminate", "done"]) }) });
const IssueSchema = z.object({ fields: z.object({ status: StatusSchema }) });
// Tenant test: an issue of a search has the value of the property at properties.contextguard,
// with no wrapper of key and value.
const PropertiesSchema = z.object({ contextguard: z.unknown().optional() }).optional();
const FoundIssuesSchema = z.object({
  issues: z.array(z.object({ id: z.string(), key: z.string(), properties: PropertiesSchema, fields: z.object({ status: StatusSchema }) })),
});
const ListedIssuesSchema = z.object({
  issues: z.array(
    z.object({ id: z.string(), key: z.string(), properties: PropertiesSchema, fields: z.object({ status: StatusSchema, labels: z.array(z.string()) }) }),
  ),
});
// Strict: this value is what createIssue wrote, and anyone who may edit the issue can write
// another one over REST. A value of another form binds the issue to nothing.
const BindingSchema = z.strictObject({ findingId: z.string(), correlationKey: z.string(), artifactHash: z.string() });

const PROJECT_ID = /^\d+$/;
const ISSUE_ID = /^\d+$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
const REMEDIATION_LABEL = /^cg-[0-9a-f]{12}$/;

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
async function readAs<T>(response: JiraResponse, schema: z.ZodType<T>, whatItIs: string): Promise<T> {
  const answer = schema.safeParse(await response.json());
  if (!answer.success) {
    throw new JiraError(response.status, `Jira answered with ${whatItIs} in a form that is not known.`);
  }
  return answer.data;
}

async function answerOfSearch<T>(request: RequestJira, search: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
  const response = await request("/rest/api/3/search/jql", { method: "POST", body: JSON.stringify(search) });
  if (response.status >= 400) {
    throw refusal(response);
  }
  return readAs(response, schema, "issues");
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

export function createJiraClient(request: RequestJira): JiraClient {
  return {
    async myPermissions(projectId) {
      assertProjectId(projectId);
      const response = await request(`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${PERMISSIONS.join(",")}`);
      if (response.status >= 400) {
        throw refusal(response);
      }
      const answered = new Map(Object.entries((await readAs(response, MyPermissionsSchema, "permissions")).permissions));
      return new Set(PERMISSIONS.filter((permission) => answered.get(permission)?.havePermission === true));
    },

    // The type named Task that is no subtask, or else the first that is no subtask.
    async pickIssueTypeId(projectId) {
      assertProjectId(projectId);
      const response = await request(`/rest/api/3/issue/createmeta/${projectId}/issuetypes`);
      if (response.status >= 400) {
        throw refusal(response);
      }
      const { issueTypes } = await readAs(response, IssueTypesSchema, "issue types");
      const ofWorkItems = issueTypes.filter((issueType) => !issueType.subtask);
      const picked = ofWorkItems.find((issueType) => issueType.name === "Task") ?? ofWorkItems.at(0);
      if (picked === undefined) {
        throw new JiraError(response.status, "Jira named no issue type that is not a subtask.");
      }
      return picked.id;
    },

    // The property is set in the body of the create (accepted there).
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

    async findIssuesByLabel(projectId, label, binding) {
      assertProjectId(projectId);
      if (!REMEDIATION_LABEL.test(label)) {
        throw new JiraPathError("A work item label is cg- and twelve hexadecimal digits.");
      }
      const search = { jql: `project = ${projectId} AND labels = "${label}"`, fields: ["status"], properties: ["contextguard"], maxResults: 2 };
      const { issues } = await answerOfSearch(request, search, FoundIssuesSchema);
      return issues.filter((issue) => isSameBinding(bindingOf(issue.properties), binding)).map(({ id, key }) => ({ id, key }));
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
      if (response.status >= 400) {
        throw refusal(response);
      }
      return statusOf((await readAs(response, IssueSchema, "an issue")).fields.status);
    },

    // One page of 100 issues, which the README names as a limit.
    async listRemediationIssues(projectId) {
      assertProjectId(projectId);
      const search = { jql: `project = ${projectId} AND labels = "contextguard"`, fields: ["labels", "status"], properties: ["contextguard"], maxResults: 100 };
      const { issues } = await answerOfSearch(request, search, ListedIssuesSchema);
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
      if (response.status >= 400) {
        throw refusal(response);
      }
      return (await readAs(response, ProjectSchema, "a project")).id;
    },
  };
}
