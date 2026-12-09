import fc from "fast-check";
import { expect, test } from "vitest";

import { constraintHash } from "../../src/engine/constraint";
import { reconcile } from "../../src/engine/reconcile";
import { relate } from "../../src/engine/relate";
import { normalizeSnapshot } from "../../src/engine/snapshot";
import type { Constraint, ElementConstraint, EvidenceOrigin, EvidenceView, MaxCard, Proven, ReconcileInput } from "../../src/engine/types";
import syntheticV1 from "../../src/sample/specs/synthetic/synthetic-v1.json";
import syntheticV2 from "../../src/sample/specs/synthetic/synthetic-v2.json";
import raw311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import raw610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { D1, D2, R311, R610 } from "../helpers/sample-constraints";

// One claim of a pair of specs: the target rule, the two hashes that bind a check to it, and
// the two hashes that a check against the source spec has.
type Claim = {
  constraint: ElementConstraint;
  targetSpecHash: string;
  targetConstraintHash: string;
  sourceSpecHash: string;
  sourceConstraintHash: string;
};

const REQUESTER: Claim = {
  constraint: R610,
  targetSpecHash: normalizeSnapshot(raw610).hash,
  targetConstraintHash: constraintHash(R610),
  sourceSpecHash: normalizeSnapshot(raw311).hash,
  sourceConstraintHash: constraintHash(R311),
};
const DOSAGE: Claim = {
  constraint: D2,
  targetSpecHash: normalizeSnapshot(syntheticV2).hash,
  targetConstraintHash: constraintHash(D2),
  sourceSpecHash: normalizeSnapshot(syntheticV1).hash,
  sourceConstraintHash: constraintHash(D1),
};

const CURRENT = "artifact-current";
const EARLIER = "artifact-earlier";

const RUNS = { numRuns: 500 };

// A small domain. Counts 0..3, valid intervals, an intent that is absent,
// plan or order, every origin, two artifact revisions and two spec hashes. The identity adds the constraint
// hash, so that has two values too.
const claim = fc.constantFrom(REQUESTER, DOSAGE);
const count = fc.integer({ min: 0, max: 3 });
const recordedIntent = fc.constantFrom("plan", "order");
const intent = fc.option(recordedIntent, { nil: undefined });
const origin = fc.constantFrom<EvidenceOrigin>("SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED");

function exactOf(provenCount: number, provenIntent: string | undefined): Proven {
  return provenIntent === undefined ? { kind: "EXACT", count: provenCount } : { kind: "EXACT", count: provenCount, intent: provenIntent };
}

function intervalOf(min: number, max: MaxCard, provenIntent: string | undefined): Proven {
  return provenIntent === undefined ? { kind: "INTERVAL", min, max } : { kind: "INTERVAL", min, max, intent: provenIntent };
}

function upTo(highest: number): fc.Arbitrary<number> {
  return fc.integer({ min: 0, max: highest });
}

function from(lowest: number): fc.Arbitrary<MaxCard> {
  return fc.oneof(fc.integer({ min: lowest, max: 3 }), fc.constant<MaxCard>("*"));
}

const exact = fc.tuple(count, intent).map(([provenCount, provenIntent]) => exactOf(provenCount, provenIntent));
const interval = fc
  .tuple(count, intent)
  .chain(([min, provenIntent]) => from(min).map((max) => intervalOf(min, max, provenIntent)));

// Only evidence that is trusted, complete and of the current revision reaches the later steps of
// reconcile, so three draws in four are that.
function mostly<Value>(usual: Value, other: Value): fc.Arbitrary<Value> {
  return fc.oneof({ weight: 3, arbitrary: fc.constant(usual) }, { weight: 1, arbitrary: fc.constant(other) });
}

type EvidenceFields = Omit<EvidenceView, "id">;

