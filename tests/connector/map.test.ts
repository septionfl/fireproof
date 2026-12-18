import fc from "fast-check";
import { expect, test } from "vitest";

import type { CheckRun, Finding, HistoryEntry, Remediation } from "../../src/app/types";
import { findingToGraphObject, type FindingForGraph } from "../../src/connector/map";
import { SUPPORTED_CLAIMS } from "../../src/engine/registry-data";
import { REASON_CODES, VERDICTS, type Verdict } from "../../src/engine/types";
import { claimName } from "../../src/frontend/labels";
import { checkRun, finding } from "../helpers/app-records";

// The sentence that every object ends with, word
// for word.
const SENTENCE = "Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira.";

const SITE = "https://example.atlassian.net";

function input(overrides: Partial<FindingForGraph> = {}): FindingForGraph {
  return {
    projectId: "10000",
    siteUrl: SITE,
    assessmentCreatedAt: "2026-12-10T01:00:00.000Z",
    finding: finding("f_1"),
    verdict: "CONFLICT",
    checkRuns: [],
    ...overrides,
  };
}

function created(issueKey: string, createdAt = "2026-12-11T02:00:00.000Z"): Remediation {
  return { state: "CREATED", correlationKey: "000000000000", issueId: "10001", issueKey, createdAt, forArtifactHash: "artifact-1" };
}

function textOf(object: ReturnType<typeof findingToGraphObject>): string[] {
  return object["atlassian:document"].content.text.split("\n");
}

// The start of the sync of the examples: later than every stored time of theirs.
const SYNC_STARTED = "2026-12-18T00:00:00.000Z";

function documentOf(given: FindingForGraph, syncStartedAt = SYNC_STARTED): ReturnType<typeof findingToGraphObject> {
  return findingToGraphObject(given, syncStartedAt);
}

test("a finding with a work item and a check is one document, with the values of the spec", () => {
  const object = documentOf(
    input({ finding: finding("f_1", { remediation: created("CG-7") }), checkRuns: [checkRun("2026-12-12T04:05:06.007Z")] }),
  );

  expect(object).toEqual({
    schemaVersion: "1.0",
    id: "10000-f_1",
    // 2026-12-18T00:00:00.000Z in milliseconds, the start of the sync, which is
    // later than the check.
    updateSequenceNumber: 1797552000000,
    // Review of bb92b43: the key of the work item ends the title.
    displayName: "ContextGuard: Who requested the medication — Confirmed conflict (CG-7)",
    url: "https://example.atlassian.net/browse/CG-7",
    createdAt: "2026-12-10T01:00:00.000Z",
    lastUpdatedAt: "2026-12-12T04:05:06.007Z",
    permissions: [{ accessControls: [{ principals: [{ type: "EVERYONE" }] }] }],
    "atlassian:document": {
      type: { category: "DOCUMENT", mimeType: "text/plain" },
      content: {
        mimeType: "text/plain",
        text: [
          "Status: Needs action",
          "Verdict: Confirmed conflict",
          "Claim: Who requested the medication (MedicationRequest.requester)",
          "Work item: CG-7",
          "Last check: 2026-12-12T04:05:06.007Z",
          SENTENCE,
        ].join("\n"),
      },
    },
  });
});

test("a finding without a work item and without a check has neither line, and its link is the site", () => {
  const object = documentOf(input());

  expect(textOf(object)).toEqual(["Status: Needs action", "Verdict: Confirmed conflict", "Claim: Who requested the medication (MedicationRequest.requester)", SENTENCE]);
  expect(object.url).toBe(SITE);
  // The last change is the import, and stays so; the number is the start of the sync.
  expect(object.updateSequenceNumber).toBe(1797552000000);
  expect(object.lastUpdatedAt).toBe("2026-12-10T01:00:00.000Z");
});

// The text of the UI for each verdict and for its group.
test.each([
  { verdict: "RETAINED", label: "Evidence retained", status: "Evidence still valid" },
  { verdict: "VERIFIED", label: "Selected check passed", status: "Evidence still valid" },
  { verdict: "REVALIDATE", label: "Revalidation required", status: "Needs action" },
  { verdict: "CONFLICT", label: "Confirmed conflict", status: "Needs action" },
  { verdict: "UNKNOWN", label: "Insufficient context", status: "Needs context" },
  { verdict: "NOT_APPLICABLE", label: "Out of scope", status: "Excluded by approved scope" },
] satisfies { verdict: Verdict; label: string; status: string }[])("the verdict $verdict is named $label, in the title and in the text", ({ verdict, label, status }) => {
  const object = documentOf(input({ verdict }));

  expect(object.displayName).toBe(`ContextGuard: Who requested the medication — ${label}`);
  expect(textOf(object).slice(0, 2)).toEqual([`Status: ${status}`, `Verdict: ${label}`]);
});

