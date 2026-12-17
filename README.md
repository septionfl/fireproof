# ContextGuard — FHIR Change Assurance for Jira

ContextGuard is an Atlassian Forge app for Jira. When a FHIR specification changes, it shows which recorded verification evidence still holds, which claims need a new check, and which are in conflict. Only a passing check resolves a finding; moving its Jira work item to Done does not.

The artifacts and the evidence of the demo are synthetic. The two US Core profiles are the official HL7 files; see [docs/PROVENANCE.md](docs/PROVENANCE.md).

## What it does

An integration team has verification evidence for its FHIR artifacts: check results, partner test runs, sign-offs. When the specification is upgraded (the sample is US Core 3.1.1 → 6.1.0), ContextGuard decides for each selected claim on each artifact revision whether that evidence still proves the target rule.

- It compares the source and the target specification and lists the change events.
- It gives every claim a verdict, with the reason and the basis of the evidence. Verdicts are computed by deterministic code; no AI decides them.
- For a claim that needs action it runs the selected check on request, and creates a Jira work item on request.
- Only a passing check resolves a finding. A work item that is moved to Done in Jira does not: the assessment shows it under "Done in Jira, not verified". ContextGuard doesn’t change the work item’s status in Jira.
- A read-only Rovo agent, "ContextGuard Assurance Agent", explains the results of the project that is open. It cannot change them.

The six verdicts, as the app labels them:

| Verdict | Group | Meaning |
| --- | --- | --- |
| Evidence retained | Evidence still valid | Earlier evidence still proves the target rule for this claim and artifact revision. |
| Selected check passed | Evidence still valid | ContextGuard ran the selected check against the target specification on this artifact revision, and it passed. |
| Revalidation required | Needs action | The recorded evidence does not prove the target rule for this artifact revision, or the artifact changed after the evidence was recorded. |
| Confirmed conflict | Needs action | ContextGuard ran the selected check against the target specification on this artifact revision, and it failed. |
| Insufficient context | Needs context | ContextGuard cannot decide the claim from what is recorded, for example because the evidence is not trusted, observations disagree, or it is not known whether the claim applies. |
| Out of scope | Excluded by approved scope | An approved scope record excludes this claim. |

## Install (for judges)

Installation link: added before submission

1. Open the installation link.
2. Choose your Jira site and confirm the installation.
3. Open a Jira project on that site. Use a project in which you have the "Administer projects" permission.
4. In the project, choose Apps, then ContextGuard. If Jira asks you to allow access for the app, choose "Allow access".
5. Choose "Load sample migration (US Core 3.1.1 → 6.1.0)".

Permissions inside the app follow the Jira project. Reading needs "Browse projects". Loading the sample, importing, running a check, revalidating and resetting need "Administer projects". Creating a work item needs "Browse projects" and "Create issues".

## Demo walkthrough

The steps use the names of the buttons and the texts of the screens.

1. If the project already has ContextGuard data, choose Settings, then "Reset demo data", and confirm. The app goes back to the first screen, "See which evidence still holds after a FHIR upgrade".
2. Choose "Load sample migration (US Core 3.1.1 → 6.1.0)". The assessment "Meridian sample migration" opens. Four cards show 3 "Evidence still valid", 3 "Needs action", 1 "Needs context" and 0 "Excluded by approved scope". Below them is "Done in Jira, not verified: 0". The table lists seven findings, with the ones that need action first: order-d ("Confirmed conflict"), case-t and order-e ("Revalidation required"), integration-f ("Insufficient context"), then order-b, plan-a and plan-c.
3. In the row of case-t, choose "Inspect". The panel at the top shows "Revalidation required", the heading "MedicationRequest.dosageInstruction in case-t" and "Next step: Run the selected check to see whether the evidence still holds." Under "Rule", the synthetic specification tightens from "Specification 1.0.0: 0..* (optional, any number)" to "Specification 2.0.0: 1..* (required, one or more)".
4. Choose "Run check". The verdict becomes "Confirmed conflict", and the next step is "Create a work item to track the fix, then update the artifact and revalidate."
5. Choose "Create work item". The section "Work item" shows a link to the new Jira work item and its Jira status.
6. Open the work item in Jira and move it to Done.
7. Go back to ContextGuard and choose "Assessments". A warning says "Done in Jira, not verified: 1": "These work items are Done, but no passing check proves the fix yet." Choose "Inspect" for case-t again. The verdict is still "Confirmed conflict", and the section "Work item" warns "Work item is Done, finding still open".
8. Choose "Update artifact and revalidate". Replace the text of "Artifact revision (JSON)" with the fixed artifact below, then choose "Revalidate".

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

   The verdict becomes "Selected check passed", and the next step is "No action needed." The section "Work item" says "Finding resolved by a check run on" with the date and time in your locale, and then "ContextGuard doesn’t change the work item’s status in Jira." The work item is still Done in Jira, as you left it. "History" has three rows. On the assessment, the line is "Done in Jira, not verified: 0" again.
9. Open the finding of order-d ("Confirmed conflict") and choose "Create work item" twice quickly. Jira has one new work item, not two.

To see that the sample is not hard-coded, import another input. On the assessment, choose "Import assessment bundle", paste the bundle below, and choose "Import". The sample and this bundle go through the same import path. The assessment "Synthetic tightening" opens with two findings on the same rule: with-dosage is "Evidence retained", and without-dosage is "Revalidation required". Choose "Inspect" for without-dosage, then "Run check": the verdict becomes "Confirmed conflict". The specification of a pasted bundle is labelled "Custom specification (source not verified)".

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

