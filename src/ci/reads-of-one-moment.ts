import type { KvLike } from "../adapters/kv-types";
import { KEYS } from "../app/repository";
import type { Assessment } from "../app/types";

// G3 and plan 5.7: the verdicts of an answer hold at one moment. A verdict is
// computed from the latest revision of the assessment and from the evidence logs of its artifacts,
// with the specs and the evidence records that they name. Every one of these is written once under
// a key of its own, and nothing but a reset, which draws another generation, leaves a key behind.
// So another writer can only add a key, and a read finds the latest revision and the end of a log
// where a key is missing. When each such key is still missing after the last read, everything that
// was read held at one moment.
export type ReadsOfOneMoment = {
  kv: KvLike;
  // Forgets what was read before: a write of the call itself is no change of another writer.
  begin: () => void;
  heldAtOneMoment: (assessment: Assessment) => Promise<boolean>;
};

export function readsOfOneMoment(inner: KvLike): ReadsOfOneMoment {
  const missing = new Set<string>();
  return {
    kv: {
      async get(key) {
        const value = await inner.get(key);
        if (value === undefined) {
          missing.add(key);
        }
        return value;
      },
      set: (key, value, opts) => inner.set(key, value, opts),
      delete: (key) => inner.delete(key),
    },
    begin: () => {
      missing.clear();
    },
    heldAtOneMoment: async (assessment) => {
      // A check without a new revision adds evidence and leaves the revision of the assessment as
      // it is, so the logs are read again too (a check of stable-order and then of
      // release-order during one read gave a fail that the assessment never had).
      const records = [KEYS.assessment(assessment.id), ...assessment.mappings.map((mapping) => KEYS.evidenceLog(assessment.id, mapping.artifactName))];
      const ofTheInputs = [...missing].filter((key) => records.some((record) => key.includes(`:${record}:`)));
      const now = await Promise.all(ofTheInputs.map((key) => inner.get(key)));
      return now.every((value) => value === undefined);
    },
  };
}
