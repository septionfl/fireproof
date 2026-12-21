# Demo walkthrough

The steps use the names of the buttons and the texts of the screens. Everything you load or paste here is synthetic data or an official HL7 example. Use synthetic or test data only.

Use a Jira project that has no ContextGuard data yet: `Load sample migration (US Core 3.1.1 → 6.1.0)` is offered only in a project without an assessment. What each part needs in the project:

- The sample, imports and checks: "Browse projects" and "Administer projects".
- The work item of steps 5 to 8 and 10: "Create issues", and the field Labels on the project's create screen. Step 6 moves the work item to Done in Jira, which needs Jira's "Transition issues".

## The sample, step by step

1. If the project already has ContextGuard data, know what a reset does before you run one. `Reset demo data` replaces the active dataset of the whole project: ContextGuard no longer reads the assessments, findings and evidence that the project had, although they stay in app storage, and the Jira work items stay in Jira. To reset, choose `Settings`, then `Reset demo data`, and confirm. The app goes back to the first screen, "See which evidence still holds after a FHIR upgrade", with "Get started in three steps".
2. Choose `Load sample migration (US Core 3.1.1 → 6.1.0)`. The assessment "Meridian sample migration" opens.
   - Under its specifications, `Release gate: blocked` says "Blocked by: Confirmed conflict, Revalidation required, Insufficient context. Resolve the findings below, then ask the gate again."
   - Four cards show 3 "Evidence still valid", 3 "Needs action", 1 "Needs context" and 0 "Excluded by approved scope", each with a line on what it counts. Below them is "Done in Jira, not verified: 0".
   - `Show` filters the table: "All findings", "Needs action" or "Needs context".
   - The table has the columns Artifact, Claim, Verdict, Why, Next step and Work item. It lists seven findings, with the ones that need action first: order-d ("Confirmed conflict"), case-t and order-e ("Revalidation required"), integration-f ("Insufficient context"), then order-b, plan-a and plan-c. In the column Claim, a claim has a name with the path of its element below it: "Who requested the medication" above `MedicationRequest.requester`, and "Dosage instructions" above `MedicationRequest.dosageInstruction`. Why gives the reason of the verdict, and Next step what to do about it.
   - Below the table, "What changed in the specification" lists the change events of the two specifications in four groups. A group with change events is a button that opens its list. ContextGuard evaluates only the supported changes; the others are listed so you can review them.
3. In the row of case-t, choose `Inspect`. The panel at the top shows "Revalidation required", the heading "Dosage instructions in case-t" with the path `MedicationRequest.dosageInstruction` below it, and "Next step: Run the selected check to see whether the evidence still holds." Under "Rule", the synthetic specification tightens from "Specification 1.0.0: 0..* (optional, any number)" to "Specification 2.0.0: 1..* (required, one or more)".
4. Choose `Run check`. The verdict becomes "Confirmed conflict", and the next step is "Create a work item to track the fix, then update the artifact and revalidate."
5. Choose `Create work item`. The section "Work item" shows a link to the new Jira work item and its Jira status.
6. Open the work item in Jira and move it to Done.
7. Optional: stay on the work item in Jira and open its panel "ContextGuard", which Jira shows folded. It shows the finding that this work item belongs to: "Confirmed conflict", "Dosage instructions in case-t", the assessment, and the warning "Done in Jira, not verified". The panel reads the status of the work item when it's opened, through Jira's search, which can show a change late. Until the search has it, the panel shows the next step and no warning; reload the page of the work item to read it again.
8. Go back to ContextGuard and choose `Assessments`. A warning says "Done in Jira, not verified: 1": "These work items are Done, but no passing check proves the fix yet." The assessment reads the status through Jira's search too, so the warning can appear late; if it isn't there yet, reload the page. Choose `Inspect` for case-t again. The verdict is still "Confirmed conflict", and the section "Work item" warns "Work item is Done, finding still open".
9. Choose `Update artifact and revalidate`. Replace the text of "Artifact revision (JSON)" with the fixed artifact below, which is the file `src/sample/fixtures/case-t.fixed.json`, then choose `Revalidate`.

   ```json
   {
     "resourceType": "MedicationRequest",
     "id": "case-t",
     "status": "active",
     "intent": "order",
     "medicationCodeableConcept": { "text": "Synthetic drug" },
     "subject": { "reference": "Patient/synthetic-1" },
     "dosageInstruction": [{ "text": "Synthetic: once daily" }]
   }
   ```

   The verdict becomes "Selected check passed", and the next step is "No action needed." The section "Work item" says "Finding resolved by a check run on" with the date and time in your locale, and then "ContextGuard doesn’t change the work item’s status in Jira." The work item is still Done in Jira, as you left it. "History" has three rows. On the assessment, the line is "Done in Jira, not verified: 0" again. If you open the ContextGuard panel on the work item now, it shows "Selected check passed" and the same sentence, "Finding resolved by a check run on" with the date and time.
