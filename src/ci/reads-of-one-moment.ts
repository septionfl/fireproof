import type { KvLike } from "../adapters/kv-types";
import { openKvsRepository } from "../adapters/kvs-repo";
import { getAssessmentView } from "../app/assessment";
import { KEYS, RepositoryError } from "../app/repository";
import type { Assessment, AssessmentView } from "../app/types";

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

// Only a reset draws a generation, and the gate never resets. A GET writes nothing at all
// (withoutWrites).
export class GateDoesNotWrite extends RepositoryError {
  constructor(key: string) {
    super(key, `The CI gate does not write ${key}.`);
    this.name = "GateDoesNotWrite";
  }
}

// The gate's storage enforces "no write", not the choice of methods it calls. The connector has the
// same storage (src/connector/read.ts), which is not exported, and its code is frozen.
function withoutWrites(kv: KvLike): KvLike {
  return {
    get: (key) => kv.get(key),
    set: (key) => Promise.reject(new GateDoesNotWrite(key)),
    delete: (key) => Promise.reject(new GateDoesNotWrite(key)),
  };
}

// A GET whose reads another writer changed reads again, twice at most, and then answers as a POST
// does. The release-gate tool chooses the newest assessment again as often.
export const MORE_READS_OF_A_CHANGED_ASSESSMENT = 2;

// An assessment's view from its last read, and whether what that read found held at one moment, or
// undefined when the assessment is not stored. It reads again while another writer changes what it
// read. It writes nothing. The CI gate, the release-gate tool and the page of an assessment read a
// view so. It is in this file because the resolver's handlers read it, and gate.ts imports them.
export async function viewOfTheLastRead(
  deps: { kv: KvLike; now: () => string },
  projectId: string,
  assessmentId: string,
): Promise<{ view: AssessmentView; heldAtOneMoment: boolean } | undefined> {
  const reads = readsOfOneMoment(withoutWrites(deps.kv));
  const repo = await openKvsRepository(reads.kv, projectId, () => {
    throw new GateDoesNotWrite(`v1:p:${projectId}:generation`);
  });
  for (let read = 0; ; read += 1) {
    reads.begin();
    // The verdict that the page shows now, not the recorded one.
    const view = await getAssessmentView({ repo, now: deps.now }, assessmentId);
    if (view === undefined) {
      return undefined;
    }
    if (await reads.heldAtOneMoment(view.assessment)) {
      // What was read belongs to the generation the call began in, and a reset during the reads
      // dropped it. That is a ConcurrencyError, which a GET answers with saved-at-the-same-time, as
      // a POST does.
      await repo.assertGenerationIsActive();
      return { view, heldAtOneMoment: true };
    }
    if (read === MORE_READS_OF_A_CHANGED_ASSESSMENT) {
      return { view, heldAtOneMoment: false };
    }
  }
}
