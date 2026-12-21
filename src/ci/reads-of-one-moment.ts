import type { KvLike } from "../adapters/kv-types";
import { KEYS } from "../app/repository";
import type { Assessment } from "../app/types";

// An answer's verdicts hold at one moment. A verdict is computed from the assessment's latest
// revision, its artifacts' evidence logs, the evidence records they list, and the specs these name.
// Each of these is written once under its own key. Nothing but a reset, which draws another
// generation, leaves a key behind. So another writer can only add a key. A read finds the latest
// revision, the end of a log, and a listed record that is not yet written where a key is missing.
// If each such key is still missing after the last read, everything that was read held at one
// moment.
type ReadsOfOneMoment = {
  kv: KvLike;
  // Forgets what was read before, because the call's own write is not another writer's change.
  begin: () => void;
  heldAtOneMoment: (assessment: Assessment) => Promise<boolean>;
};

// The method putEvidence lists the id in the artifact's log first and writes the record afterwards.
// So a listed record that a read found missing may still be written by another writer.
const RECORD_OF_EVIDENCE = new RegExp(`:${KEYS.evidence("")}[^:]+$`);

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
      // A check without a new revision adds evidence and leaves the assessment's revision as it is,
      // so the logs are read again too. A check of stable-order and then of release-order during
      // one read once gave a fail that the assessment never had.
      const records = [KEYS.assessment(assessment.id), ...assessment.mappings.map((mapping) => KEYS.evidenceLog(assessment.id, mapping.artifactName))];
      const ofTheInputs = [...missing].filter((key) => records.some((record) => key.includes(`:${record}:`)) || RECORD_OF_EVIDENCE.test(key));
      const now = await Promise.all(ofTheInputs.map((key) => inner.get(key)));
      return now.every((value) => value === undefined);
    },
  };
}
