import { expect, test } from "vitest";

import { JiraError, type IssueBinding } from "../../src/adapters/jira";
import { fakeJira } from "./fake-jira";

const BINDING: IssueBinding = { findingId: `f_${"1".repeat(32)}`, correlationKey: "0123456789ab", artifactHash: "a".repeat(64) };
const LABEL = "cg-0123456789ab";
const NEW_ISSUE = {
  projectId: "10000",
  issueTypeId: "10005",
  summary: "Resolve dosageInstruction conflict in case-t",
  description: { type: "doc" as const, version: 1 as const, content: [] },
  labels: ["contextguard", LABEL],
  binding: BINDING,
};

// The tests rest on this fake, so what it does is pinned here: it answers as the Jira
// client does for the issues that it holds.
test("an issue that the fake created is found by its label and binding, has a status, and is listed", async () => {
  const jira = fakeJira({ permissions: [] });

  const issue = await jira.client.createIssue(NEW_ISSUE);

  expect(issue).toEqual({ id: "10000", key: "MHI-1" });
  expect(jira.created).toEqual([
    { id: "10000", key: "MHI-1", projectId: "10000", summary: NEW_ISSUE.summary, labels: ["contextguard", LABEL], binding: BINDING, status: { statusName: "To Do", category: "new" } },
  ]);
  expect(await jira.client.findIssuesByLabel("10000", LABEL, BINDING)).toEqual([issue]);
  expect(await jira.client.getIssueStatus("10000")).toEqual({ statusName: "To Do", category: "new" });
  expect([...(await jira.client.listRemediationIssues("10000"))]).toEqual([[LABEL, [{ ...issue, status: { statusName: "To Do", category: "new" }, binding: BINDING }]]]);
  expect(jira.calls).toEqual(["createIssue 10000", `findIssuesByLabel 10000 ${LABEL}`, "getIssueStatus 10000", "listRemediationIssues 10000"]);
});

// Duplicate detection.
test("the fake finds both of two issues with one label and one binding, and none with another binding or in another project", async () => {
  const jira = fakeJira({ permissions: [] });
  const first = await jira.client.createIssue(NEW_ISSUE);
  const second = await jira.client.createIssue(NEW_ISSUE);

  expect(await jira.client.findIssuesByLabel("10000", LABEL, BINDING)).toEqual([first, second]);
  expect(await jira.client.findIssuesByLabel("10000", LABEL, { ...BINDING, artifactHash: "b".repeat(64) })).toEqual([]);
  expect(await jira.client.findIssuesByLabel("20000", LABEL, BINDING)).toEqual([]);
  expect((await jira.client.listRemediationIssues("10000")).get(LABEL)).toHaveLength(2);
  expect([...(await jira.client.listRemediationIssues("20000"))]).toEqual([]);
});

test("setStatus moves an issue of the fake, and an issue that it does not hold has no status", async () => {
  const jira = fakeJira({ permissions: [] });
  const issue = await jira.client.createIssue(NEW_ISSUE);

  jira.setStatus(issue.id, "done");

  expect(await jira.client.getIssueStatus(issue.id)).toEqual({ statusName: "Done", category: "done" });
  expect(await jira.client.getIssueStatus("10009")).toBe("UNAVAILABLE");
  expect(() => {
    jira.setStatus("10009", "done");
  }).toThrow("the fake holds no issue 10009");
});

test("failNext fails the next call of one method, which does nothing, and no call after it", async () => {
  const jira = fakeJira({ permissions: [] });
  const fault = new JiraError(504, "Synthetic failure");

  jira.failNext("createIssue", fault);

  expect(await jira.client.pickIssueTypeId("10000")).toBe("10005");
  await expect(jira.client.createIssue(NEW_ISSUE)).rejects.toBe(fault);
  expect(jira.created).toEqual([]);
  expect(await jira.client.createIssue(NEW_ISSUE)).toEqual({ id: "10000", key: "MHI-1" });
  expect(jira.calls).toEqual(["pickIssueTypeId 10000", "createIssue 10000", "createIssue 10000"]);
});

// AT11: Jira made the issue, and its answer did not arrive.
test("failNextCreateAfterItStored keeps the issue and fails the call", async () => {
  const jira = fakeJira({ permissions: [] });
  const fault = new JiraError(504, "Synthetic failure");

  jira.failNextCreateAfterItStored(fault);

  await expect(jira.client.createIssue(NEW_ISSUE)).rejects.toBe(fault);
  expect(jira.created.map((issue) => issue.key)).toEqual(["MHI-1"]);
  expect(await jira.client.findIssuesByLabel("10000", LABEL, BINDING)).toEqual([{ id: "10000", key: "MHI-1" }]);
  expect(await jira.client.createIssue(NEW_ISSUE)).toEqual({ id: "10001", key: "MHI-2" });
});

test("the fake names the project of the spike by its key, and gives the permissions it was made with", async () => {
  const jira = fakeJira({ permissions: ["BROWSE_PROJECTS"] });
  expect(await jira.client.getProjectIdByKey("MHI")).toBe("10000");
  expect(await jira.client.getProjectIdByKey("OTHER")).toBeUndefined();
  expect([...(await jira.client.myPermissions("10000"))]).toEqual(["BROWSE_PROJECTS"]);
});