10. Choose `Assessments`, then `Inspect` for order-d ("Confirmed conflict"), and choose `Create work item`. While the request is under way, `Create work item` is disabled, so a second click sends nothing.

## Settings

`Settings` shows, from the top:

1. "CI gate", with three steps: "1. Create a token", "2. Add two secrets" and "3. Add the workflow". See [CI_GATE.md](CI_GATE.md).
2. "What ContextGuard checks": the two claims, the invariant us-core-21, and what ContextGuard doesn't evaluate.
3. "Versions": the versions of the engine, the evaluator, the normalization and the registry.
4. `Reset demo data`, which starts a fresh dataset for the project. Jira work items stay.

## The sample isn't hard-coded

The sample and a pasted bundle go through the same import path. Choose `Assessments` to go back to the assessment, then choose `Import your data`, then the tab `Assessment bundle (JSON)`, paste the bundle below, and choose `Import`. Use synthetic or test data only. The assessment "Synthetic tightening" opens with two findings on the same rule: with-dosage is "Evidence retained", and without-dosage is "Revalidation required". Choose `Inspect` for without-dosage, then `Run check`: the verdict becomes "Confirmed conflict". The specification of a pasted bundle is labelled "Custom specification (source not verified)". With more than one assessment, the list `Assessments` above an assessment opens another one; the sample is the entry that begins with "Meridian sample migration".

```json
{
  "name": "Synthetic tightening",
  "specPairs": [
    {
      "synthetic": true,
      "source": {
        "sourceUrl": "synthetic",
        "structureDefinition": {
          "resourceType": "StructureDefinition",
          "url": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
          "version": "1.0.0",
          "fhirVersion": "4.0.1",
          "kind": "resource",
          "type": "MedicationRequest",
          "derivation": "constraint",
          "snapshot": {
            "element": [
              { "id": "MedicationRequest", "path": "MedicationRequest", "min": 0, "max": "*" },
              { "id": "MedicationRequest.intent", "path": "MedicationRequest.intent", "min": 1, "max": "1", "type": [{ "code": "code" }] },
              { "id": "MedicationRequest.dosageInstruction", "path": "MedicationRequest.dosageInstruction", "min": 0, "max": "*", "type": [{ "code": "Dosage" }] }
            ]
          }
        }
      },
      "target": {
        "sourceUrl": "synthetic",
        "structureDefinition": {
          "resourceType": "StructureDefinition",
          "url": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
          "version": "2.0.0",
          "fhirVersion": "4.0.1",
          "kind": "resource",
          "type": "MedicationRequest",
          "derivation": "constraint",
          "snapshot": {
            "element": [
              { "id": "MedicationRequest", "path": "MedicationRequest", "min": 0, "max": "*" },
              { "id": "MedicationRequest.intent", "path": "MedicationRequest.intent", "min": 1, "max": "1", "type": [{ "code": "code" }] },
              { "id": "MedicationRequest.dosageInstruction", "path": "MedicationRequest.dosageInstruction", "min": 1, "max": "*", "type": [{ "code": "Dosage" }] }
            ]
          }
        }
      }
    }
  ],
  "artifacts": [
    {
      "name": "with-dosage",
      "revisions": [
        {
          "resourceType": "MedicationRequest",
          "id": "with-dosage",
          "status": "active",
          "intent": "order",
          "medicationCodeableConcept": { "text": "Synthetic drug" },
          "subject": { "reference": "Patient/synthetic-1" },
          "dosageInstruction": [{ "text": "Synthetic: once daily" }]
        }
      ]
    },
    {
      "name": "without-dosage",
      "revisions": [
        {
          "resourceType": "MedicationRequest",
          "id": "without-dosage",
          "status": "active",
          "intent": "order",
          "medicationCodeableConcept": { "text": "Synthetic drug" },
          "subject": { "reference": "Patient/synthetic-1" }
        }
      ]
    }
  ],
  "evidence": [
    {
      "kind": "CHECK",
      "artifactName": "with-dosage",
      "revision": 0,
      "against": "SOURCE",
      "profileCanonical": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
      "elementId": "MedicationRequest.dosageInstruction"
    },
    {
      "kind": "CHECK",
      "artifactName": "without-dosage",
      "revision": 0,
      "against": "SOURCE",
      "profileCanonical": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
      "elementId": "MedicationRequest.dosageInstruction"
    }
  ],
  "mappings": [
    {
      "artifactName": "with-dosage",
      "profileCanonical": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
      "elementId": "MedicationRequest.dosageInstruction",
      "applicability": "APPLICABLE"
    },
    {
      "artifactName": "without-dosage",
      "profileCanonical": "https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest",
      "elementId": "MedicationRequest.dosageInstruction",
      "applicability": "APPLICABLE"
    }
  ]
}
```

