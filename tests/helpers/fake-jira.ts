import type { JiraClient, Permission } from "../../src/adapters/jira";

export type FakeJira = {
  client: JiraClient;
  // What was asked of Jira, in call order.
  calls: string[];
};

// A Jira that gives the caller these permissions in every project, and notes every call.

export function fakeJira(options: { permissions: Permission[] }): FakeJira {
  const calls: string[] = [];
  return {
    calls,
    client: {
      myPermissions(projectId) {
        calls.push(`myPermissions ${projectId}`);
        return Promise.resolve(new Set(options.permissions));
      },
    },
  };
}
