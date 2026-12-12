import { describe, expect, test } from "vitest";

import {
  ConcurrencyError,
  ImmutableRecordError,
  LimitError,
  RepositoryError,
  UnstorableValueError,
  type Repository,
} from "../../src/app/repository";
import type { CheckRun, EvidenceProvenance, EvidenceRecord, Remediation } from "../../src/app/types";
import type { Change, EvidenceOrigin, Proven } from "../../src/engine/types";
import {
  ELEMENT,
  PROFILE,
  artifactRevision,
  assessment,
  checkRun,
  evidenceRecord,
  finding,
  historyEntry,
  recorded,
  specSnapshot,
} from "../helpers/app-records";

// The two messages of a LimitError.
const LIMIT_REACHED = "Limit reached. Reset demo data to continue.";

async function rejectionOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("the call was not refused");
    },
    (reason: unknown) => reason,
  );
}

async function expectLimitReached(attempt: Promise<unknown>): Promise<void> {
  const rejection = await rejectionOf(attempt);
  expect(rejection).toBeInstanceOf(LimitError);
  expect(rejection).toHaveProperty("message", LIMIT_REACHED);
}

const PROVENANCES: EvidenceProvenance[] = [
  { origin: "SERVER_CHECK" },
  { origin: "ADMIN_ATTESTED", approvedBy: "synthetic-account-2", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
  { origin: "SIMULATED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
];

const OBSERVATIONS: Proven[] = [
  { kind: "EXACT", count: 0 },
  { kind: "EXACT", count: 1, intent: "plan" },
  { kind: "INTERVAL", min: 1, max: "*" },
  { kind: "INTERVAL", min: 0, max: 1, intent: "order" },
  { kind: "INVALID_SHAPE", detail: "UNSUPPORTED_REFERENCE_FORM" },
];

// CREATED has createdAt.
const REMEDIATIONS: { name: string; remediation: Remediation | undefined }[] = [
  { name: "no remediation", remediation: undefined },
  {
    name: "a remediation that is being created",
    remediation: {
      state: "PENDING_CREATE",
      correlationKey: "000000000000",
      startedAt: "2026-12-10T01:05:00.000Z",
      forArtifactHash: "artifact-1",
    },
  },
  {
    name: "a remediation with an uncertain outcome",
    remediation: {
      state: "UNCERTAIN",
      correlationKey: "000000000000",
      since: "2026-12-10T01:05:30.000Z",
      retryNotBefore: "2026-12-10T01:06:30.000Z",
      forArtifactHash: "artifact-1",
    },
  },
  {
    name: "a created remediation",
    remediation: {
      state: "CREATED",
      correlationKey: "000000000000",
      issueId: "10001",
      issueKey: "SYN-1",
      createdAt: "2026-12-10T01:05:10.000Z",
      forArtifactHash: "artifact-1",
    },
  },
];

const EVERY_CHANGE: Change[] = [
  { type: "CARDINALITY_CHANGED", elementId: ELEMENT, from: { min: 0, max: "*" }, to: { min: 1, max: 1 }, direction: "TIGHTENED" },
  { type: "CARDINALITY_CHANGED", elementId: ELEMENT, from: { min: 1, max: 1 }, to: { min: 0, max: 1 }, direction: "RELAXED" },
  { type: "ELEMENT_ADDED", elementId: "MedicationRequest.synthetic-added" },
  { type: "ELEMENT_REMOVED", elementId: "MedicationRequest.synthetic-removed" },
  { type: "INVARIANT_ADDED", key: "cg-1", elementId: "MedicationRequest", supported: true },
  { type: "INVARIANT_REMOVED", key: "cg-2", elementId: "MedicationRequest", supported: false },
  { type: "INVARIANT_CHANGED", key: "cg-3", elementId: "MedicationRequest", supported: false },
  { type: "CONDITION_CHANGED", elementId: ELEMENT, from: [], to: ["cg-1"] },
  { type: "UNSUPPORTED_FIELD_CHANGED", elementId: ELEMENT },
];

// The origin of the evidence that a verdict rests on, or null.
const BASES: (EvidenceOrigin | null)[] = ["SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED", null];

// The five results of relate().
const CHECK_RESULTS: CheckRun["result"][] = ["ENTAILS", "DISJOINT", "OVERLAPS", "INVALID_SHAPE", "UNDETERMINED_INTENT"];

// A put refuses a record that could not be read back as it is given. Each row is a
// record that structuredClone keeps and JSON does not, or that the schema of its kind does not take.
const EVIDENCE_WITH_A_FIELD_TOO_MANY = { ...evidenceRecord("e_1"), trusted: true };
const ASSESSMENT_WITH_A_FIELD_TOO_MANY = { ...assessment("a_1"), trusted: true };
const FINDING_WITH_A_FIELD_TOO_MANY = { ...finding("f_1"), trusted: true };
const CHECK_RUN_WITH_A_FIELD_TOO_MANY = { ...checkRun("2026-12-10T01:00:00.000Z"), trusted: true };

const NOT_STORABLE: { name: string; put: (repo: Repository) => Promise<unknown> }[] = [
  {
    name: "a spec with a cardinality that is not finite",
    put: (repo) =>
      repo.putSpec(
        specSnapshot("spec-1", {
          elements: [{ id: ELEMENT, min: 0, max: Number.POSITIVE_INFINITY, types: [], condition: [], sliced: false, otherHash: "other" }],
        }),
      ),
  },
  // The schema that reads a spec is the one that a put checks with.
  {
    name: "a spec with an element whose min is greater than its max",
    put: (repo) =>
      repo.putSpec(
        specSnapshot("spec-1", { elements: [{ id: ELEMENT, min: 2, max: 1, types: [], condition: [], sliced: false, otherHash: "other" }] }),
      ),
  },
  { name: "an artifact whose resource is undefined", put: (repo) => repo.putArtifact({ hash: "artifact-1", resource: undefined }) },
  {
    name: "an artifact whose resource holds NaN",
    put: (repo) => repo.putArtifact({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", extension: [{ valueDecimal: Number.NaN }] } }),
  },
  {
    name: "an artifact whose resource holds -Infinity",
    put: (repo) =>
      repo.putArtifact({ hash: "artifact-1", resource: { resourceType: "MedicationRequest", extension: [{ valueDecimal: Number.NEGATIVE_INFINITY }] } }),
  },
  { name: "evidence whose count is NaN", put: (repo) => repo.putEvidence(evidenceRecord("e_1", { proven: { kind: "EXACT", count: Number.NaN } })) },
  { name: "evidence with a field that evidence does not have", put: (repo) => repo.putEvidence(EVIDENCE_WITH_A_FIELD_TOO_MANY) },
  {
    name: "an assessment with a field that an assessment does not have",
    put: (repo) => repo.putAssessment(ASSESSMENT_WITH_A_FIELD_TOO_MANY, null),
  },
  { name: "a finding with a field that a finding does not have", put: (repo) => repo.putFinding(FINDING_WITH_A_FIELD_TOO_MANY, null) },
  {
    name: "a check run with a field that a check run does not have",
    put: (repo) => repo.appendCheckRun("f_1", CHECK_RUN_WITH_A_FIELD_TOO_MANY),
  },
  // A stored time has the form that toISOString writes: UTC, with exactly three digits of
  // milliseconds. Each row has one time in another form.
  {
    name: "evidence whose createdAt has microseconds",
    put: (repo) => repo.putEvidence(evidenceRecord("e_1", { createdAt: "2026-12-10T01:00:00.000001Z" })),
  },
  {
    name: "evidence of a run whose time has no milliseconds",
    put: (repo) =>
      repo.putEvidence(
        evidenceRecord("e_1", { provenance: { origin: "SIMULATED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00Z" } }),
      ),
  },
  {
    name: "evidence of an attested run whose time has a zone",
    put: (repo) =>
      repo.putEvidence(
        evidenceRecord("e_1", {
          provenance: { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T07:00:00.000+07:00" },
        }),
      ),
  },
  { name: "an assessment whose createdAt is a date", put: (repo) => repo.putAssessment(assessment("a_1", { createdAt: "2026-12-10" }), null) },
  {
    name: "a finding whose history has a time without milliseconds",
    put: (repo) => repo.putFinding(finding("f_1", { history: [historyEntry("2026-12-10T01:00:00Z")] }), null),
  },
  {
    name: "a finding whose work item was created at a time with microseconds",
    put: (repo) =>
      repo.putFinding(
        finding("f_1", {
          remediation: {
            state: "CREATED",
            correlationKey: "000000000000",
            issueId: "10001",
            issueKey: "SYN-1",
            createdAt: "2026-12-10T01:05:00.000001Z",
            forArtifactHash: "artifact-1",
          },
        }),
        null,
      ),
  },
  {
    name: "a finding whose work item is being created since a time on a day that does not exist",
    put: (repo) =>
      repo.putFinding(
        finding("f_1", {
          remediation: { state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: "2026-02-30T01:05:00.000Z", forArtifactHash: "artifact-1" },
        }),
        null,
      ),
  },
  {
    name: "a finding whose uncertain work item has a time with a zone",
    put: (repo) =>
      repo.putFinding(
        finding("f_1", {
          remediation: {
            state: "UNCERTAIN",
            correlationKey: "000000000000",
            since: "2026-12-10T08:05:30.000+07:00",
            retryNotBefore: "2026-12-10T01:06:30.000Z",
            forArtifactHash: "artifact-1",
          },
        }),
        null,
      ),
  },
  {
    name: "a finding whose uncertain work item may be tried again at a time without seconds",
    put: (repo) =>
      repo.putFinding(
        finding("f_1", {
          remediation: {
            state: "UNCERTAIN",
            correlationKey: "000000000000",
            since: "2026-12-10T01:05:30.000Z",
            retryNotBefore: "2026-12-10T01:06Z",
            forArtifactHash: "artifact-1",
          },
        }),
        null,
      ),
  },
  { name: "a check run at a time with microseconds", put: (repo) => repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000001Z")) },
  // The day on which a spec was accessed is a calendar date.
  {
    name: "an assessment whose spec was accessed at an instant, not on a date",
    put: (repo) =>
      repo.putAssessment(
        assessment("a_1", {
          specPairs: [
            {
              profileCanonical: PROFILE,
              sourceHash: "spec-source",
              targetHash: "spec-target",
              label: "CUSTOM",
              sourceProvenance: { sourceUrl: "https://example.org/synthetic/source.json", accessedAt: "2026-12-09T00:00:00.000Z" },
              targetProvenance: { sourceUrl: "https://example.org/synthetic/target.json" },
            },
          ],
        }),
        null,
      ),
  },
];

// An error of a repository names the record or the list that it is about in key, by
// the name that the KVS repository stores it under within a generation. Each row leads a
// repository to one error.
type RepositoryErrorClass = abstract new (...args: never[]) => RepositoryError;

const ERRORS_WITH_THEIR_KEY: { name: string; error: RepositoryErrorClass; key: string; refused: (repo: Repository) => Promise<unknown> }[] = [
  {
    name: "a writer of a finding that is behind",
    error: ConcurrencyError,
    key: "finding:f_1",
    refused: async (repo) => {
      await repo.putFinding(finding("f_1"), null);
      return repo.putFinding(finding("f_1"), 3);
    },
  },
  {
    name: "an assessment that is created twice",
    error: ConcurrencyError,
    key: "assessment:a_1",
    refused: async (repo) => {
      await repo.putAssessment(assessment("a_1"), null);
      return repo.putAssessment(assessment("a_1"), null);
    },
  },
  {
    name: "a spec hash with other content",
    error: ImmutableRecordError,
    key: "spec:spec-1",
    refused: async (repo) => {
      await repo.putSpec(specSnapshot("spec-1"));
      return repo.putSpec(specSnapshot("spec-1", { version: "2.0.0" }));
    },
  },
  {
    name: "an artifact hash with other content",
    error: ImmutableRecordError,
    key: "artifact:artifact-1",
    refused: async (repo) => {
      await repo.putArtifact(artifactRevision("artifact-1"));
      return repo.putArtifact(artifactRevision("artifact-1", "Synthetic: twice daily"));
    },
  },
  {
    name: "an evidence id with another observation",
    error: ImmutableRecordError,
    key: "evidence:e_1",
    refused: async (repo) => {
      await repo.putEvidence(evidenceRecord("e_1"));
      return repo.putEvidence(evidenceRecord("e_1", { proven: { kind: "EXACT", count: 0, intent: "order" } }));
    },
  },
  {
    name: "a finding that is moved to another assessment",
    error: ImmutableRecordError,
    key: "finding:f_1",
    refused: async (repo) => {
      const created = await repo.putFinding(finding("f_1"), null);
      return repo.putFinding({ ...created, assessmentId: "a_2" }, 1);
    },
  },
  {
    name: "the eleventh assessment",
    error: LimitError,
    key: "log:assessments",
    refused: async (repo) => {
      for (let count = 1; count <= 10; count += 1) {
        await repo.putAssessment(assessment(`a_${String(count)}`), null);
      }
      return repo.putAssessment(assessment("a_11"), null);
    },
  },
  {
    name: "the twenty-sixth evidence record of an artifact",
    error: LimitError,
    key: "log:evidence:a_1:order-d",
    refused: async (repo) => {
      for (let count = 1; count <= 25; count += 1) {
        await repo.putEvidence(evidenceRecord(`e_${String(count)}`));
      }
      return repo.putEvidence(evidenceRecord("e_26"));
    },
  },
  {
    name: "the fifty-first finding of an assessment",
    error: LimitError,
    key: "log:findings:a_1",
    refused: async (repo) => {
      for (let count = 1; count <= 50; count += 1) {
        await repo.putFinding(finding(`f_${String(count)}`), null);
      }
      return repo.putFinding(finding("f_51"), null);
    },
  },
  {
    name: "a finding with 201 history entries",
    error: LimitError,
    key: "finding:f_1",
    refused: (repo) =>
      repo.putFinding(
        finding("f_1", {
          history: Array.from({ length: 201 }, (_, index) => historyEntry(`2026-12-10T01:00:00.${String(index).padStart(3, "0")}Z`)),
        }),
        null,
      ),
  },
  {
    name: "the 301st revision of a finding",
    error: LimitError,
    key: "finding:f_1",
    refused: async (repo) => {
      let latest = await repo.putFinding(finding("f_1"), null);
      for (let revision = 1; revision < 300; revision += 1) {
        latest = await repo.putFinding(latest, revision);
      }
      return repo.putFinding(latest, 300);
    },
  },
  {
    name: "the 201st check run of a finding",
    error: LimitError,
    key: "checkruns:f_1",
    refused: async (repo) => {
      for (let count = 1; count <= 200; count += 1) {
        await repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
      }
      return repo.appendCheckRun("f_1", checkRun("2026-12-10T02:00:00.000Z"));
    },
  },
  {
    name: "a spec that cannot be stored",
    error: UnstorableValueError,
    key: "spec:spec-1",
    refused: (repo) =>
      repo.putSpec(specSnapshot("spec-1", { elements: [{ id: ELEMENT, min: 2, max: 1, types: [], condition: [], sliced: false, otherHash: "other" }] })),
  },
  {
    name: "an artifact that cannot be stored",
    error: UnstorableValueError,
    key: "artifact:artifact-1",
    refused: (repo) => repo.putArtifact({ hash: "artifact-1", resource: undefined }),
  },
  {
    name: "evidence that cannot be stored",
    error: UnstorableValueError,
    key: "evidence:e_1",
    refused: (repo) => repo.putEvidence(EVIDENCE_WITH_A_FIELD_TOO_MANY),
  },
  {
    name: "an assessment that cannot be stored",
    error: UnstorableValueError,
    key: "assessment:a_1",
    refused: (repo) => repo.putAssessment(ASSESSMENT_WITH_A_FIELD_TOO_MANY, null),
  },
  {
    name: "a finding that cannot be stored",
    error: UnstorableValueError,
    key: "finding:f_1",
    refused: (repo) => repo.putFinding(FINDING_WITH_A_FIELD_TOO_MANY, null),
  },
  {
    name: "a check run that cannot be stored",
    error: UnstorableValueError,
    key: "checkruns:f_1",
    refused: (repo) => repo.appendCheckRun("f_1", CHECK_RUN_WITH_A_FIELD_TOO_MANY),
  },
];

async function expectNothingStored(repo: Repository): Promise<void> {
  expect(await repo.getSpec("spec-1")).toBeUndefined();
  expect(await repo.getArtifact("artifact-1")).toBeUndefined();
  expect(await repo.getAssessment("a_1")).toBeUndefined();
  expect(await repo.getFinding("f_1")).toBeUndefined();
  expect(await repo.listAssessments()).toEqual([]);
  expect(await repo.listFindings("a_1")).toEqual([]);
  expect(await repo.listEvidence("a_1", "order-d")).toEqual([]);
  expect(await repo.listCheckRuns("f_1")).toEqual([]);
}

// Every implementation of Repository
// has to pass these tests.
export function repositoryContract(name: string, makeRepository: () => Promise<Repository>): void {
  describe(name, () => {
    test("what was never stored is not there", async () => {
      await expectNothingStored(await makeRepository());
    });

    test("a spec that is put twice with the same content is stored once", async () => {
      const repo = await makeRepository();
      await repo.putSpec(specSnapshot("spec-1"));
      await expect(repo.putSpec(specSnapshot("spec-1"))).resolves.toBeUndefined();
      expect(await repo.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
    });

    test("an artifact that is put twice with the same content is stored once", async () => {
      const repo = await makeRepository();
      await repo.putArtifact(artifactRevision("artifact-1"));
      await expect(repo.putArtifact(artifactRevision("artifact-1"))).resolves.toBeUndefined();
      expect(await repo.getArtifact("artifact-1")).toEqual(artifactRevision("artifact-1"));
    });

    // key table: a hash that is stored is compared, and other content is refused.
    test("a spec hash that is stored does not take other content", async () => {
      const repo = await makeRepository();
      await repo.putSpec(specSnapshot("spec-1"));
      await expect(repo.putSpec(specSnapshot("spec-1", { version: "2.0.0" }))).rejects.toBeInstanceOf(ImmutableRecordError);
      expect(await repo.getSpec("spec-1")).toEqual(specSnapshot("spec-1"));
    });

    test("an artifact hash that is stored does not take other content", async () => {
      const repo = await makeRepository();
      await repo.putArtifact(artifactRevision("artifact-1"));
      await expect(repo.putArtifact(artifactRevision("artifact-1", "Synthetic: twice daily"))).rejects.toBeInstanceOf(
        ImmutableRecordError,
      );
      expect(await repo.getArtifact("artifact-1")).toEqual(artifactRevision("artifact-1"));
    });

    // IMP-07: the time and the actor of a write are not part of what an evidence record is.
    test("evidence with a stored id and another createdAt gives the first record", async () => {
      const repo = await makeRepository();
      const first = evidenceRecord("e_1", { createdAt: "2026-12-10T01:00:00.000Z", createdBy: "synthetic-account-1" });
      const again = evidenceRecord("e_1", { createdAt: "2026-12-10T02:00:00.000Z", createdBy: "synthetic-account-2" });
      expect(await repo.putEvidence(first)).toEqual(first);
      expect(await repo.putEvidence(again)).toEqual(first);
      expect(await repo.listEvidence("a_1", "order-d")).toEqual([first]);
    });

    test.each<{ field: string; changed: Partial<EvidenceRecord> }>([
      { field: "proven", changed: { proven: { kind: "EXACT", count: 0, intent: "order" } } },
      { field: "artifactHash", changed: { artifactHash: "artifact-2" } },
      { field: "specHash", changed: { specHash: "spec-source" } },
      { field: "constraintHash", changed: { constraintHash: "constraint-2" } },
      { field: "evaluator", changed: { evaluator: { name: "contextguard-targeted-check", version: "0.9.0" } } },
      { field: "provenance", changed: { provenance: { origin: "SIMULATED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" } } },
      { field: "elementId", changed: { elementId: "MedicationRequest.dosageInstruction" } },
    ])("evidence with a stored id and another $field is refused", async ({ changed }) => {
      const repo = await makeRepository();
      await repo.putEvidence(evidenceRecord("e_1"));
      await expect(repo.putEvidence(evidenceRecord("e_1", changed))).rejects.toBeInstanceOf(ImmutableRecordError);
      expect(await repo.listEvidence("a_1", "order-d")).toEqual([evidenceRecord("e_1")]);
    });

    test("listEvidence gives the evidence of one artifact in one assessment, in the order it was put", async () => {
      const repo = await makeRepository();
      await repo.putEvidence(evidenceRecord("e_c"));
      await repo.putEvidence(evidenceRecord("e_other-artifact", { artifactName: "plan-a" }));
      await repo.putEvidence(evidenceRecord("e_other-assessment", { assessmentId: "a_2" }));
      await repo.putEvidence(evidenceRecord("e_a"));
      await repo.putEvidence(evidenceRecord("e_b"));
      expect((await repo.listEvidence("a_1", "order-d")).map((record) => record.id)).toEqual(["e_c", "e_a", "e_b"]);
      expect((await repo.listEvidence("a_1", "plan-a")).map((record) => record.id)).toEqual(["e_other-artifact"]);
      expect((await repo.listEvidence("a_2", "order-d")).map((record) => record.id)).toEqual(["e_other-assessment"]);
      expect(await repo.listEvidence("a_2", "plan-a")).toEqual([]);
    });

    test("evidence of every provenance and every observation is read back as it was put", async () => {
      const repo = await makeRepository();
      const records = [
        ...PROVENANCES.map((provenance, index) => evidenceRecord(`e_provenance-${String(index)}`, { provenance })),
        ...OBSERVATIONS.map((proven, index) => evidenceRecord(`e_observation-${String(index)}`, { proven })),
      ];
      for (const record of records) {
        await repo.putEvidence(record);
      }
      expect(await repo.listEvidence("a_1", "order-d")).toEqual(records);
    });

    test("a finding goes from no revision to 1 and to 2, and a writer that is behind is refused", async () => {
      const repo = await makeRepository();
      const created = await repo.putFinding(finding("f_1"), null);
      expect(created).toEqual({ ...finding("f_1"), revision: 1 });

      const verified = { ...created, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) };
      const updated = await repo.putFinding(verified, 1);
      expect(updated).toEqual({ ...verified, revision: 2 });
      expect(await repo.getFinding("f_1")).toEqual(updated);

      await expect(repo.putFinding(created, 1)).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(repo.putFinding(created, 3)).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(repo.putFinding(finding("f_1"), null)).rejects.toBeInstanceOf(ConcurrencyError);
      expect(await repo.getFinding("f_1")).toEqual(updated);
    });

    test("an assessment goes from no revision to 1 and to 2, and a writer that is behind is refused", async () => {
      const repo = await makeRepository();
      const created = await repo.putAssessment(assessment("a_1"), null);
      expect(created).toEqual({ ...assessment("a_1"), revision: 1 });

      const renamed = { ...created, name: "Synthetic migration (second run)" };
      const updated = await repo.putAssessment(renamed, 1);
      expect(updated).toEqual({ ...renamed, revision: 2 });
      expect(await repo.getAssessment("a_1")).toEqual(updated);

      await expect(repo.putAssessment(created, 1)).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(repo.putAssessment(created, 3)).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(repo.putAssessment(assessment("a_1"), null)).rejects.toBeInstanceOf(ConcurrencyError);
      expect(await repo.getAssessment("a_1")).toEqual(updated);
    });

    test("a record that does not exist cannot be updated", async () => {
      const repo = await makeRepository();
      await expect(repo.putFinding(finding("f_1"), 1)).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(repo.putAssessment(assessment("a_1"), 1)).rejects.toBeInstanceOf(ConcurrencyError);
      expect(await repo.getFinding("f_1")).toBeUndefined();
      expect(await repo.listAssessments()).toEqual([]);
    });

    test.each(REMEDIATIONS)("a finding with $name is read back as it was put", async ({ remediation }) => {
      const repo = await makeRepository();
      const history = [
        historyEntry("2026-12-10T01:00:00.000Z"),
        historyEntry("2026-12-10T01:10:00.000Z", {
          trigger: "CHECK",
          from: "REVALIDATE",
          verdict: "VERIFIED",
          reasonCode: "CURRENT_CHECK_PASSED",
        }),
        historyEntry("2026-12-10T01:20:00.000Z", {
          trigger: "REASSESS",
          from: "VERIFIED",
          verdict: "UNKNOWN",
          reasonCode: "UNSUPPORTED_RULE",
          basis: null,
          evidenceIds: [],
        }),
      ];
      const put = remediation === undefined ? finding("f_1", { history }) : finding("f_1", { history, remediation });
      await repo.putFinding(put, null);
      expect(await repo.getFinding("f_1")).toEqual({ ...put, revision: 1 });
    });

    test.each(BASES)("a finding whose verdict has the basis %s is read back as it was put", async (basis) => {
      const repo = await makeRepository();
      const put = finding("f_1", { recorded: recorded({ basis }), history: [historyEntry("2026-12-10T01:00:00.000Z", { basis })] });
      await repo.putFinding(put, null);
      expect(await repo.getFinding("f_1")).toEqual({ ...put, revision: 1 });
    });

    // Each spec pair keeps where its two definitions came from.
    test("an assessment with every kind of change, label and applicability is read back as it was put", async () => {
      const repo = await makeRepository();
      const bundled = assessment("a_1", {
        origin: "BUNDLED",
        specPairs: [
          {
            profileCanonical: "https://example.org/fhir/StructureDefinition/synthetic-published",
            sourceHash: "spec-source",
            targetHash: "spec-target",
            label: "PUBLISHED",
            sourceProvenance: { sourceUrl: "https://example.org/synthetic/source.json", accessedAt: "2026-12-09" },
            targetProvenance: { sourceUrl: "https://example.org/synthetic/target.json", accessedAt: "2026-12-09" },
          },
          {
            profileCanonical: "https://example.org/fhir/StructureDefinition/synthetic-tightening",
            sourceHash: "spec-source-2",
            targetHash: "spec-target-2",
            label: "SYNTHETIC",
            sourceProvenance: { sourceUrl: "https://example.org/synthetic/v1.json" },
            targetProvenance: { sourceUrl: "https://example.org/synthetic/v2.json" },
          },
        ],
        changes: [{ profileCanonical: "https://example.org/fhir/StructureDefinition/synthetic-published", changes: EVERY_CHANGE }],
        mappings: [
          {
            artifactName: "order-d",
            artifactHash: "artifact-1",
            profileCanonical: PROFILE,
            elementId: ELEMENT,
            applicability: "APPLICABLE",
            findingId: "f_1",
          },
          {
            artifactName: "integration-f",
            artifactHash: "artifact-2",
            profileCanonical: PROFILE,
            elementId: ELEMENT,
            applicability: "UNRESOLVED",
            findingId: "f_2",
          },
        ],
      });
      await repo.putAssessment(bundled, null);
      expect(await repo.getAssessment("a_1")).toEqual({ ...bundled, revision: 1 });
    });

    test("listAssessments gives the latest revision of each assessment, in the order they were created", async () => {
      const repo = await makeRepository();
      const second = await repo.putAssessment(assessment("a_b"), null);
      const first = await repo.putAssessment(assessment("a_a"), null);
      const secondRenamed = await repo.putAssessment({ ...second, name: "Synthetic migration (renamed)" }, 1);
      expect(await repo.listAssessments()).toEqual([secondRenamed, first]);
    });

    test("listFindings gives the latest revision of the findings of one assessment, in the order they were created", async () => {
      const repo = await makeRepository();
      const second = await repo.putFinding(finding("f_b"), null);
      const first = await repo.putFinding(finding("f_a"), null);
      const elsewhere = await repo.putFinding(finding("f_c", { assessmentId: "a_2" }), null);
      const secondVerified = await repo.putFinding(
        { ...second, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) },
        1,
      );
      expect(await repo.listFindings("a_1")).toEqual([secondVerified, first]);
      expect(await repo.listFindings("a_2")).toEqual([elsewhere]);
    });

    // Every run of a check is kept, also when two runs are equal in every field.
    test("check runs are kept per finding in the order they were appended, equal runs included", async () => {
      const repo = await makeRepository();
      const passed = checkRun("2026-12-10T01:00:00.000Z");
      const failed = checkRun("2026-12-10T01:10:00.000Z", { result: "DISJOINT", evidenceId: "e_2", artifactHash: "artifact-2" });
      await repo.appendCheckRun("f_1", passed);
      await repo.appendCheckRun("f_1", failed);
      await repo.appendCheckRun("f_2", checkRun("2026-12-10T01:05:00.000Z"));
      await repo.appendCheckRun("f_1", passed);
      expect(await repo.listCheckRuns("f_1")).toEqual([passed, failed, passed]);
      expect(await repo.listCheckRuns("f_2")).toEqual([checkRun("2026-12-10T01:05:00.000Z")]);
    });

    test.each(CHECK_RESULTS)("a check run with the result %s is read back as it was appended", async (result) => {
      const repo = await makeRepository();
      await repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z", { result }));
      expect(await repo.listCheckRuns("f_1")).toEqual([checkRun("2026-12-10T01:00:00.000Z", { result })]);
    });

    test("of two writers of the same next revision, one wins and the other gets a ConcurrencyError", async () => {
      const repo = await makeRepository();
      const created = await repo.putFinding(finding("f_1"), null);
      const outcomes = await Promise.allSettled([
        repo.putFinding({ ...created, recorded: recorded({ verdict: "VERIFIED", reasonCode: "CURRENT_CHECK_PASSED" }) }, 1),
        repo.putFinding({ ...created, recorded: recorded({ verdict: "CONFLICT", reasonCode: "CURRENT_CHECK_FAILED" }) }, 1),
      ]);
      const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
      const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(ConcurrencyError);
      expect(fulfilled[0]?.value.revision).toBe(2);
      expect(await repo.getFinding("f_1")).toEqual(fulfilled[0]?.value);
    });

    test("of two creators of one finding, one wins and the finding is listed once", async () => {
      const repo = await makeRepository();
      const outcomes = await Promise.allSettled([repo.putFinding(finding("f_1"), null), repo.putFinding(finding("f_1"), null)]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toBeInstanceOf(ConcurrencyError);
      expect(await repo.listFindings("a_1")).toEqual([{ ...finding("f_1"), revision: 1 }]);
    });

    test("two evidence records that are put at the same time for one artifact are both listed", async () => {
      const repo = await makeRepository();
      await Promise.all([repo.putEvidence(evidenceRecord("e_1")), repo.putEvidence(evidenceRecord("e_2"))]);
      expect((await repo.listEvidence("a_1", "order-d")).map((record) => record.id).sort()).toEqual(["e_1", "e_2"]);
    });

    // Only a reset by another request ends the generation of a repository.
    test("a repository that no other request reset is in the active generation, also after its own reset", async () => {
      const repo = await makeRepository();
      await repo.putSpec(specSnapshot("spec-1"));
      await expect(repo.assertGenerationIsActive()).resolves.toBeUndefined();
      await repo.reset();
      await expect(repo.assertGenerationIsActive()).resolves.toBeUndefined();
    });

    test("after a reset nothing that was stored is visible, and the same ids can be used again", async () => {
      const repo = await makeRepository();
      await repo.putSpec(specSnapshot("spec-1"));
      await repo.putArtifact(artifactRevision("artifact-1"));
      await repo.putEvidence(evidenceRecord("e_1"));
      await repo.putFinding(finding("f_1"), null);
      await repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
      await repo.putAssessment(assessment("a_1"), null);

      await repo.reset();

      expect(await repo.listAssessments()).toEqual([]);
      expect(await repo.getAssessment("a_1")).toBeUndefined();
      expect(await repo.listFindings("a_1")).toEqual([]);
      expect(await repo.getFinding("f_1")).toBeUndefined();
      expect(await repo.listEvidence("a_1", "order-d")).toEqual([]);
      expect(await repo.listCheckRuns("f_1")).toEqual([]);
      expect(await repo.getSpec("spec-1")).toBeUndefined();
      expect(await repo.getArtifact("artifact-1")).toBeUndefined();

      expect((await repo.putAssessment(assessment("a_1"), null)).revision).toBe(1);
      expect(await repo.putEvidence(evidenceRecord("e_1", { createdBy: "synthetic-account-2" }))).toEqual(
        evidenceRecord("e_1", { createdBy: "synthetic-account-2" }),
      );
    });

    test("the eleventh assessment is refused", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 10; count += 1) {
        await repo.putAssessment(assessment(`a_${String(count)}`), null);
      }
      await expectLimitReached(repo.putAssessment(assessment("a_11"), null));
      expect(await repo.listAssessments()).toHaveLength(10);
      expect(await repo.getAssessment("a_11")).toBeUndefined();
    });

    test("an assessment at the limit can still be updated", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 10; count += 1) {
        await repo.putAssessment(assessment(`a_${String(count)}`), null);
      }
      expect((await repo.putAssessment(assessment("a_10"), 1)).revision).toBe(2);
    });

    // 10 evidence records for one artifact, where the plan has 200.
    test("the eleventh evidence record of one artifact is refused, and another artifact is not affected", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 10; count += 1) {
        await repo.putEvidence(evidenceRecord(`e_${String(count)}`));
      }
      await expectLimitReached(repo.putEvidence(evidenceRecord("e_11")));
      expect(await repo.listEvidence("a_1", "order-d")).toHaveLength(10);
      expect(await repo.putEvidence(evidenceRecord("e_1"))).toEqual(evidenceRecord("e_1"));
      await repo.putEvidence(evidenceRecord("e_plan-a", { artifactName: "plan-a" }));
      expect(await repo.listEvidence("a_1", "plan-a")).toHaveLength(1);
    });

    // One finding for each mapping, and a bundle has at most 16 mappings.
    test("the seventeenth finding of one assessment is refused", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 16; count += 1) {
        await repo.putFinding(finding(`f_${String(count)}`), null);
      }
      await expectLimitReached(repo.putFinding(finding("f_17"), null));
      expect(await repo.listFindings("a_1")).toHaveLength(16);
      expect((await repo.putFinding(finding("f_other", { assessmentId: "a_2" }), null)).revision).toBe(1);
    });

    test("a finding takes 200 history entries and no more", async () => {
      const repo = await makeRepository();
      const entries = Array.from({ length: 201 }, (_, index) => historyEntry(`2026-12-10T01:00:00.${String(index).padStart(3, "0")}Z`));
      await expectLimitReached(repo.putFinding(finding("f_1", { history: entries }), null));
      expect(await repo.getFinding("f_1")).toBeUndefined();
      expect((await repo.putFinding(finding("f_1", { history: entries.slice(0, 200) }), null)).history).toHaveLength(200);
    });

    test("a record takes 300 revisions and no more", async () => {
      const repo = await makeRepository();
      let latest = await repo.putFinding(finding("f_1"), null);
      for (let revision = 1; revision < 300; revision += 1) {
        latest = await repo.putFinding(latest, revision);
      }
      await expectLimitReached(repo.putFinding(latest, 300));
      expect((await repo.getFinding("f_1"))?.revision).toBe(300);
    });

    // At most 200 check runs for one finding.
    test("the 201st check run of one finding is refused", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 200; count += 1) {
        await repo.appendCheckRun("f_1", checkRun("2026-12-10T01:00:00.000Z"));
      }
      await expectLimitReached(repo.appendCheckRun("f_1", checkRun("2026-12-10T02:00:00.000Z")));
      expect(await repo.listCheckRuns("f_1")).toHaveLength(200);
      await repo.appendCheckRun("f_2", checkRun("2026-12-10T02:00:00.000Z"));
      expect(await repo.listCheckRuns("f_2")).toHaveLength(1);
    });

    test("a finding that the caller changes after a put or after a read is not changed in the repository", async () => {
      const repo = await makeRepository();
      const put = finding("f_1");
      const returned = await repo.putFinding(put, null);
      put.recorded.evidenceIds.push("e_changed-after-put");
      returned.recorded.evidenceIds.push("e_changed-in-result");
      const read = await repo.getFinding("f_1");
      read?.recorded.evidenceIds.push("e_changed-after-read");
      expect((await repo.getFinding("f_1"))?.recorded.evidenceIds).toEqual(["e_1"]);
    });

    // The resource has no schema of its own, so nothing copies it unless the repository does.
    test("an artifact resource that the caller changes after a put or after a read is not changed in the repository", async () => {
      const repo = await makeRepository();
      const resource = { resourceType: "MedicationRequest", status: "active", note: [{ text: "Synthetic: once daily" }] };
      await repo.putArtifact({ hash: "artifact-1", resource });
      resource.note.push({ text: "Synthetic: changed after the put" });
      const read = await repo.getArtifact("artifact-1");
      if (typeof read?.resource !== "object" || read.resource === null) {
        throw new TypeError("expected the stored resource");
      }
      Object.assign(read.resource, { status: "changed-after-read" });
      expect(await repo.getArtifact("artifact-1")).toEqual(artifactRevision("artifact-1"));
    });
    test.each(NOT_STORABLE)("$name is refused, and nothing is stored", async ({ put }) => {
      const repo = await makeRepository();
      await expect(put(repo)).rejects.toBeInstanceOf(UnstorableValueError);
      await expectNothingStored(repo);
    });

    // What is stored and what is given back is the JSON form of the record, so a
    // caller sees the record that a later request reads.
    test("a record is stored and given back in its JSON form, with -0 as 0 and without an optional property that is undefined", async () => {
      const repo = await makeRepository();
      const returned = await repo.putEvidence(
        evidenceRecord("e_1", {
          proven: { kind: "EXACT", count: -0 },
          provenance: { origin: "ADMIN_ATTESTED", approvedBy: undefined, executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
        }),
      );
      const stored = evidenceRecord("e_1", {
        proven: { kind: "EXACT", count: 0 },
        provenance: { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" },
      });
      expect(returned).toStrictEqual(stored);
      expect(Object.is(returned.proven.kind === "EXACT" ? returned.proven.count : undefined, 0)).toBe(true);
      expect(await repo.listEvidence("a_1", "order-d")).toStrictEqual([stored]);

      const created = await repo.putFinding({ ...finding("f_1"), remediation: undefined }, null);
      expect(created).toStrictEqual({ ...finding("f_1"), revision: 1 });
      expect(await repo.getFinding("f_1")).toStrictEqual({ ...finding("f_1"), revision: 1 });
    });
    // The assessment of a finding is part of what the finding is. An update that
    // changed it would take the finding out of its list, and it would be in no other.
    test("an update that moves a finding to another assessment is refused, and the finding stays where it was", async () => {
      const repo = await makeRepository();
      const created = await repo.putFinding(finding("f_1"), null);
      await expect(repo.putFinding({ ...created, assessmentId: "a_2" }, 1)).rejects.toBeInstanceOf(ImmutableRecordError);
      expect(await repo.getFinding("f_1")).toEqual(created);
      expect(await repo.listFindings("a_1")).toEqual([created]);
      expect(await repo.listFindings("a_2")).toEqual([]);
    });

    test.each(ERRORS_WITH_THEIR_KEY)("the error for $name has the key $key", async ({ refused, error, key }) => {
      const rejection = await rejectionOf(refused(await makeRepository()));
      expect(rejection).toHaveProperty("key", key);
      expect(rejection).toBeInstanceOf(error);
      expect(rejection).toBeInstanceOf(RepositoryError);
    });

    // Evidence is the same evidence when everything
    // that its id is made of is the same. Who approved it is outside the id, like who wrote it,
    // and stays what the stored record says.
    test("evidence with a stored id and another approver, or none, gives the first record with its approver", async () => {
      const repo = await makeRepository();
      const run = { origin: "ADMIN_ATTESTED" as const, executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00.000Z" };
      const first = evidenceRecord("e_1", { provenance: { ...run, approvedBy: "synthetic-account-2" }, createdBy: "synthetic-account-2" });
      const byAnother = evidenceRecord("e_1", { provenance: { ...run, approvedBy: "synthetic-account-1" } });
      const byNobody = evidenceRecord("e_1", { provenance: run });

      expect(await repo.putEvidence(first)).toEqual(first);
      expect(await repo.putEvidence(byAnother)).toEqual(first);
      expect(await repo.putEvidence(byNobody)).toEqual(first);
      expect(await repo.listEvidence("a_1", "order-d")).toEqual([first]);
    });

    // what a create would be refused for by the limit of its list can be asked before
    // anything is written.
    test("there is room for a tenth assessment and for one that is stored, and none for an eleventh", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 9; count += 1) {
        await repo.putAssessment(assessment(`a_${String(count)}`), null);
      }
      await expect(repo.assertRoomForAssessment("a_10")).resolves.toBeUndefined();
      await repo.putAssessment(assessment("a_10"), null);
      await expect(repo.assertRoomForAssessment("a_10")).resolves.toBeUndefined();

      const rejection = await rejectionOf(repo.assertRoomForAssessment("a_11"));
      expect(rejection).toBeInstanceOf(LimitError);
      expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
      expect(rejection).toHaveProperty("key", "log:assessments");
      expect(await repo.listAssessments()).toHaveLength(10);
    });

    test("there is room for the evidence that brings an artifact to 10 records, and none for one more", async () => {
      const repo = await makeRepository();
      for (let count = 1; count <= 8; count += 1) {
        await repo.putEvidence(evidenceRecord(`e_${String(count)}`));
      }
      await expect(repo.assertRoomForEvidence("a_1", "order-d", ["e_9", "e_10"])).resolves.toBeUndefined();
      // An id that is stored needs no room, and an id that is named twice needs it once.
      await expect(repo.assertRoomForEvidence("a_1", "order-d", ["e_1", "e_9", "e_9", "e_10"])).resolves.toBeUndefined();

      const rejection = await rejectionOf(repo.assertRoomForEvidence("a_1", "order-d", ["e_9", "e_10", "e_11"]));
      expect(rejection).toBeInstanceOf(LimitError);
      expect(rejection).toHaveProperty("message", "Limit reached. Reset demo data to continue.");
      expect(rejection).toHaveProperty("key", "log:evidence:a_1:order-d");
      // Another artifact has a list of its own, and asking wrote nothing.
      await expect(repo.assertRoomForEvidence("a_1", "plan-a", ["e_9", "e_10", "e_11"])).resolves.toBeUndefined();
      expect(await repo.listEvidence("a_1", "order-d")).toHaveLength(8);
      expect(await repo.listEvidence("a_1", "plan-a")).toEqual([]);
    });
  });
}
