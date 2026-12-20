import { expect, test } from "vitest";
import { z } from "zod";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { runCheck } from "../../src/app/revalidate";
import { onConnectionChange, taskRunner, type ConnectorDeps } from "../../src/connector/handlers";
import { graphObjectId } from "../../src/connector/map";
import { findingsOfEveryProject } from "../../src/connector/read";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import { fakeGraph, type FakeGraph } from "../helpers/fake-graph";
import { runSequenceKeyOf, shardKeyOfVersion5Of } from "../helpers/connector-keys";
import { fakePrefixKv, type FakePrefixKv } from "../helpers/fake-prefix-kv";
import { gate } from "../helpers/gate";
import { seqGen } from "../helpers/generation-ids";
import { kvWithSetHook } from "../helpers/observed-kv";

// Review of e461949, M1: the two cases that the reviewer reproduced with the import, the check,
// the repository, the reader, the mapper and the fake of Teamwork Graph of this repository. A
// check writes its run before its evidence, and a sync that reads between the two reads
// the verdict of before the check with the time of the check.

const SITE = "https://example.atlassian.net";
const PROJECT = "10000";
const TASK = "00000000-0000-4000-8000-000000000001";
const ACTOR = { accountId: "synthetic-account-1" };

// 1797555600000 in milliseconds, so the two seconds after it are 1797555601000 and 1797555602000.
const ONE_O_CLOCK = "2026-12-18T01:00:00.000Z";
const ONE_SECOND_PAST = "2026-12-18T01:00:01.000Z";
const TWO_SECONDS_PAST = "2026-12-18T01:00:02.000Z";

type CheckUnderWay = { stoppedBeforeItsEvidence: Promise<void>; finish: () => Promise<void> };

type Site = {
  deps: ConnectorDeps;
  graph: FakeGraph;
  kv: FakePrefixKv;
  at: (time: string) => void;
  // Starts a check of case-t at this time, which writes its run and stops before its evidence.
  startCheckOfCaseT: (time: string) => CheckUnderWay;
  // The line of the verdict in the document of case-t that Teamwork Graph holds.
  verdictOfCaseT: () => string | undefined;
  sequenceOfCaseT: () => number | undefined;
};

const DocumentSchema = z.object({ updateSequenceNumber: z.number(), "atlassian:document": z.object({ content: z.object({ text: z.string() }) }) });

function run(scanId: string, taskExecutionId: string): unknown {
  return { connectionId: "connection-1", scanId, taskExecutionId, taskId: TASK };
}

