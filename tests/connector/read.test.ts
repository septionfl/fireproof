import { expect, test } from "vitest";

import { openKvsRepository, StorageError } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import type { Repository } from "../../src/app/repository";
import { runCheck } from "../../src/app/revalidate";
import type { PrefixKv } from "../../src/connector/ports";
import { findingsOfEveryProject } from "../../src/connector/read";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { kvWithForgeKeyRules } from "../helpers/forge-key-kv";
import { seqGen } from "../helpers/generation-ids";
import { kvWithGetFault } from "../helpers/observed-kv";

const SITE = "https://example.atlassian.net";
const IMPORTED_AT = "2026-12-10T03:00:00.000Z";
const CHECKED_AT = "2026-12-11T04:00:00.000Z";
const NOW = "2026-12-18T03:00:00.000Z";

async function projectWithTheSample(kv: FakePrefixKv, projectId: string): Promise<Repository> {
  const repo = await openKvsRepository(kv, projectId, seqGen());
  await importBundle({ repo, now: () => IMPORTED_AT }, buildSampleBundle(), { accountId: "synthetic-account-1" }, "BUNDLED");
  return repo;
}

function read(kv: PrefixKv): ReturnType<typeof findingsOfEveryProject> {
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

// Review of f1fc994, M2: that KVS failed says nothing of what a project holds. Such a read ends
// with the error of the repository, so that the sync fails and is tried again; the project is
// not counted as one whose data cannot be read.
test("a failure of the storage ends the read with a StorageError, and counts no project as unreadable", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  await projectWithTheSample(kv, "10001");
  const withAnOutage: PrefixKv = {
    ...kvWithGetFault(
      kv,
      (key) => key === "v1:p:10000:generation",
      () => Promise.reject(new Error("synthetic outage")),
    ),
    keysWithPrefix: (prefix) => kv.keysWithPrefix(prefix),
  };

  const failure: unknown = await read(withAnOutage).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StorageError);
  expect(failure).toMatchObject({ name: "StorageError", key: "v1:p:10000:generation" });
});

// The storage as it would be if a finding of a project had been written under another id: every
// key and every value of the project has otherId in the place of id.
function withAFindingUnderAnotherId(kv: PrefixKv, projectId: string, id: string, otherId: string): PrefixKv {
  const isOfTheProject = (key: string): boolean => key.startsWith(`v1:p:${projectId}:`);
  const under = (text: string, from: string, to: string): string => text.split(from).join(to);
  return {
    async get(key) {
      if (!isOfTheProject(key)) {
        return kv.get(key);
      }
      const stored = await kv.get(under(key, otherId, id));
      if (stored === undefined) {
        return undefined;
      }
      const renamed: unknown = JSON.parse(under(JSON.stringify(stored), id, otherId));
      return renamed;
    },
    set: (key, value, opts) => kv.set(key, value, opts),
    delete: (key) => kv.delete(key),
    keysWithPrefix: async (prefix) => (await kv.keysWithPrefix(prefix)).map((key) => (isOfTheProject(key) ? under(key, id, otherId) : key)),
  };
}

async function idOfCaseT(kv: PrefixKv): Promise<string> {
  return (await read(kv)).findings.find((given) => given.finding.artifactName === "case-t")?.finding.id ?? "";
}

// The id of a finding becomes part of the id of its
// document, and the schema of a stored finding takes any text as the id. An import gives a
// finding the id f_ and 32 hex digits, which is the form that the resolvers take
// (src/resolvers/handlers.ts). The view of an
// assessment reads every finding that the assessment names under a key that holds its id, so an
// assessment that names a finding by an id of another form is not read at all. Each of its seven
// findings is counted. The storage of the test refuses a key as Forge storage does.
test.each([
  { what: "a text of a person", otherId: "f_leak-synthetic.person@example.org" },
  { what: "31 hex digits", otherId: `f_${"0".repeat(31)}` },
  { what: "33 hex digits", otherId: `f_${"0".repeat(33)}` },
  { what: "hex digits in capitals", otherId: `f_${"A".repeat(32)}` },
  { what: "another prefix", otherId: `a_${"0".repeat(32)}` },
])("an assessment that names a finding by an id that is $what is not read, and its findings are counted", async ({ otherId }) => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  const asForge = kvWithForgeKeyRules(withAFindingUnderAnotherId(kv, "10000", await idOfCaseT(kv), otherId));

  const { findings, unreadableFindings, unreadableProjects } = await read(asForge);

  expect(findings).toEqual([]);
  expect({ unreadableFindings, unreadableProjects }).toEqual({ unreadableFindings: 7, unreadableProjects: 0 });
});

// Review of e461949, Minor 3: Forge storage refuses a key with a character outside its set. In
// e461949 the reader put the id that an assessment names into the key of a finding before it
// looked at the id, and the error of that one key ended the read of every project.
test("an id that Forge storage refuses in a key is put into no key, and the other project is read", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");
  await projectWithTheSample(kv, "10001");
  const asForge = kvWithForgeKeyRules(withAFindingUnderAnotherId(kv, "10000", await idOfCaseT(kv), "f_leak-synthetic.person@example.org"));

  const { findings, unreadableFindings, unreadableProjects } = await read(asForge);

  expect(findings.map((given) => [given.projectId, given.finding.artifactName]).sort()).toEqual(
    ["case-t", "integration-f", "order-b", "order-d", "order-e", "plan-a", "plan-c"].map((artifactName) => ["10001", artifactName]),
  );
  expect({ unreadableFindings, unreadableProjects }).toEqual({ unreadableFindings: 7, unreadableProjects: 0 });
  expect(JSON.stringify(findings)).not.toContain("synthetic.person");
});

test("every finding of the sample has an id of the form that is sent", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");

  const { findings, unreadableFindings } = await read(kv);

  expect(findings.map((given) => given.finding.id).filter((id) => !/^f_[0-9a-f]{32}$/.test(id))).toEqual([]);
  expect(unreadableFindings).toBe(0);
});

test("an error that is not of the repository ends the read", async () => {
  const kv = fakePrefixKv();
  await projectWithTheSample(kv, "10000");

  await expect(findingsOfEveryProject({ kv, now: () => NOW, siteUrl: () => Promise.reject(new Error("synthetic")) })).rejects.toThrow("synthetic");
});

test("a site without a project has no findings", async () => {
  expect(await read(fakePrefixKv())).toEqual({ findings: [], unreadableProjects: 0, unreadableFindings: 0 });
});