test("the verdict that is given is the one that is named, and not the one that the finding recorded", () => {
  const object = documentOf(input({ verdict: "VERIFIED" }));

  expect(object.displayName).toBe("ContextGuard: Who requested the medication — Selected check passed");
});

test("the second claim of the registry has its name and its path", () => {
  const object = documentOf(input({ finding: finding("f_1", { elementId: "MedicationRequest.dosageInstruction" }) }));

  expect(object.displayName).toBe("ContextGuard: Dosage instructions — Confirmed conflict");
  expect(textOf(object)).toContain("Claim: Dosage instructions (MedicationRequest.dosageInstruction)");
});

// The mapper sends the path of a claim that has a name, and calls any other claim a custom one.
test("every claim of the registry has a name", () => {
  expect(SUPPORTED_CLAIMS.filter((claim) => claimName(claim.elementId) === undefined)).toEqual([]);
});

// The id of an element of a custom bundle is text of its author.
test("a claim that the registry does not have is named without its path", () => {
  const object = documentOf(input({ finding: finding("f_1", { elementId: "MedicationRequest.note" }) }));

  expect(object.displayName).toBe("ContextGuard: Custom claim — Confirmed conflict");
  expect(textOf(object)).toContain("Claim: Custom claim");
  expect(JSON.stringify(object)).not.toContain("MedicationRequest.note");
});

test.each([
  { state: "a create that is under way", remediation: { state: "PENDING_CREATE", correlationKey: "000000000000", startedAt: "2026-12-11T02:00:00.000Z", forArtifactHash: "artifact-1" } },
  {
    state: "a create whose outcome is open",
    remediation: { state: "UNCERTAIN", correlationKey: "000000000000", since: "2026-12-11T02:00:00.000Z", retryNotBefore: "2026-12-11T02:10:00.000Z", forArtifactHash: "artifact-1" },
  },
] satisfies { state: string; remediation: Remediation }[])("$state names no work item, and its time counts", ({ remediation }) => {
  const object = documentOf(input({ finding: finding("f_1", { remediation }) }));

  expect(textOf(object).filter((line) => line.startsWith("Work item"))).toEqual([]);
  expect(object.displayName).toBe("ContextGuard: Who requested the medication — Confirmed conflict");
  expect(object.url).toBe(SITE);
  // The time before which a retry is not offered is no fact of the past.
  expect(object.lastUpdatedAt).toBe("2026-12-11T02:00:00.000Z");
});

test.each(["cg-7", "CG-07", "CG-7/../../x", "CG-7 and more", "-7", "C-7"])("a stored key of a work item that has not the form of a key (%s) is not sent", (issueKey) => {
  const object = documentOf(input({ finding: finding("f_1", { remediation: created(issueKey) }) }));

  expect(textOf(object).filter((line) => line.startsWith("Work item"))).toEqual([]);
  expect(object.displayName).toBe("ContextGuard: Who requested the medication — Confirmed conflict");
  expect(object.url).toBe(SITE);
});

// Review of bb92b43: the name of an artifact is not sent, so findings of one
// claim with one verdict had one title. The key of the work item, which the text already has,
// tells them apart.
test("two findings of one claim with one verdict and a work item each have two titles", () => {
  const titles = ["CG-7", "CG-8"].map((issueKey) => documentOf(input({ finding: finding("f_1", { remediation: created(issueKey) }) })).displayName);

  expect(titles).toEqual(["ContextGuard: Who requested the medication — Confirmed conflict (CG-7)", "ContextGuard: Who requested the medication — Confirmed conflict (CG-8)"]);
});

test("the last check is the latest run, in whatever order the runs are given", () => {
  const object = documentOf(input({ checkRuns: [checkRun("2026-12-13T00:00:00.000Z"), checkRun("2026-12-12T00:00:00.000Z")] }));

  expect(textOf(object)).toContain("Last check: 2026-12-13T00:00:00.000Z");
});

test("the same finding in two projects is two documents", () => {
  expect(documentOf(input({ projectId: "10001" })).id).toBe("10001-f_1");
  expect(documentOf(input({ projectId: "10000" })).id).toBe("10000-f_1");
});

test("a finding without history is as old as its assessment", () => {
  const object = documentOf(input({ finding: finding("f_1", { history: [] }) }));

  expect(object.createdAt).toBe("2026-12-10T01:00:00.000Z");
  expect(object.lastUpdatedAt).toBe("2026-12-10T01:00:00.000Z");
});