// A site with the sample in one project and the connector connected at midnight. case-t is the
// artifact of the sample whose check against the target fails: its verdict is
// REVALIDATE before the check and CONFLICT after it.
async function connectedSiteWithTheSample(): Promise<Site> {
  const kv = fakePrefixKv();
  const graph = fakeGraph();
  const repo = await openKvsRepository(kv, PROJECT, seqGen());
  await importBundle({ repo, now: () => "2026-12-10T03:00:00.000Z" }, buildSampleBundle(), ACTOR, "BUNDLED");
  let time = "2026-12-18T00:00:00.000Z";
  let owners = 0;
  const now = (): string => time;
  const findings = (): ReturnType<typeof findingsOfEveryProject> => findingsOfEveryProject({ kv, now, siteUrl: () => Promise.resolve(SITE) });
  const caseT = (await findings()).findings.find((given) => given.finding.artifactName === "case-t")?.finding.id ?? "";
  const documentOfCaseT = (): z.infer<typeof DocumentSchema> | undefined => DocumentSchema.safeParse(graph.documentOf("connection-1", graphObjectId(PROJECT, caseT))).data;
  const deps: ConnectorDeps = {
    graph: graph.port,
    kv,
    findings,
    now,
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
  return {
    deps,
    graph,
    kv,
    at: (next) => {
      time = next;
    },
    startCheckOfCaseT: (checkedAt) => {
      const beforeTheEvidence = gate();
      let stopped = false;
      const stopsOnce = kvWithSetHook(kv, async (key) => {
        if (key.includes("evidence:") && !stopped) {
          stopped = true;
          await beforeTheEvidence.pass();
        }
      });
      const check = openKvsRepository(stopsOnce, PROJECT, seqGen()).then((checking) => runCheck({ repo: checking, now: () => checkedAt }, caseT, ACTOR));
      return {
        stoppedBeforeItsEvidence: beforeTheEvidence.reached,
        finish: async () => {
          beforeTheEvidence.open();
          await check;
        },
      };
    },
    verdictOfCaseT: () =>
      documentOfCaseT()
        ?.["atlassian:document"].content.text.split("\n")
        .find((line) => line.startsWith("Verdict: ")),
    sequenceOfCaseT: () => documentOfCaseT()?.updateSequenceNumber,
  };
}

// A run waits for a lease that another run holds until
// a minute after its start. This run has a clock of its own, which goes on with its pauses, so its
// wait ends and the clock of the site stays where the test set it.
function withAClockOfItsOwn(deps: ConnectorDeps, startsAt: string): ConnectorDeps {
  let time = Date.parse(startsAt);
  return {
    ...deps,
    now: () => new Date(time).toISOString(),
    pause: (ms) => {
      time += ms;
      return Promise.resolve();
    },
  };
}

function statusesOf(graph: FakeGraph): unknown[] {
  return graph.requests.updateTaskStatus.map((request) => [request.scanId, request.taskExecutionId, request.status, request.failureReason]);
}

// The first case of the review. Run A starts at 01:00:00 and run B at 01:00:01, both before the
// check of 01:00:02. A reads case-t after the run of the check is stored and before its evidence
// is; B reads after the check. In e461949 both sent the time of the check as the sequence number,
// REVALIDATE first, and Teamwork Graph kept REVALIDATE.
test("a run that read between the run and the evidence of a check does not leave the verdict of before the check", async () => {
  const site = await connectedSiteWithTheSample();
  const readOfA = gate();
  const readOfB = gate();

  site.at(ONE_O_CLOCK);
  const a = taskRunner({ ...site.deps, findings: () => readOfA.pass().then(site.deps.findings) }, run("scan-a", "execution-a"));
  await readOfA.reached;
  site.at(ONE_SECOND_PAST);
  const b = taskRunner({ ...withAClockOfItsOwn(site.deps, ONE_SECOND_PAST), findings: () => readOfB.pass().then(site.deps.findings) }, run("scan-b", "execution-b"));
  await Promise.race([readOfB.reached, b]);

  site.at(TWO_SECONDS_PAST);
  const check = site.startCheckOfCaseT(TWO_SECONDS_PAST);
  await check.stoppedBeforeItsEvidence;
  readOfA.open();
  await a;
  await check.finish();
  readOfB.open();
  await b;
  // Forge delivers the scan of B again.
  await taskRunner(site.deps, run("scan-b", "execution-b-2"));

  expect(site.verdictOfCaseT()).toBe("Verdict: Confirmed conflict");
  // B found the lease of A, waited for it until a minute after its start,
  // and reported that it did not sync. Its second delivery sent the changed document with the
  // number after the one that A sent, at the same clock.
  expect(statusesOf(site.graph)).toEqual([
    ["scan-b", "execution-b", "failure", "RETRYABLE_ERROR"],
    ["scan-a", "execution-a", "success", undefined],
    ["scan-b", "execution-b-2", "success", undefined],
  ]);
  expect(site.sequenceOfCaseT()).toBe(1797555602001);
});

// The second case of the review. The check of 01:00:00 has written its run. Run A starts at
// 01:00:01 and is held before it reads. Run B starts at 01:00:02 and reads before the evidence is
// stored. A reads after the check and sends first. In e461949 B then sent REVALIDATE with the
// greater number, and Teamwork Graph took it for the newer document.
test("a run that started later and read before the evidence of a check does not replace the verdict of after the check", async () => {
  const site = await connectedSiteWithTheSample();
  const readOfA = gate();
  const sendOfB = gate();

  site.at(ONE_O_CLOCK);
  const check = site.startCheckOfCaseT(ONE_O_CLOCK);
  await check.stoppedBeforeItsEvidence;
  site.at(ONE_SECOND_PAST);
  const a = taskRunner({ ...site.deps, findings: () => readOfA.pass().then(site.deps.findings) }, run("scan-a", "execution-a"));
  await readOfA.reached;
  site.at(TWO_SECONDS_PAST);
  const b = taskRunner(
    { ...withAClockOfItsOwn(site.deps, TWO_SECONDS_PAST), graph: { ...site.graph.port, setObjects: (request) => sendOfB.pass().then(() => site.graph.port.setObjects(request)) } },
    run("scan-b", "execution-b"),
  );
  await Promise.race([sendOfB.reached, b]);

  await check.finish();
  readOfA.open();
  await a;
  sendOfB.open();
  await b;
  // Forge delivers the scan of B again.
  await taskRunner(site.deps, run("scan-b", "execution-b-2"));

  expect(site.verdictOfCaseT()).toBe("Verdict: Confirmed conflict");
  // B found the lease of A, waited for it until a minute after its start,
  // and read nothing. Its second delivery read what A had read, and sent it with the number of
  // its own run.
  expect(statusesOf(site.graph)).toEqual([
    ["scan-b", "execution-b", "failure", "RETRYABLE_ERROR"],
    ["scan-a", "execution-a", "success", undefined],
    ["scan-b", "execution-b-2", "success", undefined],
  ]);
  expect(site.sequenceOfCaseT()).toBe(1797555602000);
});

// 1797552009000 and 1797552010000 in milliseconds.
const NINE_SECONDS_PAST_MIDNIGHT = "2026-12-18T00:00:09.000Z";
const TEN_SECONDS_PAST_MIDNIGHT = "2026-12-18T00:00:10.000Z";

const SentSchema = z.array(z.object({ id: z.string(), lastUpdatedAt: z.string() }));

// What development 5.0.0 (7a9eef4) stored after its first run, which sent these documents at this
// time: no record of a run, and for each document the digest of what it sent and its number, the
// greater of the time of the run and the last change of the document, in the shard of the
// document.
async function leaveWhatVersion5Stored(site: Site, sent: unknown, at: string): Promise<void> {
  await site.kv.delete(runSequenceKeyOf("connection-1"));
  const shards = new Map<string, Record<string, { digest: string; sequence: number }>>();
  for (const { id, lastUpdatedAt } of SentSchema.parse(sent)) {
    const key = shardKeyOfVersion5Of("connection-1", id);
    shards.set(key, { ...shards.get(key), [id]: { digest: `digest of ${id}`, sequence: Math.max(Date.parse(at), Date.parse(lastUpdatedAt)) } });
  }
  for (const [key, shard] of shards) {
    await site.kv.set(key, shard);
  }
}

// Review of 796b835, Minor 1 (new): the change from development 5.0.0 to a later version, as the
// reviewer reproduced it. The clock of the check is ahead of the clocks of the runs. The run of
// 5.0.0 read case-t between the run and the evidence of the check, and sent REVALIDATE with the
// time of the check, 1797552010000. The first run of the later version read CONFLICT with the same
// time and found no record of a run: in 796b835 it sent CONFLICT with the same number, and Teamwork
// Graph kept REVALIDATE until the run after it. That run counts up
// from the greatest number in the shards of 5.0.0.
test("the first run after development 5.0.0 replaces the document that 5.0.0 sent with the time of a check", async () => {
  const site = await connectedSiteWithTheSample();
  site.at(NINE_SECONDS_PAST_MIDNIGHT);
  const check = site.startCheckOfCaseT(TEN_SECONDS_PAST_MIDNIGHT);
  await check.stoppedBeforeItsEvidence;
  expect(await taskRunner(site.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  expect([site.verdictOfCaseT(), site.sequenceOfCaseT()]).toEqual(["Verdict: Revalidation required", 1797552010000]);
  await leaveWhatVersion5Stored(site, site.graph.requests.setObjects.flatMap((request) => request.objects), NINE_SECONDS_PAST_MIDNIGHT);
  await check.finish();

  expect(await taskRunner(site.deps, run("scan-2", "execution-2"))).toEqual({ success: true });

  expect(site.verdictOfCaseT()).toBe("Verdict: Confirmed conflict");
  expect(site.sequenceOfCaseT()).toBe(1797552010001);
});

// Review of 8bb186e, Minor 3 (new): the change from 5.0.0 to 5.2.0 and then to this version, as the
// reviewer reproduced it. The run of 5.2.0 had a clock that was behind: it sent its documents with
// 1797552005000, which Teamwork Graph did not take over those of 5.0.0, and stored that number in
// a record, without reading the shards. In 8bb186e the next run counted up from that record only,
// sent CONFLICT with the time of the check, 1797552010000, and Teamwork Graph kept REVALIDATE.
// A record without the mark has the shards read once more.
test("the first run after development 5.0.0 and then 5.2.0 replaces the document that 5.0.0 sent", async () => {
  const site = await connectedSiteWithTheSample();
  site.at(NINE_SECONDS_PAST_MIDNIGHT);
  const check = site.startCheckOfCaseT(TEN_SECONDS_PAST_MIDNIGHT);
  await check.stoppedBeforeItsEvidence;
  expect(await taskRunner(site.deps, run("scan-1", "execution-1"))).toEqual({ success: true });
  await leaveWhatVersion5Stored(site, site.graph.requests.setObjects.flatMap((request) => request.objects), NINE_SECONDS_PAST_MIDNIGHT);
  await site.kv.set(runSequenceKeyOf("connection-1"), { lastRunSequence: 1797552005000 });
  await check.finish();
  site.at("2026-12-18T00:00:07.000Z");

  expect(await taskRunner(site.deps, run("scan-3", "execution-3"))).toEqual({ success: true });

  expect(site.verdictOfCaseT()).toBe("Verdict: Confirmed conflict");
  expect(site.sequenceOfCaseT()).toBe(1797552010001);
});
