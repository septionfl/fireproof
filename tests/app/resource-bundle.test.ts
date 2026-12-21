import fc from "fast-check";
import { expect, test } from "vitest";

import { AssessmentBundleSchema } from "../../src/app/assessment";
import { buildResourceBundle } from "../../src/app/resource-bundle";
import { MAX_RESOURCES_PER_IMPORT } from "../../src/app/resource-intake";
import { hashJson } from "../../src/engine/canonical";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import { buildSampleBundle } from "../../src/sample/sample-bundle";
import usCore311 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json";
import usCore610 from "../../src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json";
import { MEDICATION_REQUEST_REQUESTER, usCoreMedicationRequestCanonical, usCoreMedicationRequestPair } from "../../src/sample/us-core-pair";

const US_CORE_MEDICATION_REQUEST = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest";

// The hash of the sample as it was before the US Core pair got its own module. A change of the
// sample changes the ids of its assessment and its findings on every site that loaded it.
test("the sample bundle keeps its hash", () => {
  expect(hashJson(buildSampleBundle())).toBe("03787b200bfd896375c5cf003743384ae9e8fbf4c448d661ef527bcaa877f0a1");
});

test("the US Core pair is the two bundled MedicationRequest profiles, with their package and download date", () => {
  expect(usCoreMedicationRequestPair()).toEqual({
    synthetic: false,
    source: { structureDefinition: usCore311, sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/3.1.1", accessedAt: "2026-12-09" },
    target: { structureDefinition: usCore610, sourceUrl: "https://packages.fhir.org/hl7.fhir.us.core/6.1.0", accessedAt: "2026-12-09" },
  });
  expect(usCoreMedicationRequestCanonical()).toBe(US_CORE_MEDICATION_REQUEST);
  expect(MEDICATION_REQUEST_REQUESTER).toBe("MedicationRequest.requester");
});

// Each call gives its own copy, so a caller that changes its pair changes no other caller's.
test("a changed pair leaves the next pair as it was", () => {
  const changed = usCoreMedicationRequestPair();
  changed.source.sourceUrl = "https://example.org/changed";
  expect(usCoreMedicationRequestPair().source.sourceUrl).toBe("https://packages.fhir.org/hl7.fhir.us.core/3.1.1");
});

test("an import of the Axid example checked against 6.1.0 is one artifact with one check of its requester", () => {
  const bundle = buildResourceBundle([axid], "TARGET");
  expect(bundle).toEqual({
    name: `MedicationRequest import ${hashJson({ resources: [axid], against: "TARGET" }).slice(0, 8)}`,
    specPairs: [usCoreMedicationRequestPair()],
    artifacts: [{ name: "medicationrequest-1", revisions: [axid] }],
    evidence: [
      { kind: "CHECK", artifactName: "medicationrequest-1", revision: 0, against: "TARGET", profileCanonical: US_CORE_MEDICATION_REQUEST, elementId: "MedicationRequest.requester" },
    ],
    mappings: [{ artifactName: "medicationrequest-1", profileCanonical: US_CORE_MEDICATION_REQUEST, elementId: "MedicationRequest.requester", applicability: "APPLICABLE" }],
  });
});

// Resources with any id and any text, so a name made from them would fail the schema's patterns.
const medicationRequest = fc.record(
  {
    resourceType: fc.constant("MedicationRequest"),
    id: fc.string(),
    intent: fc.string(),
    requester: fc.record({ reference: fc.string() }),
    note: fc.array(fc.record({ text: fc.string() })),
  },
  { requiredKeys: ["resourceType"] },
);

test("every import of one to eight resources is a bundle that the import's schema takes, with names that come from positions", () => {
  fc.assert(
    fc.property(fc.array(medicationRequest, { minLength: 1, maxLength: MAX_RESOURCES_PER_IMPORT }), fc.constantFrom("SOURCE", "TARGET"), (resources, against) => {
      const bundle = buildResourceBundle(resources, against);
      expect(AssessmentBundleSchema.safeParse(bundle).success).toBe(true);
      const names = resources.map((_, index) => `medicationrequest-${String(index + 1)}`);
      expect(bundle.name).toBe(`MedicationRequest import ${hashJson({ resources, against }).slice(0, 8)}`);
      expect(bundle.artifacts).toEqual(resources.map((resource, index) => ({ name: names[index], revisions: [resource] })));
      expect(bundle.evidence).toEqual(
        names.map((artifactName) => ({ kind: "CHECK", artifactName, revision: 0, against, profileCanonical: US_CORE_MEDICATION_REQUEST, elementId: "MedicationRequest.requester" })),
      );
      expect(bundle.mappings).toEqual(
        names.map((artifactName) => ({ artifactName, profileCanonical: US_CORE_MEDICATION_REQUEST, elementId: "MedicationRequest.requester", applicability: "APPLICABLE" })),
      );
    }),
  );
});

// The name tells imports apart, so an import of the same text and choice opens the assessment that
// is there, and the two choices for the same text are two assessments.
test("two builds of the same resources and choice have one name, and the two choices have two names", () => {
  fc.assert(
    fc.property(fc.array(medicationRequest, { minLength: 1, maxLength: MAX_RESOURCES_PER_IMPORT }), (resources) => {
      const source = buildResourceBundle(resources, "SOURCE").name;
      const target = buildResourceBundle(resources, "TARGET").name;
      expect(buildResourceBundle(structuredClone(resources), "SOURCE").name).toBe(source);
      expect(buildResourceBundle(structuredClone(resources), "TARGET").name).toBe(target);
      expect(source).not.toBe(target);
    }),
  );
});
