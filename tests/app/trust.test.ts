import { expect, test } from "vitest";

import { KNOWN_EVALUATOR, assessTrust, toEvidenceView } from "../../src/app/trust";
import type { EvidenceProvenance } from "../../src/app/types";
import { EVALUATOR_VERSION } from "../../src/engine/versions";
import { evidenceRecord } from "../helpers/app-records";

const ATTESTED: EvidenceProvenance = {
  origin: "ADMIN_ATTESTED",
  approvedBy: "synthetic-account-2",
  executionRef: "sample:partner-run-0042",
  executedAt: "2025-11-03T00:00:00Z",
};
const SIMULATED: EvidenceProvenance = { origin: "SIMULATED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00Z" };


test("the known evaluator is the targeted check at the current evaluator version", () => {
  expect(KNOWN_EVALUATOR).toEqual({ name: "contextguard-targeted-check", version: EVALUATOR_VERSION });
});

// Aturan trust.
test.each<{ name: string; evaluator: { name: string; version: string }; provenance: EvidenceProvenance; trusted: boolean }>([
  { name: "a server check by the known evaluator", evaluator: KNOWN_EVALUATOR, provenance: { origin: "SERVER_CHECK" }, trusted: true },
  {
    name: "a server check by evaluator version 0.9.0",
    evaluator: { name: "contextguard-targeted-check", version: "0.9.0" },
    provenance: { origin: "SERVER_CHECK" },
    trusted: false,
  },
  {
    name: "a server check by an evaluator of another name",
    evaluator: { name: "partner-test-harness", version: EVALUATOR_VERSION },
    provenance: { origin: "SERVER_CHECK" },
    trusted: false,
  },
  { name: "an attested run that is approved", evaluator: { name: "partner-test-harness", version: "2.3" }, provenance: ATTESTED, trusted: true },
  {
    name: "an attested run that nobody approved",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { origin: "ADMIN_ATTESTED", executionRef: "sample:partner-run-0042", executedAt: "2025-11-03T00:00:00Z" },
    trusted: false,
  },
  {
    name: "an attested run with an empty approver",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { ...ATTESTED, approvedBy: "" },
    trusted: false,
  },
  {
    name: "an attested run with an empty execution reference",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { ...ATTESTED, executionRef: "" },
    trusted: false,
  },
  {
    name: "an attested run with an empty execution time",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { ...ATTESTED, executedAt: "" },
    trusted: false,
  },
  { name: "a simulated run", evaluator: { name: "partner-test-harness", version: "2.3" }, provenance: SIMULATED, trusted: true },
  {
    name: "a simulated run with an empty execution reference",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { ...SIMULATED, executionRef: "" },
    trusted: false,
  },
  {
    name: "a simulated run with an empty execution time",
    evaluator: { name: "partner-test-harness", version: "2.3" },
    provenance: { ...SIMULATED, executedAt: "" },
    trusted: false,
  },
])("$name is trusted: $trusted", ({ evaluator, provenance, trusted }) => {
  expect(assessTrust(evidenceRecord("e_1", { evaluator, provenance }))).toEqual({ trusted, complete: true });
});

test.each([
  { name: "an observation that is no valid observation", changed: { proven: { kind: "INTERVAL" as const, min: 2, max: 1 } } },
  { name: "no spec hash", changed: { specHash: "" } },
  { name: "no constraint hash", changed: { constraintHash: "" } },
])("evidence with $name is not complete", ({ changed }) => {
  expect(assessTrust(evidenceRecord("e_1", changed))).toEqual({ trusted: true, complete: false });
});

test.each([
  { provenance: { origin: "SERVER_CHECK" } as const, origin: "SERVER_CHECK" },
  { provenance: ATTESTED, origin: "ADMIN_ATTESTED" },
  { provenance: SIMULATED, origin: "SIMULATED" },
])("the view of evidence with provenance $origin has that origin and what the engine reads of the record", ({ provenance, origin }) => {
  expect(toEvidenceView(evidenceRecord("e_1", { provenance }))).toEqual({
    id: "e_1",
    artifactHash: "artifact-1",
    specHash: "spec-target",
    constraintHash: "constraint-1",
    origin,
    proven: { kind: "EXACT", count: 1, intent: "order" },
    trusted: true,
    complete: true,
  });
});

test("the view of an untrusted and incomplete record says so", () => {
  const view = toEvidenceView(evidenceRecord("e_1", { evaluator: { name: "contextguard-targeted-check", version: "0.9.0" }, specHash: "" }));
  expect(view).toMatchObject({ trusted: false, complete: false });
});
