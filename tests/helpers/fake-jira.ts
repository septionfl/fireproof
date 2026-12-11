import type { IssueBinding, IssueStatus, JiraClient, Permission, RemediationIssue } from "../../src/adapters/jira";

export type FakeIssue = { id: string; key: string; projectId: string; summary: string; labels: string[]; binding: IssueBinding; status: IssueStatus };

export type FakeJira = {
  client: JiraClient;
  // What was asked of Jira, in call order.
  calls: string[];
  // The issues that this Jira holds, in the order of their creation.
  created: FakeIssue[];
  setStatus(issueId: string, category: IssueStatus["category"]): void;
  // The next call of this method is noted, does nothing, and fails with this error.
  failNext(method: keyof JiraClient, error: Error): void;
  // AT11: the next createIssue stores its issue and then fails with this error.
  failNextCreateAfterItStored(error: Error): void;
};

// The names of the statuses of the spike, by their category.
const STATUS_NAMES: Record<IssueStatus["category"], string> = { new: "To Do", indeterminate: "In Progress", done: "Done" };

const REMEDIATION_LABEL = /^cg-[0-9a-f]{12}$/;

// The project of the spike: key MHI, id 10000, and "Task" with the id 10005.
const PROJECT = { id: "10000", key: "MHI", taskIssueTypeId: "10005" };

function isSameBinding(left: IssueBinding, right: IssueBinding): boolean {
  return left.findingId === right.findingId && left.correlationKey === right.correlationKey && left.artifactHash === right.artifactHash;
}

// A Jira that gives the caller these permissions in every project, holds the issues that were
// created in it, and notes every call.
export function fakeJira(options: { permissions: Permission[] }): FakeJira {
  const calls: string[] = [];
  const created: FakeIssue[] = [];
  const faults = new Map<keyof JiraClient, Error>();
  let faultAfterTheNextCreate: Error | undefined;

  function answering<T>(method: keyof JiraClient, argumentsText: string, answer: () => T): Promise<T> {
    calls.push(`${method} ${argumentsText}`);
    const fault = faults.get(method);
    if (fault !== undefined) {
      faults.delete(method);
      return Promise.reject(fault);
    }
    return Promise.resolve().then(answer);
  }

  return {
    calls,
    created,
    setStatus(issueId, category) {
      const issue = created.find((candidate) => candidate.id === issueId);
      if (issue === undefined) {
        throw new Error(`the fake holds no issue ${issueId}`);
      }
      issue.status = { statusName: STATUS_NAMES[category], category };
    },
    failNext(method, error) {
      faults.set(method, error);
    },
    failNextCreateAfterItStored(error) {
      faultAfterTheNextCreate = error;
    },
    client: {
      myPermissions(projectId) {
        return answering("myPermissions", projectId, () => new Set(options.permissions));
      },
      pickIssueTypeId(projectId) {
        return answering("pickIssueTypeId", projectId, () => PROJECT.taskIssueTypeId);
      },
      createIssue({ projectId, summary, labels, binding }) {
        return answering("createIssue", projectId, () => {
          const issue = { id: String(10_000 + created.length), key: `${PROJECT.key}-${String(created.length + 1)}` };
          created.push({ ...issue, projectId, summary, labels, binding, status: { statusName: STATUS_NAMES.new, category: "new" } });
          const fault = faultAfterTheNextCreate;
          if (fault !== undefined) {
            faultAfterTheNextCreate = undefined;
            throw fault;
          }
          return issue;
        });
      },
      // As the client does: the search gives at most two issues with the label, and of those the
      // ones with this binding count.
      findIssuesByLabel(projectId, label, binding) {
        return answering("findIssuesByLabel", `${projectId} ${label}`, () =>
          created
            .filter((issue) => issue.projectId === projectId && issue.labels.includes(label))
            .slice(0, 2)
            .filter((issue) => isSameBinding(issue.binding, binding))
            .map(({ id, key }) => ({ id, key })),
        );
      },
      getIssueStatus(issueId) {
        return answering("getIssueStatus", issueId, () => created.find((issue) => issue.id === issueId)?.status ?? "UNAVAILABLE");
      },
      listRemediationIssues(projectId) {
        return answering("listRemediationIssues", projectId, () => {
          const byLabel = new Map<string, RemediationIssue[]>();
          for (const issue of created.filter((candidate) => candidate.projectId === projectId && candidate.labels.includes("contextguard"))) {
            const listed = { id: issue.id, key: issue.key, status: issue.status, binding: issue.binding };
            for (const label of issue.labels.filter((candidate) => REMEDIATION_LABEL.test(candidate))) {
              byLabel.set(label, [...(byLabel.get(label) ?? []), listed]);
            }
          }
          return byLabel;
        });
      },
      getProjectIdByKey(projectKey) {
        return answering("getProjectIdByKey", projectKey, () => (projectKey === PROJECT.key ? PROJECT.id : undefined));
      },
    },
  };
}