function evidenceFieldsOf(drawnClaim: Claim): fc.Arbitrary<EvidenceFields> {
  return fc.record({
    artifactHash: mostly(CURRENT, EARLIER),
    specHash: fc.constantFrom(drawnClaim.targetSpecHash, drawnClaim.sourceSpecHash),
    constraintHash: fc.constantFrom(drawnClaim.targetConstraintHash, drawnClaim.sourceConstraintHash),
    origin,
    proven: fc.oneof(exact, interval),
    trusted: mostly(true, false),
    complete: mostly(true, false),
  });
}

function withIds(entries: EvidenceFields[]): EvidenceView[] {
  return entries.map((entry, index) => ({ id: `e${String(index)}`, ...entry }));
}

function evidenceOf(drawnClaim: Claim): fc.Arbitrary<EvidenceView[]> {
  return fc.array(evidenceFieldsOf(drawnClaim), { maxLength: 4 }).map(withIds);
}

function inputOf(drawnClaim: Claim, evidence: EvidenceView[], constraint: Constraint = drawnClaim.constraint): ReconcileInput {
  return {
    constraint,
    targetSpecHash: drawnClaim.targetSpecHash,
    currentArtifactHash: CURRENT,
    applicability: { status: "APPLICABLE" },
    evidence,
  };
}

// What makes an entry a check that ContextGuard ran against the target rule on this revision.
function bindsToTarget(drawnClaim: Claim, entry: EvidenceFields): boolean {
  return (
    entry.origin === "SERVER_CHECK" &&
    entry.trusted &&
    entry.complete &&
    entry.artifactHash === CURRENT &&
    entry.specHash === drawnClaim.targetSpecHash &&
    entry.constraintHash === drawnClaim.targetConstraintHash
  );
}

function checkBoundTo(drawnClaim: Claim, proven: Proven): EvidenceFields {
  return {
    artifactHash: CURRENT,
    specHash: drawnClaim.targetSpecHash,
    constraintHash: drawnClaim.targetConstraintHash,
    origin: "SERVER_CHECK",
    proven,
    trusted: true,
    complete: true,
  };
}

// An exact count with an intent, so that the conditional rule of the requester claim can be read.
function boundCheckOf(drawnClaim: Claim): fc.Arbitrary<{ fields: EvidenceFields; count: number; intent: string }> {
  return fc.tuple(count, recordedIntent).map(([provenCount, provenIntent]) => ({
    fields: checkBoundTo(drawnClaim, exactOf(provenCount, provenIntent)),
    count: provenCount,
    intent: provenIntent,
  }));
}

const DECIDED_FROM_EVIDENCE = ["RETAINED", "VERIFIED", "CONFLICT"];

test("permutation invariance: the order of the evidence does not change the result", () => {
  const shuffledEvidence = claim.chain((drawnClaim) =>
    evidenceOf(drawnClaim).chain((evidence) =>
      fc.shuffledSubarray(evidence, { minLength: evidence.length }).map((shuffled) => ({ drawnClaim, evidence, shuffled })),
    ),
  );
  fc.assert(
    fc.property(shuffledEvidence, ({ drawnClaim, evidence, shuffled }) => {
      expect(reconcile(inputOf(drawnClaim, shuffled))).toStrictEqual(reconcile(inputOf(drawnClaim, evidence)));
    }),
    RUNS,
  );
});

// The copies are identical, with the id of the entry that they copy.
test("duplicate invariance: identical copies of evidence do not change the result", () => {
  const evidenceWithCopies = claim.chain((drawnClaim) =>
    evidenceOf(drawnClaim).chain((evidence) =>
      fc.subarray(evidence).map((copied) => ({ drawnClaim, evidence, copies: copied.map((entry) => structuredClone(entry)) })),
    ),
  );
  fc.assert(
    fc.property(evidenceWithCopies, ({ drawnClaim, evidence, copies }) => {
      expect(reconcile(inputOf(drawnClaim, [...evidence, ...copies]))).toStrictEqual(reconcile(inputOf(drawnClaim, evidence)));
    }),
    RUNS,
  );
});

