import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { onConnectionChange, taskRunner, type ConnectorDeps } from "../../src/connector/handlers";
import type { ConnectorKv } from "../../src/connector/ports";
import { findingsOfEveryProject } from "../../src/connector/read";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakeGraph } from "../helpers/fake-graph";
import { fakePrefixKv } from "../helpers/fake-prefix-kv";
import { seqGen } from "../helpers/generation-ids";

// The reads of app storage in one sync, which docs/TEAMWORK_GRAPH.md states under "Limits of the
// connector". The site has projects that each hold the sample: 7 findings in one assessment. How
// many reads a project needs depends on what it holds, its evidence and check runs too, not only
// on the number of its findings.

const TASK = "00000000-0000-4000-8000-000000000001";
const ACTOR = { accountId: "synthetic-account-1" };
const MIDNIGHT = "2026-12-18T00:00:00.000Z";

// Forge reference "KVS and Custom Entity Store limits" (read 20 Dec 2026): Forge counts the reads
// of an installation in requests of 10 KB, at most 4000 a minute, and rounds the size of a request
// up to the next 10 KB.
const READS_OF_10_KB_IN_A_MINUTE = 4000;

// The query of src/connector/kvs-prefix.ts asks for 100 results in a page, each a key with its
// value.
const RESULTS_IN_A_PAGE = 100;

// The size of a read is the length of the JSON of its key and value: the fake has no other, and
// what Forge counts as the size of an answer is not shown. A key without a value is a read too.
type ReadsOfASync = { keysRead: string[]; sizesRead: number[]; keysOfTheQuery: number; sizesOfThePages: number[]; documents: number };

function sizeOf(key: string, value: unknown): number {
  return value === undefined ? 0 : key.length + JSON.stringify(value).length;
}

async function readsOfASyncOf(projects: number): Promise<ReadsOfASync> {
  const kv = fakePrefixKv();
  for (let index = 0; index < projects; index += 1) {
    const repo = await openKvsRepository(kv, String(10000 + index), seqGen());
    await importBundle({ repo, now: () => "2026-12-10T03:00:00.000Z" }, buildSampleBundle(), ACTOR, "BUNDLED");
  }
  const reads: ReadsOfASync = { keysRead: [], sizesRead: [], keysOfTheQuery: 0, sizesOfThePages: [], documents: 0 };
  let counting = false;
  const counted: ConnectorKv = {
    ...kv,
    async get(key) {
      const value = await kv.get(key);
      if (counting) {
        reads.keysRead.push(key);
        reads.sizesRead.push(sizeOf(key, value));
      }
      return value;
    },
    async keysWithPrefix(prefix) {
      const keys = await kv.keysWithPrefix(prefix);
      if (counting) {
        const entries = kv.entries();
        reads.keysOfTheQuery += keys.length;
        for (let start = 0; start < keys.length; start += RESULTS_IN_A_PAGE) {
          const page = keys.slice(start, start + RESULTS_IN_A_PAGE);
          reads.sizesOfThePages.push(page.reduce((sum, key) => sum + sizeOf(key, entries.get(key)), 0));
        }
      }
      return keys;
    },
  };
  const graph = fakeGraph();
  let owners = 0;
  const deps: ConnectorDeps = {
    graph: graph.port,
    kv: counted,
    findings: () => findingsOfEveryProject({ kv: counted, now: () => MIDNIGHT, siteUrl: () => Promise.resolve("https://example.atlassian.net") }),
    now: () => MIDNIGHT,
    newTaskId: () => TASK,
    newGeneration: () => "00000000-0000-4000-9000-000000000001",
    newLeaseOwner: () => {
      owners += 1;
      return `owner-${String(owners)}`;
    },
    newTombstoneId: () => "deleted-1",
    pause: () => Promise.resolve(),
    log: () => undefined,
  };
  await onConnectionChange(deps, { action: "CREATED", connectionId: "connection-1" });
  counting = true;
  const answer = await taskRunner(deps, { connectionId: "connection-1", scanId: "scan-1", taskExecutionId: "execution-1", taskId: TASK });
  counting = false;
  expect(answer).toEqual({ success: true });
  reads.documents = graph.requests.setObjects.flatMap((request) => request.objects).length;
  return reads;
}

function requestsOf10KbIn(reads: ReadsOfASync, bytesIn10Kb: number): number {
  return [...reads.sizesRead, ...reads.sizesOfThePages].reduce((sum, size) => sum + Math.max(1, Math.ceil(size / bytesIn10Kb)), 0);
}

// Each project adds 77 reads of a value. The connector's own state takes 15 reads, and 2 more for
// each batch of 100 documents: the connection and the marks of a disconnect are read before each.
test.each([
  { site: "1 project that holds", projects: 1, readsOfProjects: 77, readsOfTheConnector: 17, keysOfTheQuery: 59, inPages: "1 page", pages: 1 },
  { site: "2 projects that each hold", projects: 2, readsOfProjects: 154, readsOfTheConnector: 17, keysOfTheQuery: 118, inPages: "2 pages", pages: 2 },
  { site: "15 projects that each hold", projects: 15, readsOfProjects: 1155, readsOfTheConnector: 19, keysOfTheQuery: 885, inPages: "9 pages", pages: 9 },
])(
  "a sync of $site the sample reads $readsOfProjects values of project data and $readsOfTheConnector of the connector one by one, and $keysOfTheQuery keys in $inPages of the query",
  async ({ projects, readsOfProjects, readsOfTheConnector, keysOfTheQuery, pages }) => {
    const reads = await readsOfASyncOf(projects);

    expect(reads.documents).toBe(7 * projects);
    expect(reads.keysRead.filter((key) => key.startsWith("v1:p:"))).toHaveLength(readsOfProjects);
    expect(reads.keysRead.filter((key) => key.startsWith("v1:twg:"))).toHaveLength(readsOfTheConnector);
    expect(reads.keysRead).toHaveLength(readsOfProjects + readsOfTheConnector);
    expect(reads.keysOfTheQuery).toBe(keysOfTheQuery);
    expect(reads.sizesOfThePages).toHaveLength(pages);
  },
);

// A read of more than 10 KB counts once for every 10 KB begun: a page of the query, which holds
// the values of 100 keys, and the specifications of the sample. 10 KB is taken as 10,000 and as
// 10,240 bytes; the project at which a sync passes 4000 is the same for both.
test.each([
  { projects: 44, findings: 308, requestsOf10000Bytes: 3927, requestsOf10240Bytes: 3917, withinAMinute: true },
  { projects: 45, findings: 315, requestsOf10000Bytes: 4017, requestsOf10240Bytes: 4006, withinAMinute: false },
])(
  "counted in requests of 10 KB, a sync of $projects projects that each hold the sample, $findings findings, reads $requestsOf10000Bytes",
  { timeout: 30_000 },
  async ({ projects, findings, requestsOf10000Bytes, requestsOf10240Bytes, withinAMinute }) => {
    const reads = await readsOfASyncOf(projects);

    expect(reads.documents).toBe(findings);
    expect(requestsOf10KbIn(reads, 10_000)).toBe(requestsOf10000Bytes);
    expect(requestsOf10KbIn(reads, 10_240)).toBe(requestsOf10240Bytes);
    expect(requestsOf10000Bytes <= READS_OF_10_KB_IN_A_MINUTE).toBe(withinAMinute);
    expect(requestsOf10240Bytes <= READS_OF_10_KB_IN_A_MINUTE).toBe(withinAMinute);
  },
);