// What a document shows can change without a new stored
// time, so the number by which Teamwork Graph knows the newer document is the start of the sync.
test("the sequence number is the start of the sync, and the time of the last change stays the last stored time", () => {
  const given = input({ checkRuns: [checkRun("2026-12-12T04:05:06.007Z")] });

  const first = documentOf(given, "2026-12-18T00:00:00.000Z");
  const second = documentOf({ ...given, verdict: "UNKNOWN" }, "2026-12-18T00:05:00.000Z");

  expect([first.updateSequenceNumber, second.updateSequenceNumber]).toEqual([1797552000000, 1797552300000]);
  expect([first.lastUpdatedAt, second.lastUpdatedAt]).toEqual(["2026-12-12T04:05:06.007Z", "2026-12-12T04:05:06.007Z"]);
  expect(second.displayName).toBe("ContextGuard: Who requested the medication — Insufficient context");
});

// 2026-12-12T04:05:06.007Z in milliseconds: the time of the check.
test("a stored time that is ahead of the start of the sync is the sequence number", () => {
  const object = documentOf(input({ checkRuns: [checkRun("2026-12-12T04:05:06.007Z")] }), "2026-12-12T04:00:00.000Z");

  expect(object.updateSequenceNumber).toBe(1797048306007);
});

// The properties. A value that must not leave the app has "leak-" in it, and no label, no name of
// a claim and no key of a work item has.
const RUNS = { numRuns: 300 };

const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }).map((milliseconds) => new Date(milliseconds).toISOString());
const secret = fc.stringMatching(/^[A-Za-z0-9 .:@/-]{1,24}$/).map((text) => `leak-${text}`);
const verdict = fc.constantFrom(...VERDICTS);
const issueKey = fc.oneof(fc.stringMatching(/^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]{0,5}$/), secret);

const recordedVerdict = fc.record({
  verdict,
  reasonCode: fc.constantFrom(...REASON_CODES),
  basis: fc.constantFrom("SERVER_CHECK", "ADMIN_ATTESTED", "SIMULATED", null),
  evidenceIds: fc.array(secret, { maxLength: 3 }),
  artifactHash: secret,
  targetSpecHash: secret,
  constraintHash: secret,
});

const remediation: fc.Arbitrary<Remediation> = fc.oneof(
  fc.record({ state: fc.constant("PENDING_CREATE"), correlationKey: secret, startedAt: instant, forArtifactHash: secret }),
  fc.record({ state: fc.constant("UNCERTAIN"), correlationKey: secret, since: instant, retryNotBefore: instant, forArtifactHash: secret }),
  fc.record({ state: fc.constant("CREATED"), correlationKey: secret, issueId: secret, issueKey, createdAt: instant, forArtifactHash: secret }),
);

const entry: fc.Arbitrary<HistoryEntry> = fc
  .tuple(recordedVerdict, instant, secret, fc.constantFrom("IMPORT", "CHECK", "REASSESS"))
  .map(([recorded, at, actor, trigger]) => ({ ...recorded, at, actor, versions: { engine: "0.1.0", evaluator: "1.0.0", normalization: "1.0.0", registry: "1.0.0" }, trigger }));

const storedFinding: fc.Arbitrary<Finding> = fc
  .record({
    id: fc.stringMatching(/^f_[0-9a-f]{32}$/),
    assessmentId: secret,
    artifactName: secret,
    profileCanonical: secret,
    elementId: fc.oneof(fc.constantFrom("MedicationRequest.requester", "MedicationRequest.dosageInstruction"), secret),
    recorded: recordedVerdict,
    remediation: fc.option(remediation, { nil: undefined }),
    history: fc.array(entry, { maxLength: 4 }),
    revision: fc.integer({ min: 1, max: 300 }),
  })
  .map(({ remediation: ofTheFinding, ...rest }) => (ofTheFinding === undefined ? rest : { ...rest, remediation: ofTheFinding }));

const run: fc.Arbitrary<CheckRun> = fc.record({
  at: instant,
  actor: secret,
  evidenceId: secret,
  artifactHash: secret,
  specHash: secret,
  constraintHash: secret,
  evaluatorVersion: secret,
  result: fc.constantFrom("ENTAILS", "DISJOINT", "OVERLAPS", "INVALID_SHAPE", "UNDETERMINED_INTENT"),
});

const anyInput: fc.Arbitrary<FindingForGraph> = fc.record({
  projectId: fc.integer({ min: 10000, max: 99999 }).map(String),
  siteUrl: fc.constant(SITE),
  assessmentCreatedAt: instant,
  finding: storedFinding,
  verdict,
  checkRuns: fc.array(run, { maxLength: 4 }),
});