test("contradiction safety: two trusted exact counts that differ on the current revision decide nothing", () => {
  const contradicting = claim.chain((drawnClaim) =>
    fc
      .tuple(
        fc.tuple(count, count).filter(([first, second]) => first !== second),
        fc.tuple(intent, intent),
        fc.tuple(evidenceFieldsOf(drawnClaim), evidenceFieldsOf(drawnClaim)),
        fc.array(evidenceFieldsOf(drawnClaim), { maxLength: 2 }),
      )
      .map(([counts, intents, [first, second], others]) => ({
        drawnClaim,
        evidence: withIds([
          { ...first, artifactHash: CURRENT, trusted: true, complete: true, proven: exactOf(counts[0], intents[0]) },
          { ...second, artifactHash: CURRENT, trusted: true, complete: true, proven: exactOf(counts[1], intents[1]) },
          ...others,
        ]),
      })),
  );
  fc.assert(
    fc.property(contradicting, ({ drawnClaim, evidence }) => {
      expect(DECIDED_FROM_EVIDENCE).not.toContain(reconcile(inputOf(drawnClaim, evidence)).verdict);
    }),
    RUNS,
  );
});

// With an applicable mapping, an unsupported rule always
// gives this verdict and this reason, which is more than never RETAINED and never VERIFIED.
test("unsupported safety: an unsupported constraint is never evaluated from evidence", () => {
  const unsupported = claim.chain((drawnClaim) =>
    fc
      .tuple(evidenceOf(drawnClaim), fc.constantFrom("NOT_IN_REGISTRY", "SLICED_ELEMENT", "UNRECOGNIZED_INVARIANT:us-core-21"))
      .map(([evidence, detail]) => ({ drawnClaim, evidence, detail })),
  );
  fc.assert(
    fc.property(unsupported, ({ drawnClaim, evidence, detail }) => {
      const constraint: Constraint = {
        kind: "UNSUPPORTED",
        profileCanonical: drawnClaim.constraint.profileCanonical,
        elementId: drawnClaim.constraint.elementId,
        detail,
      };
      expect(reconcile(inputOf(drawnClaim, evidence, constraint))).toMatchObject({ verdict: "UNKNOWN", reasonCode: "UNSUPPORTED_RULE" });
    }),
    RUNS,
  );
});

test("revision safety: evidence of another revision alone decides nothing", () => {
  const earlierEvidence = claim.chain((drawnClaim) =>
    evidenceOf(drawnClaim).map((evidence) => ({
      drawnClaim,
      evidence: evidence.map((entry) => ({ ...entry, artifactHash: EARLIER })),
    })),
  );
  fc.assert(
    fc.property(earlierEvidence, ({ drawnClaim, evidence }) => {
      expect(DECIDED_FROM_EVIDENCE).not.toContain(reconcile(inputOf(drawnClaim, evidence)).verdict);
    }),
    RUNS,
  );
});

// The added interval has the artifact, spec and constraint hashes of the server check, is
// trusted, and has the intent of the check or none.
test("precision monotonicity: a trusted interval around the count of a server check keeps VERIFIED and CONFLICT", () => {
  const checkWithInterval = claim.chain((drawnClaim) =>
    boundCheckOf(drawnClaim).chain((check) =>
      fc
        .tuple(upTo(check.count), from(check.count), fc.constantFrom(check.intent, undefined), origin, evidenceOf(drawnClaim))
        .map(([min, max, addedIntent, addedOrigin, others]) => ({
          drawnClaim,
          evidence: [{ id: "check", ...check.fields }, ...others],
          added: { id: "added", ...check.fields, origin: addedOrigin, proven: intervalOf(min, max, addedIntent) },
        })),
    ),
  );
  fc.assert(
    fc.property(checkWithInterval, ({ drawnClaim, evidence, added }) => {
      const before = reconcile(inputOf(drawnClaim, evidence));
      fc.pre(before.verdict === "VERIFIED" || before.verdict === "CONFLICT");
      expect(reconcile(inputOf(drawnClaim, [...evidence, added])).verdict).toBe(before.verdict);
    }),
    RUNS,
  );
});

