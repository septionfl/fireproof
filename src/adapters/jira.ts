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

export interface JiraClient {
  myPermissions(projectId: string): Promise<Set<Permission>>;
}

// Not strict: Jira answers with more fields than the app reads, and may add one.
const MyPermissionsSchema = z.object({ permissions: z.record(z.string(), z.object({ havePermission: z.boolean() })) });

const PROJECT_ID = /^\d+$/;

export function createJiraClient(request: RequestJira): JiraClient {
  return {
    async myPermissions(projectId) {
      if (!PROJECT_ID.test(projectId)) {
        throw new JiraPathError("A project id is made of digits.");
      }
      const response = await request(`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${PERMISSIONS.join(",")}`);
      if (response.status >= 400) {
        throw new JiraError(response.status, `Jira answered with status ${String(response.status)}.`);
      }
      const answer = MyPermissionsSchema.safeParse(await response.json());
      if (!answer.success) {
        throw new JiraError(response.status, "Jira answered with permissions in a form that is not known.");
      }
      const answered = new Map(Object.entries(answer.data.permissions));
      return new Set(PERMISSIONS.filter((permission) => answered.get(permission)?.havePermission === true));
    },
  };
}