If Rovo is available on the site, choose "Ask the Assurance Agent" on the assessment page to ask the agent about this project in Rovo Chat. You can also open the agent "ContextGuard Assurance Agent" from the Jira project and ask "Which claims need action after the specification upgrade, and why?". The agent reads the newest assessment in the project and only explains its results.

## Supported scope

ContextGuard evaluates the claims of its registry and nothing else. The screen "Settings" shows the same list.

| Profile | Element | What is evaluated |
| --- | --- | --- |
| US Core MedicationRequest (`http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest`), 3.1.1 → 6.1.0 | `MedicationRequest.requester` | Cardinality, and the invariant us-core-21 |
| Synthetic MedicationRequest (`https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest`), 1.0.0 → 2.0.0 | `MedicationRequest.dosageInstruction` | Cardinality |

us-core-21 is the one invariant that is evaluated. In US Core 6.1.0 the requester is 0..1, and us-core-21 requires it when `MedicationRequest.intent` is one of order, original-order, reflex-order, filler-order, instance-order. In US Core 3.1.1 the requester is 1..1. So the official change is a relaxation, and the sample reports it as one. The tightening in the sample (case-t) is a synthetic specification, labelled as synthetic.

## Limitations

- Checks cardinality and selected invariants only. Does not establish full US Core or FHIR conformance. Evidence applies to this artifact revision only.
- An assessment covers the registered claims only (see "Supported scope"). Any other element or rule is reported as "not evaluated".
- The app does not detect patient data. Use synthetic test data only.
- The Jira create screen must allow the Labels field.
- ContextGuard reconciles work-item creation through a correlation label before retrying; it cannot guarantee exactly-once creation.
- Jira status is shown for up to 100 ContextGuard work items per project.
- A finding has one work item. A new work item for a later artifact revision is not supported; a work item that was created for an earlier revision is shown with "Created for an earlier artifact revision." and is not counted under "Done in Jira, not verified".
- Records are stored as an append-only revision log using KVS FAIL_IF_EXISTS. The latest-revision hint and the active-dataset pointer are last-write-wins hints; readers search forward, so they never return an older revision.
- App storage has no transactions. After a failure, or when two people write at the same time, a request can end with "Another change was saved at the same time. Refresh and try again.", and records that are no longer used can stay in app storage until a reset.
- Reset demo data starts a fresh dataset. Earlier records stay in app storage but are no longer shown.
- A reset does not cancel a Jira operation that is under way. A work item that is created during a reset stays in Jira with its label, but is not linked to a finding.
- Scope exclusion (the verdict "Out of scope") is supported by the engine, but there is no screen yet to record an approved scope exclusion.
- A specification that is imported through the app is labelled "Custom specification (source not verified)". Admin-attested evidence is labelled as such and is not independently verified by ContextGuard.
- Imported evidence in the sample data is simulated, and is labelled "Simulated external evidence".
- An import takes at most 400 KB, 8 artifacts, 16 mappings and 32 evidence seeds. An artifact keeps at most 10 evidence records, an artifact revision for a revalidation is at most 100 KB, and a project keeps at most 10 assessments. At a storage limit the app answers "Limit reached. Reset demo data to continue."
- Status messages and the waiting indicator are not announced to screen readers as live regions; Forge UI Kit gives no control over this.
- The Rovo agent is read-only and needs Rovo on the site.

## Architecture

```text
src/engine/     Pure rules: reads a StructureDefinition snapshot, compares two specifications,
                classifies the changes, and reconciles evidence with the target rule into a
                verdict, a reason code and a basis. No Forge import, no clock, no randomness.
src/app/        Pure use cases: import a bundle, evaluate, run a check, revalidate, and the state
                of a work item. Time and ids are injected; storage is an interface.
src/adapters/   Forge KVS repository (append-only revision log) and the Jira REST client, which
                calls Jira as the user.
src/resolvers/  Forge resolver: parses every payload with strict zod schemas, checks the Jira
                project permissions of the caller, and maps named errors to result codes.
src/frontend/   UI Kit (@forge/react) project page: Onboarding, Assessment, Finding, Settings.
src/rovo/       The one read-only action of the Rovo agent, get-assessment-status.
src/sample/     The synthetic sample: artifacts, two published US Core profiles and two synthetic
                specifications.
```

Forge modules: `jira:projectPage` with a resolver function, `rovo:agent` and one `action`. Storage is Forge KVS (`@forge/kvs`). Scopes: `read:jira-work`, `write:jira-work`, `read:jira-user`, `storage:app`. The app calls no service outside Atlassian.

The sample and a pasted bundle go through the same path: import, comparison of the two specifications, then reconciliation of the evidence. A verdict "Selected check passed" or "Confirmed conflict" comes only from a check that ContextGuard ran itself against the target rule.

## Data and attribution

HL7® and FHIR® are registered trademarks of Health Level Seven International. Use does not constitute endorsement by HL7.

The two US Core MedicationRequest profiles in `src/sample/specs/us-core/` are unchanged copies from the packages `hl7.fhir.us.core` 3.1.1 and 6.1.0 (licence CC0-1.0). Their sources and checksums are in [docs/PROVENANCE.md](docs/PROVENANCE.md). The specifications in `src/sample/specs/synthetic/`, every artifact and every evidence record of the sample are written for this project and are synthetic.

Answers to likely questions of judges are in [docs/JUDGE_QA.md](docs/JUDGE_QA.md).

## Running tests

Node.js 24 is the runtime of the app. Install the dependencies once, then run the three checks:

```text
npm install
npx vitest run
npm run typecheck
npm run lint
```

`npx vitest run` runs the whole suite, including the 50 defined regression cases F01–F50 and the property tests.