test("provenance safety: evidence that is not trusted decides nothing", () => {
  const untrustedEvidence = claim.chain((drawnClaim) =>
    evidenceOf(drawnClaim).map((evidence) => ({ drawnClaim, evidence: evidence.map((entry) => ({ ...entry, trusted: false })) })),
  );
  fc.assert(
    fc.property(untrustedEvidence, ({ drawnClaim, evidence }) => {
      expect(DECIDED_FROM_EVIDENCE).not.toContain(reconcile(inputOf(drawnClaim, evidence)).verdict);
    }),
    RUNS,
  );
});

// VERIFIED and CONFLICT come only from a server check that
// ContextGuard ran on this revision against the target spec and the target constraint. The two
// tests are the two directions of that rule.
test("target binding: without a current server check bound to the target, nothing is VERIFIED or CONFLICT", () => {
  const unboundEvidence = claim.chain((drawnClaim) =>
    fc
      .array(evidenceFieldsOf(drawnClaim).filter((entry) => !bindsToTarget(drawnClaim, entry)), { maxLength: 4 })
      .map((entries) => ({ drawnClaim, evidence: withIds(entries) })),
  );
  fc.assert(
    fc.property(unboundEvidence, ({ drawnClaim, evidence }) => {
      expect(["VERIFIED", "CONFLICT"]).not.toContain(reconcile(inputOf(drawnClaim, evidence)).verdict);
    }),
    RUNS,
  );
});

// An exact count never overlaps a rule (tests/engine/relate.property.test.ts), so it entails the
// rule or is disjoint from it. This also shows that the monotonicity property above has cases.
test("target binding: a current server check bound to the target is VERIFIED when it entails the rule and CONFLICT when not", () => {
  const boundCheck = claim.chain((drawnClaim) => boundCheckOf(drawnClaim).map((check) => ({ drawnClaim, check })));
  fc.assert(
    fc.property(boundCheck, ({ drawnClaim, check }) => {
      const entails = relate(check.fields.proven, drawnClaim.constraint) === "ENTAILS";
      expect(reconcile(inputOf(drawnClaim, [{ id: "check", ...check.fields }]))).toStrictEqual({
        verdict: entails ? "VERIFIED" : "CONFLICT",
        reasonCode: entails ? "CURRENT_CHECK_PASSED" : "CURRENT_CHECK_FAILED",
        evidenceIds: ["check"],
        basis: "SERVER_CHECK",
      });
    }),
    RUNS,
  );
});

// A bound check that takes its intent or its count from another entry is not the run that
// decides. The bound check of this property has any observation: an exact count or an interval,
// with an intent or without one.
test("target binding: VERIFIED and CONFLICT have a bound check that gives that relation alone", () => {
  const evidenceWithBoundCheck = claim.chain((drawnClaim) =>
    fc
      .tuple(fc.oneof(exact, interval), fc.array(evidenceFieldsOf(drawnClaim), { maxLength: 3 }))
      .map(([proven, others]) => ({ drawnClaim, evidence: withIds([checkBoundTo(drawnClaim, proven), ...others]) })),
  );
  fc.assert(
    fc.property(evidenceWithBoundCheck, ({ drawnClaim, evidence }) => {
      const { verdict } = reconcile(inputOf(drawnClaim, evidence));
      fc.pre(verdict === "VERIFIED" || verdict === "CONFLICT");
      const relationsOfBoundChecks = evidence
        .filter((entry) => bindsToTarget(drawnClaim, entry))
        .map((entry) => relate(entry.proven, drawnClaim.constraint));
      expect(relationsOfBoundChecks).toContain(verdict === "VERIFIED" ? "ENTAILS" : "DISJOINT");
    }),
    RUNS,
  );
});