const ISO = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
const LINES_OF_THE_SPEC = [
  /^Status: (Evidence still valid|Needs action|Needs context|Excluded by approved scope)$/,
  /^Verdict: (Evidence retained|Selected check passed|Revalidation required|Confirmed conflict|Insufficient context|Out of scope)$/,
  /^Claim: (Who requested the medication \(MedicationRequest\.requester\)|Dosage instructions \(MedicationRequest\.dosageInstruction\)|Custom claim)$/,
  /^Work item: [A-Z][A-Z0-9_]{1,9}-[1-9][0-9]*$/,
  new RegExp(`^Last check: ${ISO}$`),
  /^Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira\.$/,
];

test("a document has the fields of the allowlist and no other, whatever the finding holds", () => {
  fc.assert(
    fc.property(anyInput, (given) => {
      const object = documentOf(given);
      expect(Object.keys(object).sort()).toEqual(
        ["atlassian:document", "createdAt", "displayName", "id", "lastUpdatedAt", "permissions", "schemaVersion", "updateSequenceNumber", "url"].sort(),
      );
      expect(object.permissions).toEqual([{ accessControls: [{ principals: [{ type: "EVERYONE" }] }] }]);
      expect(object["atlassian:document"]).toEqual({
        type: { category: "DOCUMENT", mimeType: "text/plain" },
        content: { mimeType: "text/plain", text: object["atlassian:document"].content.text },
      });
      // Every line is one of the six of the spec, in their order, and none is there twice.
      const places = textOf(object).map((line) => LINES_OF_THE_SPEC.findIndex((allowed) => allowed.test(line)));
      expect(places).not.toContain(-1);
      expect(places).toEqual([...new Set(places)].sort((one, other) => one - other));
    }),
    RUNS,
  );
});

// The name and the hash of an artifact, the ids of evidence, who acted, the path of a claim of a
// custom bundle and every other text of the finding stay in the app. The content of an artifact
// is not given to the mapper at all.
test("a document holds no text of the finding beside the allowlist", () => {
  fc.assert(
    fc.property(anyInput, (given) => {
      expect(JSON.stringify(documentOf(given))).not.toContain("leak-");
    }),
    RUNS,
  );
});

test("the same finding in the same sync gives the same document", () => {
  fc.assert(
    fc.property(anyInput, (given) => {
      expect(documentOf(structuredClone(given))).toEqual(documentOf(given));
    }),
    RUNS,
  );
});

// The stored times of what a document shows: the import, a recorded verdict, a check and a step
// of a work item.
function lastStoredTimeOf(given: FindingForGraph): number {
  return Math.max(
    ...[
      given.assessmentCreatedAt,
      ...given.finding.history.map((ofHistory) => ofHistory.at),
      ...given.checkRuns.map((ofRun) => ofRun.at),
      ...(given.finding.remediation === undefined ? [] : [timeOf(given.finding.remediation)]),
    ].map((at) => Date.parse(at)),
  );
}


test("the sequence number is the later of the start of the sync and the last stored time, and lastUpdatedAt is that time", () => {
  fc.assert(
    fc.property(anyInput, instant, (given, syncStartedAt) => {
      const object = documentOf(given, syncStartedAt);
      expect(object.updateSequenceNumber).toBe(Math.max(Date.parse(syncStartedAt), lastStoredTimeOf(given)));
      expect(object.lastUpdatedAt).toBe(new Date(lastStoredTimeOf(given)).toISOString());
    }),
    RUNS,
  );
});

// Review of f1fc994, M1: the document of a later sync must be the newer one, whatever the finding
// has become by then: a verdict that changed without a new time, a time that is gone. That holds
// while no stored time is ahead of the clock of the sync that sent the earlier document.
test("a later sync gives a greater sequence number, whatever the finding has become", () => {
  fc.assert(
    fc.property(anyInput, anyInput, fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), (earlier, later, behind, between) => {
      const firstSync = lastStoredTimeOf(earlier) + behind;
      const first = documentOf(earlier, new Date(firstSync).toISOString());
      const second = documentOf(later, new Date(firstSync + between).toISOString());
      expect(second.updateSequenceNumber).toBeGreaterThan(first.updateSequenceNumber);
    }),
    RUNS,
  );
});

function timeOf(ofTheFinding: Remediation): string {
  switch (ofTheFinding.state) {
    case "PENDING_CREATE":
      return ofTheFinding.startedAt;
    case "UNCERTAIN":
      return ofTheFinding.since;
    case "CREATED":
      return ofTheFinding.createdAt;
  }
}
