import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import type { Repository } from "../../src/app/repository";
import { runCheck } from "../../src/app/revalidate";
import { findingsOfEveryProject } from "../../src/connector/read";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { seqGen } from "../helpers/generation-ids";

const SITE = "https://example.atlassian.net";
const IMPORTED_AT = "2026-12-10T03:00:00.000Z";
const CHECKED_AT = "2026-12-11T04:00:00.000Z";
const NOW = "2026-12-18T03:00:00.000Z";

async function projectWithTheSample(kv: FakePrefixKv, projectId: string): Promise<Repository> {
  const repo = await openKvsRepository(kv, projectId, seqGen());
  await importBundle({ repo, now: () => IMPORTED_AT }, buildSampleBundle(), { accountId: "synthetic-account-1" }, "BUNDLED");
  return repo;
}

function read(kv: FakePrefixKv): ReturnType<typeof findingsOfEveryProject> {
  return findingsOfEveryProject({ kv, now: () => NOW, siteUrl: () => Promise.resolve(SITE) });
}

// The verdict of each of the seven artifacts.
const SAMPLE_VERDICTS = [
  ["case-t", "REVALIDATE"],
  ["integration-f", "UNKNOWN"],
  ["order-b", "RETAINED"],
  ["order-d", "CONFLICT"],
  ["order-e", "REVALIDATE"],
  ["plan-a", "RETAINED"],
  ["plan-c", "VERIFIED"],
];

test("the findings of every project are read, each with its project, its verdict of now and the site", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  await projectWithTheSample(kv, "10001");

  const { findings, unreadableProjects } = await read(kv);

  expect(unreadableProjects).toBe(0);
  for (const projectId of ["10000", "10001"]) {
    const ofTheProject = findings.filter((given) => given.projectId === projectId);
    expect(ofTheProject.map((given) => [given.finding.artifactName, given.verdict]).sort()).toEqual(SAMPLE_VERDICTS);
    expect(new Set(ofTheProject.map((given) => given.siteUrl))).toEqual(new Set([SITE]));
    expect(new Set(ofTheProject.map((given) => given.assessmentCreatedAt))).toEqual(new Set([IMPORTED_AT]));
  }
  expect(findings).toHaveLength(14);
});

// A check that a person runs is recorded as a run of the finding. case-t is the
// artifact of the sample whose check against the target fails, so its verdict of
// now is the conflict.
test("a finding is read with its check runs and the verdict after them", async () => {
  const kv = fakePrefixKv();
  const repo = await projectWithTheSample(kv, "10000");
  const caseT = (await read(kv)).findings.find((given) => given.finding.artifactName === "case-t");
  await runCheck({ repo, now: () => CHECKED_AT }, caseT?.finding.id ?? "", { accountId: "synthetic-account-1" });

  const { findings } = await read(kv);

  const afterTheCheck = findings.find((given) => given.finding.artifactName === "case-t");
  expect(afterTheCheck?.verdict).toBe("CONFLICT");
  expect(afterTheCheck?.checkRuns.map((run) => [run.at, run.result])).toEqual([[CHECKED_AT, "DISJOINT"]]);
  expect(findings.filter((given) => given.finding.artifactName !== "case-t").map((given) => given.checkRuns)).toEqual([[], [], [], [], [], []]);
});

// A reset writes a new generation and deletes nothing, so the keys of the old one are still
// in the storage.
test("what a project held before its reset is not read", async () => {
  const kv = fakePrefixKv();
  const repo = await projectWithTheSample(kv, "10000");
  await projectWithTheSample(kv, "10001");
  await repo.reset();

  const { findings } = await read(kv);

  expect(new Set(findings.map((given) => given.projectId))).toEqual(new Set(["10001"]));
  expect([...kv.entries().keys()].some((key) => key.startsWith("v1:p:10000:ginitial:finding:"))).toBe(true);
});

// Spec, "Tujuan": the connector reads the data of the app and changes none of it.
test("reading writes nothing", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  const before = kv.entries();

  await read(kv);

  expect(kv.entries()).toEqual(before);
});

test("a key that is not of a project names no project", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  await kv.set("v1:twg:task:00000000-0000-4000-8000-000000010002", { synthetic: "a key of the connector" });
  await kv.set("v1:p:not-a-project:generation", "initial");

  const { findings, unreadableProjects } = await read(kv);

  expect(new Set(findings.map((given) => given.projectId))).toEqual(new Set(["10000"]));
  expect(unreadableProjects).toBe(0);
});

// A stored record that does not match its schema is an error of the repository.
test("a project whose stored data cannot be read is counted, and the other projects are read", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  await projectWithTheSample(kv, "10001");
  const aFindingOf10000 = [...kv.entries().keys()].find((key) => key.startsWith("v1:p:10000:ginitial:finding:"));
  await kv.set(aFindingOf10000 ?? "", { synthetic: "not a finding" });

  const { findings, unreadableProjects } = await read(kv);

  expect(unreadableProjects).toBe(1);
  expect(new Set(findings.map((given) => given.projectId))).toEqual(new Set(["10001"]));
});

test("an error that is not of the repository ends the read", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");

  await expect(findingsOfEveryProject({ kv, now: () => NOW, siteUrl: () => Promise.reject(new Error("synthetic")) })).rejects.toThrow("synthetic");
});

test("a site without a project has no findings", async () => {
  expect(await read(fakePrefixKv())).toEqual({ findings: [], unreadableProjects: 0 });
});
