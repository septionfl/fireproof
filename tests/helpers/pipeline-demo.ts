import { readFileSync } from "node:fs";

import { z } from "zod";

import type { KvLike } from "../../src/adapters/kv-types";

// The pipeline demo of examples/pipeline-demo, and what the tests of its gate change in it.

export const PIPELINE_DEMO: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/bundle.json", import.meta.url), "utf8"));
export const RELEASE_ORDER_FIXED: unknown = JSON.parse(readFileSync(new URL("../../examples/pipeline-demo/release-order.fixed.json", import.meta.url), "utf8"));

export const STABLE_ORDER_IN_CONFLICT = {
  resourceType: "MedicationRequest",
  id: "stable-order",
  status: "active",
  intent: "order",
  medicationCodeableConcept: { text: "Synthetic drug" },
  subject: { reference: "Patient/synthetic-1" },
};

export const DemoSchema = z.looseObject({
  artifacts: z.array(z.looseObject({ name: z.string(), revisions: z.array(z.unknown()) })),
  evidence: z.array(z.looseObject({ artifactName: z.string() })),
});

// The demo with release-order at another revision, and the seeds of the named artifacts only.
export function demoWith(change: { releaseOrder?: unknown; seedsOf: string[] }): unknown {
  const demo = DemoSchema.parse(PIPELINE_DEMO);
  return {
    ...demo,
    artifacts: demo.artifacts.map((artifact) => (artifact.name === "release-order" && change.releaseOrder !== undefined ? { ...artifact, revisions: [change.releaseOrder] } : artifact)),
    evidence: demo.evidence.filter((seed) => change.seedsOf.includes(seed.artifactName)),
  };
}

// A view reads the evidence logs of its artifacts at the same time. This holds the first read of
// the log of release-order until the log of stable-order has been read, and runs the writes of
// another request then: the view reads stable-order before them and release-order after them.
export function kvThatWritesBetweenTheEvidenceReads(inner: KvLike, assessmentId: string, meanwhile: () => Promise<void>): KvLike {
  let stableOrderRead: () => void = () => undefined;
  const stableOrderWasRead = new Promise<void>((resolve) => {
    stableOrderRead = resolve;
  });
  let held = false;
  return {
    async get(key) {
      if (!held && key.endsWith(`:log:evidence:${assessmentId}:release-order:head`)) {
        held = true;
        await stableOrderWasRead;
        await meanwhile();
      }
      const value = await inner.get(key);
      if (key.includes(`:log:evidence:${assessmentId}:stable-order:`) && !key.endsWith(":head")) {
        stableOrderRead();
      }
      return value;
    },
    set: (key, value, opts) => inner.set(key, value, opts),
    delete: (key) => inner.delete(key),
  };
}