The fields of a bundle are in [BUNDLE_FORMAT.md](BUNDLE_FORMAT.md).

## Check your own data

`Import your data` opens "Import data". On the tab `MedicationRequest resources`, paste FHIR R4 MedicationRequest resources, or choose `Use example: Axid order` or `Use example: Tylenol (self-prescribed)`, which are official HL7 US Core 6.1.0 examples. Use synthetic or test data only. Don't paste patient data: ContextGuard doesn't detect it.

The text can be:

- one resource;
- a JSON array of resources;
- a FHIR Bundle, whose entries each hold a resource;
- NDJSON, one resource per line, such as `MedicationRequest.ndjson` from a Synthea bulk export.

Resources of other types are skipped. Before the import, the modal says how many resources it will import and skip, with the intent of each MedicationRequest and whether it has a requester.

"Check against" chooses the version that the check runs against:

- "US Core 6.1.0 — does each resource pass the new rule now?" runs the check against 6.1.0. An order with a requester in the form below, or a resource with an intent that doesn't need one, gets "Selected check passed"; an order without a requester gets "Confirmed conflict".
- "US Core 3.1.1 — record a check against the old version, then see what still holds in 6.1.0" records a check against 3.1.1, as a team would have before the upgrade. The Axid order then gets "Evidence retained", and the same order without its requester gets "Revalidation required".

The check counts a requester in one form only: a relative reference such as `Practitioner/practitioner-1`, with at most `type` and `display` beside it, as in the Axid example. It also needs an intent that is a FHIR code, because us-core-21 depends on it. Otherwise it can't decide, and the finding is "Insufficient context", against either version. A requester in another form gets "The artifact's value for this element does not have a shape ContextGuard can evaluate, so it is not counted." An intent that is missing or isn't a FHIR code gets "The evidence does not record a valid request intent, which the target rule depends on." The Axid order, with these values of `intent` and `requester`, checked against 6.1.0:

| `intent` | `requester` | Verdict |
| --- | --- | --- |
| `"order"` | `{ "reference": "Practitioner/practitioner-1" }` | Selected check passed |
| `"plan"` | absent | Selected check passed |
| `"order"` | absent | Confirmed conflict |
| `"order"` | `{ "reference": "https://example.org/fhir/Practitioner/practitioner-1" }` | Insufficient context |
| `"order"` | `{ "identifier": { "system": "https://example.org/practitioners", "value": "practitioner-1" } }` | Insufficient context |
| `"order"` | `{ "reference": "Practitioner/practitioner-1", "extension": [{ "url": "https://example.org/fhir/StructureDefinition/note", "valueString": "Synthetic" }] }` | Insufficient context |
| absent | `{ "reference": "Practitioner/practitioner-1" }` | Insufficient context |
| `"prescription"` | `{ "reference": "Practitioner/practitioner-1" }` | Insufficient context |

Choose `Import and check`. Each resource becomes one artifact, named medicationrequest-1, medicationrequest-2 and so on, with one claim, "Who requested the medication", and one check that ContextGuard runs itself. Nothing in the import is simulated, and the specifications are labelled "Published HL7 US Core".

The limits of one import:

- at most 8 MedicationRequest resources;
- at most 100 KB for each resource, and 400 KB for the JSON payload that carries the whole text, in which each character that JSON escapes, such as a quotation mark or a backslash, takes two bytes or more;
- a resource nested at most 21 levels deep;
- at most 50,000 JSON values in the bundle that the import builds: the values of the resources, 6,883 for the two US Core definitions and the rest of the bundle, and 15 more for each resource;
- a project keeps at most 10 assessments; after that, `Reset demo data` starts again.

The MCP tool `check-medication-request` takes the same text but measures it alone: at most 400 KB of the text itself, with no payload around it ([MCP.md](MCP.md)).

Examples of what the modal answers when it can't import the text:

- "The text isn't valid JSON. Paste one resource, a JSON array, a FHIR Bundle, or one resource per line."
- "Line 3 isn't valid JSON."
- "Item 2 isn't a FHIR resource. Each item needs a resourceType."
- "No MedicationRequest found. 2 other resources were skipped."
- "Up to 8 MedicationRequest resources per import. This text has 9."
- "MedicationRequest 1 is larger than 100 KB."
- "These MedicationRequest resources have too many values together."
