# ContextGuard — FHIR Change Assurance for Jira

ContextGuard is an Atlassian Forge app for Jira. When a FHIR specification changes, it shows which recorded verification evidence still holds, which claims need a new check, and which are in conflict. Only a passing check resolves a finding; moving its Jira work item to Done does not.

The artifacts and the evidence of the demo are synthetic. The two US Core profiles are the official HL7 files; see [docs/PROVENANCE.md](docs/PROVENANCE.md).

## What it does

An integration team has verification evidence for its FHIR artifacts: check results, partner test runs, sign-offs. When the specification is upgraded (the sample is US Core 3.1.1 → 6.1.0), ContextGuard decides for each selected claim on each artifact revision whether that evidence still proves the target rule.

- It compares the source and the target specification and lists the change events.
- It gives every claim a verdict, with the reason and the basis of the evidence. Verdicts are computed by deterministic code; no AI decides them.
- For a claim that needs action it runs the selected check on request, and creates a Jira work item on request.
- Only a passing check resolves a finding. A work item that is moved to Done in Jira does not: the assessment shows it under "Done in Jira, not verified". ContextGuard doesn’t change the work item’s status in Jira.
- On a Jira work item that ContextGuard created, the ContextGuard panel shows the finding: its verdict, whether the work item is Done in Jira but not verified, and when a passing check resolved it.
- A read-only Rovo agent, "ContextGuard Assurance Agent", explains the results of the project that is open. It cannot change them.
- Optional: a Teamwork Graph connector sends every finding to Atlassian’s Teamwork Graph as a document, so that Rovo Search can find a finding and Rovo Chat can refer to it. On the demo site Rovo Search displayed these documents, and Rovo Chat answered from them. See "Rovo Search and Chat (Teamwork Graph)" for what is sent, who can see it, and what is proven.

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

Installation link (production): [install ContextGuard](https://developer.atlassian.com/console/install/9233083f-73c1-4b40-b4f0-ed25259b0944?signature=AYABeIr9bjuHvEB%2BxN4N8%2BR86fMAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBijLmbhMa8wr2z5vcLMnytwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDITqKUy3LzM1lI8ZhAIBEIA7aPTGGzH3PWomqhCOa5EXwNI2xj0%2Bbu%2B6AvObVWJ6tAMxvEfkbatBxgNinpwvX53gSACV3%2BbFBUE0EpIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgEGicFQdYUXIr9z8ccABaAxAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMUWad8YhIpTm33ibUAgEQgDvifDmDBoxc%2BWmyRyWo%2BSQYVI98mFRJGlDLOPtntqSVA96kJJLFBAWuKVXCLbMD2TF5XoGfuiUM%2BBR3EwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATDNDcc73LUQUv%2BY3YgsS1YAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyh1JKZ0NXKnVLyuMECARCAO1m3T13QhaA4%2Ffs9KQyEAs%2FnDF6m%2BjsOoEChK60VuRv9QVr%2BOslM%2F3OpzYZ2Qag52eYIEH5SS345r0EGAgAAAAAMAAAQAAAAAAAAAAAAAAAAAArFgniwnMNyU%2BaAUvGSJzP%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJSWaA7BsZPLKOKT2em3ZdSTVkvqginUmRppa5I6b%2BC8nN23SMAxI7o2APXk4WBuuy%2F5qQPI4uDXFZdNGyKZxjoIPQ%3D&product=jira)

ContextGuard is an app for Jira only. When you install it, choose your own Jira site.

1. Open the installation link.
2. Choose your Jira site and confirm the installation.
3. Open a Jira project on that site. Use a project in which you have the "Administer projects" permission.
4. In the project, choose Apps, then ContextGuard. If Jira asks you to allow access for the app, choose "Allow access".
5. Choose "Load sample migration (US Core 3.1.1 → 6.1.0)".

Permissions inside the app follow the Jira project. Reading needs "Browse projects". Loading the sample, importing, running a check, revalidating and resetting need "Administer projects". Creating a work item needs "Browse projects" and "Create issues".

## Demo walkthrough

The steps use the names of the buttons and the texts of the screens.

1. If the project already has ContextGuard data, choose Settings, then "Reset demo data", and confirm. The app goes back to the first screen, "See which evidence still holds after a FHIR upgrade".
2. Choose "Load sample migration (US Core 3.1.1 → 6.1.0)". The assessment "Meridian sample migration" opens. Four cards show 3 "Evidence still valid", 3 "Needs action", 1 "Needs context" and 0 "Excluded by approved scope". Below them is "Done in Jira, not verified: 0". The table lists seven findings, with the ones that need action first: order-d ("Confirmed conflict"), case-t and order-e ("Revalidation required"), integration-f ("Insufficient context"), then order-b, plan-a and plan-c. In the column "Claim", a claim has a name with the path of its element below it: "Who requested the medication" above `MedicationRequest.requester`, and "Dosage instructions" above `MedicationRequest.dosageInstruction`.
3. In the row of case-t, choose "Inspect". The panel at the top shows "Revalidation required", the heading "Dosage instructions in case-t" with the path `MedicationRequest.dosageInstruction` below it, and "Next step: Run the selected check to see whether the evidence still holds." Under "Rule", the synthetic specification tightens from "Specification 1.0.0: 0..* (optional, any number)" to "Specification 2.0.0: 1..* (required, one or more)".
4. Choose "Run check". The verdict becomes "Confirmed conflict", and the next step is "Create a work item to track the fix, then update the artifact and revalidate."
5. Choose "Create work item". The section "Work item" shows a link to the new Jira work item and its Jira status.
6. Open the work item in Jira and move it to Done.
7. Optional: stay on the work item in Jira and open its panel "ContextGuard", which Jira shows folded. It shows the finding that this work item belongs to: "Confirmed conflict", "Dosage instructions in case-t", the assessment, and the warning "Done in Jira, not verified". The panel reads Jira when it is opened, and Jira can take up to a minute to report the new status. Until then the panel shows the next step and no warning; reload the page of the work item to read it again.
8. Go back to ContextGuard and choose "Assessments". A warning says "Done in Jira, not verified: 1": "These work items are Done, but no passing check proves the fix yet." Like the panel, this warning can take up to a minute to appear; if it is not there yet, reload the page. Choose "Inspect" for case-t again. The verdict is still "Confirmed conflict", and the section "Work item" warns "Work item is Done, finding still open".
9. Choose "Update artifact and revalidate". Replace the text of "Artifact revision (JSON)" with the fixed artifact below, which is the file `src/sample/fixtures/case-t.fixed.json`, then choose "Revalidate".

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
10. Open the finding of order-d ("Confirmed conflict") and choose "Create work item" twice quickly. Jira has one new work item, not two.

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

Optional, and only after an admin has connected the Teamwork Graph connector (see "Rovo Search and Chat (Teamwork Graph)"): search in Rovo Search for "ContextGuard Dosage instructions". After step 9 the connector sends the finding of case-t as a document whose title is "ContextGuard: Dosage instructions — Selected check passed", followed by the key of the work item of step 5 in brackets, and whose link is that work item. On the demo site Rovo Search displayed documents of the connector; that it shows this document after step 9 is not recorded. The connector asks for a sync at an interval of 5 minutes; when a sync runs is up to Atlassian. A change in ContextGuard reaches Rovo only after a sync in which Teamwork Graph accepts the document of that finding and takes it in the place of the earlier one, plus the time that Rovo needs to index. A finding that is gone from ContextGuard, for example after "Reset demo data", stays in Rovo until an admin disconnects the connector; see "Limits of the connector".

## Rovo Search and Chat (Teamwork Graph)

ContextGuard has a connector for Atlassian’s Teamwork Graph. It is optional. When an admin connects it, the connector sends every finding of the site to Teamwork Graph as a document. The goal is that Rovo Search can find a finding and Rovo Chat can refer to it. The connector only reads the findings: it changes none of them, and the app works the same without it. Beside them it keeps a small state of its own in app storage: the connection, its scheduled task, the scans that it has finished, the lease of the sync that is running, and the sequence number of its last sync. To build the links it asks Atlassian for the address of the site: the GraphQL gateway first, and Jira only if the gateway gives none.

What is proven so far: an admin connected the connector on the demo site. On the demo site, development version 5.0.0 (commit `7a9eef4`) completed three scheduled syncs, each with seven documents accepted and none rejected. A sync sent documents again with the sequence numbers that they had, and Teamwork Graph accepted them. Rovo Search displayed connector documents, and a result title changed from (MHI-3) to (MHI-4) after revalidation. Rovo Chat answered from connector documents without naming the artifacts: it found two findings that need action, "Confirmed conflict" and "Revalidation required", both of the claim "Who requested the medication" (`MedicationRequest.requester`), and said that it could not tell their artifacts apart, because the documents carry no name of an artifact. That answer shows a limit that this section states: the name of an artifact is not sent. Development version 5.2.0 (commit `796b835`), which sends all documents of a sync with one number of that sync, completed one scheduled sync with seven documents accepted and none rejected. On 20 December two more scheduled syncs of the development installation on the demo site, at 08.22 and 08.55 WIB (UTC+7), each had seven documents accepted and none rejected; the version of each run was not recorded. The intervals observed between syncs varied from about 20 to 33 minutes; that is an observation, not a guarantee. Not shown yet: that the verdict label of a document changes in Rovo Search when the verdict of its finding changes (the change from (MHI-3) to (MHI-4) shows that the title of a result can change after a sync, not that its verdict label does), that Teamwork Graph takes a document of version 5.2.0 in the place of the earlier one, and who can see the documents across the permissions of Jira projects. The commits after `796b835` change how the connector reads its own state and what Connect does when a disconnect comes in its middle. On 20 December at 14.47 WIB, production version 3.0.0 was deployed from commit `e3d9869`, which has the code of the connector of commit `f3638a9`, and Forge reported it as eligible for the Runs on Atlassian program. The production version was installed on the demo site, and the connector was connected at 14.58 WIB; its step at Connect (`onConnectionChange`) ran without an error. The first sync, at 14.59 WIB, had no document accepted, because the sample had not been loaded yet. The syncs at 15.19 and 15.39 WIB, about 20 minutes apart, each had seven documents accepted and none rejected. The commits after `e3d9869` up to `36c1284` change the comments throughout `src/` without changing the compiled code, move two helpers, used by tests and one development script, from `src/` to `tests/`, and change the connector: it no longer supports the obsolete storage forms of development versions, which it treats as unreadable or ignores, and it reads every record that production version 3.0.0 wrote. On 20 December at about 17.20 WIB, production version 3.1.0 was deployed from commit `36c1284`, and Forge reported it as eligible for the Runs on Atlassian program. The first scheduled sync after that, at 17.39 WIB and about 20 minutes after the deployment, had seven documents accepted, none rejected, and no project or finding that could not be read. Its line in the log does not name the version that ran it; the result is consistent with version 3.1.0 reading the state that version 3.0.0 stored. The sync at 17.19 WIB ran before or at the time of the deployment and is not counted as a run of version 3.1.0. The commits after `36c1284` up to `684b4d5` change tests, documents, and comments in one script and in the configuration of the tests: `src/`, `manifest.yml`, `package.json` and `package-lock.json` are the same as at `36c1284`. The commits after `684b4d5` add the CI gate (see "Use ContextGuard as a release gate in CI"): they change `src/`, `manifest.yml`, tests and documents, and add examples; `package.json` and `package-lock.json` are as before, and of the connector only one comment changed. Development versions 5.8.0 and 5.9.0 have the gate; neither is installed on a site, so no sync of them has been recorded. Development version 5.7.0, deployed from commit `f3638a9`, was reported eligible as well; no sync of it has been recorded. No disconnect of the code after `796b835` has been recorded on a tenant: what a disconnect does, and what Connect does when a disconnect comes in its middle, is shown only by the tests of the connector, which run it through Atlassian’s SDK against synthetic answers.

One finding is one document:

- Title: "ContextGuard: <claim> — <verdict>", followed by the key of the Jira work item in brackets if the finding has one, for example "ContextGuard: Dosage instructions — Confirmed conflict (MHI-2)".
- Text: the status (for example "Needs action"), the verdict, the claim with its path, the key of the Jira work item if the finding has one, the time of the last check if one was run, and the sentence "Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira."
- Link: the Jira work item of the finding, or the Jira site if the finding has none.

A document also has technical fields: an id made of the id of the Jira project and the id of the finding, the earliest stored time of the finding and the time of its last stored change, a sequence number, the permission "everyone", and its type (plain text). Nothing else of a finding is sent: no content of an artifact, no part of an imported bundle (so no name of an artifact or of an assessment), and no name or e-mail address of a person. A claim that ContextGuard has no name for is sent as "Custom claim", without its path.

The sequence number tells Teamwork Graph which version of a document is the newer one. Every sync sends every document, all with one number of that sync: the greatest of the time at which the sync began, the time of the last stored change of each finding that it sends, and the number of the sync before plus 1, each in milliseconds. A sync stores its number in app storage before it sends anything, and a sync that cannot store it sends nothing. So every sync sends a greater number than every sync before it, also when the clock of a function is behind, or when the stored time of a finding is ahead of it.

### Connect

An admin of the Atlassian organization does this once for a site. The site needs Rovo.

1. Open Atlassian Administration, choose Apps, then the site, then "Connected apps".
2. Find ContextGuard, choose "View app details", then the tab "Connections".
3. Choose "Connect" under the connector "ContextGuard". Atlassian shows what the connector declares, including that it does not replicate permissions.
4. Wait until the first sync has run and Rovo has indexed its documents, then search in Rovo Search for "ContextGuard", or ask Rovo Chat about a finding, for example "What is the status of the ContextGuard finding for dosage instructions?".

At Connect the connector sends nothing yet: it stores the connection and asks Atlassian to run a sync at an interval of 5 minutes. When a sync runs is up to Atlassian; on the demo site the observed intervals between syncs varied from about 20 to 33 minutes, which is an observation, not a guarantee. The first run of that task sends the findings of every Jira project of the site, so the first documents can be in Rovo after the first run plus the time that Rovo needs to index. How long that is has not been measured on a tenant.

Only one sync of a connection runs at a time. A run holds a lease in app storage while it works. A run that finds the lease held sends nothing yet, and reads again whether the scan that Atlassian gave it is done: if another run finished that scan in the meantime, it reports success. Otherwise it tries the lease again every 2 seconds, and reads the connection before every try, until one minute after it began. A run that gets the lease in that time syncs, and one that does not reports a failure that Atlassian can try again. The reads that decide whether a scan is already done, those of the task, of the connection and of the mark of the scan, are tried again when they fail, up to three times in all, and a run reads once more whether its scan is done before it reports a failure that Atlassian can try again. Other reads of the connector’s own state, such as those of the lease, of the number of the last run and of the connection before every batch, are not tried again. A sync sends the document of every finding, in batches of at most 100, and asks Teamwork Graph to add the new ones and to take the changed ones in the place of the earlier ones. Before every batch, and before it stores anything of its own state, the run reads the connection again, and it stops when the connection was disconnected, or disconnected and connected again, since the run began. A sync deletes none: the document of a finding that is no longer in the active dataset, for example after "Reset demo data", stays in Teamwork Graph. When an admin disconnects the connector, Atlassian deletes all its documents.

Connect, a disconnect and an update of the connection hold the same lease as a sync, so they come one after the other and never in the middle of a sync of that connection. A disconnect first writes a mark of its own, without the lease, so that a sync that is under way stops before its next batch. The mark holds the time at which the disconnect began and an id of that disconnect, and nothing changes or removes it. A write of the mark that fails is tried again at the same place; when app storage then answers that the place is filled, the disconnect reads the mark there and stops when it holds its own id, as the first write was stored though its answer was lost. A disconnect writes three times at most, and only until 12 seconds after it began. From then on it begins no read or write for its mark, also no read that tries a failed read again; a read or write that began earlier can end later. A Connect stores the time at which it began and the number of marks that it found. A mark that the Connect did not find counts against its connection when its disconnect began less than 30 seconds before the Connect, or after it, by the clocks of the two functions. From the moment such a mark is written, the connection is gone for every sync and every update, whatever happens to the disconnect after that. Once the disconnect holds the lease, it removes what the connector stored for a connection that is gone; the connection of a Connect that began 30 seconds or more after the disconnect stays. It removes the connection itself last, so a disconnect that stops on the way leaves the connection, which is gone, and a later Connect or disconnect that holds the lease removes the rest with it. It removes the other keys one at a time, each after the removal before it is done, so no removal of it is still under way when it gives the lease back. Two Connects can get the lease in another order than they began. A Connect that finds the live connection of a Connect that began after it keeps that connection as it is, and only makes sure that its task is stored and scheduled.

### Limits of the connector

- Every document is sent with the permission "everyone". Once Rovo shows it, a finding is visible to everyone in the Atlassian workspace, also to a person who cannot browse the Jira project of the finding: the connector does not copy the permissions of Jira projects. The admin sees this declaration at Connect. Do not connect it on a site where findings must stay inside their project.
- The connector removes no document. A finding that is gone from ContextGuard, for example after "Reset demo data", stays in Rovo with its last title and text until an admin disconnects the connector; Atlassian then deletes every document of the connection. To clear such documents, disconnect the connector and connect it again.
- Rovo is behind ContextGuard. 5 minutes is the interval that the connector asks for, not a limit: the time of a sync, a sync that fails or is tried again, and the time that Rovo needs to index a document all add to it, and so does when Atlassian runs a sync (on the demo site the observed intervals varied from about 20 to 33 minutes). A change reaches Rovo only when Teamwork Graph accepts the document of the finding and takes it in the place of the earlier one. A sync that succeeds can still have documents that Teamwork Graph rejected; the log of the app has their number.
- A finding is not sent while the stored data of its project cannot be read. The findings of an assessment are not sent while the assessment names a finding by an id of another form than ContextGuard gives. The log of the app has the number of such projects and of such findings. A document that was sent before stays as it was.
- Atlassian Administration shows the connector as connected also when the connector’s own step at Connect failed. This was seen on a tenant: the admin saw no error, no sync was scheduled, and no document was sent. The only sign is a line in the log of the app. The way out is to disconnect the connector and connect it again.
- A Connect fails when, as it decides, it finds the mark of a disconnect of the same connection that began less than 30 seconds before it, or after it, by the clocks of the two functions. The clocks can differ, so the connector cannot tell a Connect that comes less than 30 seconds after a disconnect from one that overlaps it. By real time, a Connect up to about one minute after a disconnect can fail: the margin of 30 seconds, which the tests in `tests/connector/handlers.test.ts` check at 29 and at 30 seconds by one clock, plus the 30 seconds by which the connector assumes the clocks of the two functions differ at most. A disconnect that began after the Connect, or less than 30 seconds before it, and writes its mark only after the Connect decided, does not make the Connect fail: the Connect succeeds, and its connection is gone for every sync from that write on. A Connect that fails before it writes stores nothing and schedules no sync. A Connect whose request for the schedule is refused, for example with a 404, has already stored the connection and its task, and schedules no sync either. A request for the schedule that Atlassian accepted but whose answer was lost makes the Connect fail too, yet the sync is scheduled, and its runs sync: the Connect stored the connection and its task before the request, and keeps them when the request fails. The test "a schedule that Teamwork Graph refuses fails the change and is logged, and keeps the connection and its task, whose run syncs" in `tests/connector/handlers.test.ts` checks the part of the connector with a refused request: the connection and its task stay stored, and a run of the task then sends the documents of seven findings. After a Connect that fails, Atlassian Administration can still show the connector as connected (see the limit above). The way out is to disconnect the connector, wait at least one minute, and connect it again. The minute is the margin of 30 seconds plus the 30 seconds by which the connector assumes two clocks differ at most; it is not a measurement on a tenant.
- A Connect, a disconnect or an update of the connection that finds the lease of a sync of the same connection held tries again every 2 seconds. It begins no try 12 seconds or more after it began, the first try included, and a disconnect writes its mark by then too. Its reads and writes of app storage and its request for the schedule add to that time. The tests in `tests/connector/handlers.test.ts` that time a Connect or a disconnect give every read and write of app storage, and the request for the schedule, 400 ms; that value is chosen for the simulation, it is not a measurement. At that value, a Connect that removes what a disconnect left, with the one mark of that disconnect, and gets the lease at its last try ends 16.0 seconds after it began, within the 25 seconds of its function. A Connect reads the marks of its connection 8 at a time, so every 8 disconnects of the same connection add one read, 0.4 seconds at 400 ms, to such a Connect: after 62 marks it ends 18.8 seconds after it began, and after 183 marks 24.8 seconds. With 184 marks it ends after 25.2 seconds, so from 184 marks on it passes the limit. A disconnect finds the first empty place for its mark with a few reads, and under the lease it reads the marks after those that the stored connection found only up to the first one that counts against it. After 62 marks it ends 9.2 seconds after it began at 400 ms, also when the stored connection had found none of them. After 22 marks that the stored connection had not found, and with the lease got at its last try, it ends after 15.6 seconds. Each of these times is the exact value that a test asserts; they come from the simulation, not from a tenant. A Connect or an update that does not get the lease in that time fails and schedules nothing; the way out is the same as above. A disconnect that does not get it fails too, and its failure is in the log of the app: its mark is written by then, so the connection is gone for every sync, and what the connector stored for the connection stays in app storage until a later Connect or disconnect of that connection that gets the lease removes it. A disconnect that cannot write its mark within its 12 seconds or its three writes fails, and its failure is in the log of the app. Then nothing stops the runs of the connection, unless one of those writes was stored though its answer was lost. What Atlassian does with the task of a connection that it disconnected is not shown on a tenant. A lease that was left behind (see the limit on the lease below) holds for up to 16 minutes, and a Connect in that time fails.
- The manifest asks for the scope `delete:object:jira`, although the connector deletes no document. Atlassian’s manifest reference lists the three object scopes (read, write and delete) as required for a Teamwork Graph connector, and Teamwork Graph refused the request for the schedule of a version that asked for two of them only.
- Only one sync of a connection runs at a time. A run that ended without giving its lease back, for example at the time limit of its function, keeps the connection from syncing for a while. 16 minutes is how long a lease holds by the clock of the function that wrote it. When the connection syncs again also depends on how far the clocks of two functions differ, on a lease whose release failed, and on when Atlassian runs the task next. When two runs of the same scan overlap, the one that finds the lease held waits for it until one minute after it began; if the lease is still held then, it reports success only when its last read shows the scan as done. If the other run ends after that read, or the two reports reach Atlassian in another order than they were sent, Atlassian can hold a failure for a scan whose documents were sent.
- The read of the connection before every batch has a limit. The protection begins when the mark of a disconnect is stored, not when the disconnect begins. A batch of at most 100 documents, or one value of the connector’s own state, whose read came before the mark was stored can still be sent or stored after it. Nothing removes the mark, so a run of this version that reads the connection after the mark was stored sends nothing, also when it gets the lease after a Connect that began before the disconnect. What Teamwork Graph does with documents that arrive after a disconnect is not shown on a tenant.
- Every sync sends every document again with a new number, also a document whose content did not change. Version 5.0.0 sent such a document again with the number that it had, and Teamwork Graph accepted it on the demo site; version 5.2.0, which sends a new number with every sync, had its seven documents accepted in one sync. What Teamwork Graph does with a smaller number, or with the same number and other content, is not shown on a tenant.
- The connector is built for a site with up to a few hundred findings. A sync reads the stored data of every project, and Forge counts the reads of app storage of an installation in requests of 10 KB, at most 4000 a minute; a read of more than 10 KB counts once for every 10 KB begun (Forge reference "KVS and Custom Entity Store limits"). The tests in `tests/connector/reads-of-a-sync.test.ts` count the reads of a sync of a site whose projects each hold the sample, 7 findings: 77 reads of a value for each project; 15 reads of the connector’s own state, and 2 more for each batch of 100 documents; and a query of the keys of the projects with their values, 59 keys for each project and 100 in a page. Taking the length of a key and its value as the size of a read, a sync of 44 such projects (308 findings) comes to 3927 requests of 10 KB, and one of 45 projects (315 findings) to 4017. So from about 300 findings a sync can pass the limit if its reads fall within one minute. Findings with more evidence or check runs than those of the sample can need more reads, and the reads of the app’s pages in the same minute count against the same limit. These numbers come from the tests, not from a tenant.
- The documents of the connector do not carry "Done in Jira, not verified". A document gives the verdict of a finding. That its work item is Done in Jira without a passing check is shown in ContextGuard, and the Rovo agent of the app is given it when it reads the status of an assessment.
- Two findings of the same claim with the same verdict have the same title as long as neither has a work item, because the name of an artifact is not sent. A finding with a work item has the key of that work item at the end of its title.
- A finding without a work item links to the Jira site, not to the ContextGuard page of its project.
- The two icons of the connector are files of this repository, which Atlassian Administration loads from GitHub.

## Use ContextGuard as a release gate in CI

The CI gate is not in the installed app: production version 3.1.0 does not have it. Development version 5.9.0, deployed from commit `deff04f`, has the gate with the POST of an artifact. Forge made it a minor version, asked for no approval, and reported it as eligible for the Runs on Atlassian program. The commits after `deff04f`, among them the changes of the token and of the screens, are in no deployed version. No version with the gate is installed on a site, and the gate has not been tested on a site. What this section states is what the tests in `tests/ci/`, `tests/resolvers/ci-token.test.ts` and `tests/frontend/` show; none of it has been seen on a site. On 20 December the coordinator ran the jq filters of the example workflows three times, with `bash -e`, the real `jq` and a stand-in for `curl`. At commit `f7c8f05`, on both workflows as they were then: an answer 200 that passes ended with exit 0, an answer 200 that fails with exit 1, and 401, 413, 429, several answers 200 that are not an answer of the gate, and a `curl` that failed each with exit 2. At commit `b5e7035`, on both workflows as they are now, 14 cases each: an answer 200 that passes ended with exit 0; an answer 200 that fails, with one blocking label or with three, with exit 1; and 401, 409, 413, 429, an answer 200 that is not JSON, one with a field more, one with a label that is not a verdict label, one with an empty list of blocking labels, one of two JSON values, one with an empty body, and a `curl` that failed each with exit 2, without printing the body. At commit `f4ebb2d`, at about 23:55 WIB, with the workflow that sends an artifact as blob `4a81f46`: a file of one JSON value was sent; an empty file, a file of two values, a file that is not valid JSON and a file that does not exist each ended with exit 2 before `curl` was called; and a file that holds `null` was sent, which the gate answers with 400. To the POST, an answer 200 that passes ended with exit 0, an answer 200 that fails with exit 1, and 409, an answer of two JSON values, one with a label that is not a verdict label, and a `curl` that failed each with exit 2, without printing the body. With the workflow that only asks the gate, an answer that passes ended with exit 0, one that fails with two labels with exit 1, and 409 and an answer 200 that is not JSON each with exit 2.

A CI pipeline can ask whether an assessment of this project passes. Only a passing check resolves a finding. The pipeline sends one GET request with the token of the project and the id of one assessment. The gate fails while a finding of that assessment is "Confirmed conflict", "Revalidation required" or "Insufficient context", and passes otherwise. A GET only reads: it stores nothing, runs no check, and does not call Jira.

A pipeline can also send a new revision of one artifact of the assessment with a POST. ContextGuard checks it on the server, as "Update artifact and revalidate" does, and answers with the gate of the assessment after the checks. The pipeline sends the content of the artifact and nothing else: a verdict, evidence or any other field is refused, so only a check that ContextGuard runs itself can make a finding "Selected check passed" or "Confirmed conflict". What a POST records shows in the history of a finding as "CI pipeline". A POST does not call Jira and creates no work item. An assessment is imported in the app; a pipeline never imports.

### Set it up

1. In the project, choose Apps, then ContextGuard, then "Settings". The section "CI gate" is below the versions. Creating and revoking a token need "Administer projects".
2. Choose "Create token". The modal "Copy the token now" shows the token, and ContextGuard shows it only once. Copy it, then choose "Done". A project has one token at a time.
3. Copy the URL next to "Gate URL", and the id of the assessment that the pipeline asks about: the section lists every assessment of the project with its id.
4. In the repository on GitHub, store the URL as the secret `CONTEXTGUARD_GATE_URL`, the token as the secret `CONTEXTGUARD_TOKEN`, and the id as the variable `CONTEXTGUARD_ASSESSMENT_ID`.
5. Copy [examples/github-actions/contextguard-gate.yml](examples/github-actions/contextguard-gate.yml) to `.github/workflows/` in that repository. It asks the gate only.
6. To send an artifact and take the answer to it as the result, copy [examples/github-actions/contextguard-gate-with-artifact.yml](examples/github-actions/contextguard-gate-with-artifact.yml) instead. Store the name of the artifact, as the assessment shows it next to its findings, as the variable `CONTEXTGUARD_ARTIFACT_NAME`, and the path of its JSON file in the repository as the variable `CONTEXTGUARD_ARTIFACT_FILE`. The file holds one JSON value: a file that is empty or holds more than one ends the workflow with exit 2 before it sends anything.

### Send an artifact

The POST goes to the same URL, with the same `Authorization` header, the header `Content-Type: application/json`, no query, and this body, with exactly one artifact:

```json
{ "assessmentId": "a_…", "artifacts": [{ "name": "release-order", "resource": { "resourceType": "MedicationRequest", "…": "…" } }] }
```

ContextGuard validates the whole request before it writes anything. When the artifact differs from the revision that the assessment has, the new revision is checked with the first finding of the artifact and becomes the revision of every claim about it; when the rule of that finding is not one that ContextGuard evaluates, the revision still becomes the revision of the artifact, without a check. Then each finding of the artifact that is "Revalidation required" is checked, one after the other. Each check is the selected check of its finding. An artifact that did not change adds no check to a finding that is "Confirmed conflict" or "Selected check passed". A pipeline sends one artifact to one assessment; a gate over several artifacts of one build is not supported (see "Limits of the gate").

A finding whose rule ContextGuard does not evaluate gets no check. After a new revision it stays "Insufficient context" at that revision, with the explanation "This rule is outside the semantics ContextGuard evaluates. Review it manually.", and its history names "CI pipeline". It blocks the gate, as every "Insufficient context" does. No check resolves it, and neither does a work item that is Done: review the rule yourself, and for the gate to pass, import a bundle without that claim, which makes a new assessment, and store the id of the new assessment as `CONTEXTGUARD_ASSESSMENT_ID`.

### What the pipeline gets back

The example workflows end with exit 0 when the gate passes, 1 when it fails, and 2 when ContextGuard could not check the artifact or evaluate the gate. A POST is answered with the gate as a GET is, after its checks. The workflow that sends an artifact ends with the answer to its POST, and does not ask the gate again: another pipeline, or a revalidation in the app, can change the assessment right after the POST, and a later answer would be for that change and not for the artifact of the build. The workflow that only asks the gate answers for the assessment as it is stored when it asks, whoever wrote it last.

| HTTP status | Body | Exit |
| --- | --- | --- |
| 200 | `{"gate":"pass"}` | 0 |
| 200 | `{"gate":"fail","blocking":[…]}`, with the labels that block, in the order "Confirmed conflict", "Revalidation required", "Insufficient context" | 1 |
| 400 | `{"error":"The input failed validation."}` | 2 |
| 400 | `{"error":"Re-import this assessment to use the current rules."}` | 2 |
| 401 | `{"error":"The token is missing or not valid."}` | 2 |
| 404 | `{"error":"This item could not be found."}` | 2 |
| 405 | `{"error":"Use GET for the gate or POST for an artifact."}` | 2 |
| 409 | `{"error":"Another change was saved at the same time. Refresh and try again."}` | 2 |
| 413 | `{"error":"Too large. The limit is 100 KB."}` | 2 |
| 422 | `{"error":"Limit reached. Reset demo data to continue."}` | 2 |
| 500 | `{"error":"Stored data could not be read. A project admin can reset the demo data in Settings."}` | 2 |
| 500 | `{"error":"ContextGuard could not complete this request. Try again."}` | 2 |

- 400, "The input failed validation.": for a GET, the query is not one `assessmentId` of the form that ContextGuard gives, or it has another parameter. For a POST, the body is not JSON, has a field other than `assessmentId` and `artifacts`, has not exactly one artifact, or an artifact has a field other than `name` and `resource`; or the assessment has no artifact of that name, the resource is not a JSON object of the type of that artifact, or the request has a query.
- 400, "Re-import this assessment to use the current rules.": only for a POST. The assessment was imported under other rules of ContextGuard, so no check is recorded for it. Import its bundle again.
- 401: the request has no `Authorization` header with exactly one `Bearer` token of the right form, or the token is not active: it was never created, or it was revoked. Each of these gets the same answer.
- 404: the project of the token has no assessment with that id. The gate looks for the assessment in the project of the token only.
- 405: a method other than GET or POST.
- 409: another change was saved during the call: the artifact was moved to another revision, by another pipeline or from the page; the assessment or the evidence of its artifacts changed while the gate read them; or the project was reset. A POST is answered with 409 at once. A GET whose assessment or evidence changed reads again, twice at most, before it is; a GET during which the project was reset is answered with 409 at once. The gate never answers for an artifact that the call did not send. The verdicts of an answer are those of one moment: after its reads, the gate reads again each key that it found empty of the assessment, of the evidence logs of its artifacts and of the evidence records that those logs list, and answers only when each is still empty and the project was not reset meanwhile. This holds up to those checks at the end of the call: a change that is stored after them is not in the answer, and the next call judges it. Run the job again.
- 413: the body of a POST is larger than 110,000 bytes, or its resource is larger than 100,000 bytes, the limit of "Update artifact and revalidate".
- 422: the artifact, a finding or the assessment has no room for what a check would store, or a record would grow too large to store (see "Limits of the gate"). Nothing of that check is stored; the checks that finished before it in the same call stay.
- 500, "Stored data could not be read. A project admin can reset the demo data in Settings.": a stored value is not one that this version of ContextGuard writes, or the assessment names a finding that is not stored. The gate then judges none of its findings. A new import of the same bundle stores a missing finding again.
- 500, "ContextGuard could not complete this request. Try again.": also when the time for checks ran out (see "Limits of the gate").

The answer names no artifact, finding or project. The table holds the answers of the handler of the gate only. Forge, or a proxy on the way, can answer a request with another status and body before the handler does; the example workflows print only "ContextGuard could not evaluate the gate (HTTP <status>)." for a GET, or "ContextGuard could not check the artifact (HTTP <status>)." for a POST, and end with exit 2. They check the status before they print anything, and print an answer of 200 only when it is one of the two answers of the gate in the table.

### Demo

The sample cannot make the gate pass: its finding "Insufficient context" is one that no check resolves. The demo of the gate has a bundle of its own in `examples/pipeline-demo/`, which is synthetic like the sample.

1. In ContextGuard, choose "Import assessment bundle", paste the text of [examples/pipeline-demo/bundle.json](examples/pipeline-demo/bundle.json), and choose "Import". The assessment "Pipeline demo" opens with two findings on the same rule: stable-order is "Evidence retained", and release-order is "Revalidation required".
2. In Settings, copy the id of "Pipeline demo", and store it as the variable `CONTEXTGUARD_ASSESSMENT_ID`.
3. Run the workflow. The gate answers `{"gate":"fail","blocking":["Revalidation required"]}`, and the workflow ends with exit 1.
4. Choose "Inspect" for release-order, then "Update artifact and revalidate". Replace the text of "Artifact revision (JSON)" with the text of [examples/pipeline-demo/release-order.fixed.json](examples/pipeline-demo/release-order.fixed.json), then choose "Revalidate". The verdict becomes "Selected check passed".
5. Run the workflow again. The gate answers `{"gate":"pass"}`, and the workflow ends with exit 0.

"Run check" on release-order before step 4 makes it "Confirmed conflict", and the gate then fails on that label.

The pipeline can make step 4 itself. Put the text of `release-order.fixed.json` in a file of the repository, store its path as `CONTEXTGUARD_ARTIFACT_FILE` and `release-order` as `CONTEXTGUARD_ARTIFACT_NAME`, and run the workflow with the artifact in place of steps 4 and 5. The POST answers `{"gate":"pass"}`, the workflow ends with exit 0, and the history of release-order names "CI pipeline". Sending [examples/pipeline-demo/release-order.json](examples/pipeline-demo/release-order.json), the artifact of release-order as the bundle has it, checks release-order while it is "Revalidation required" and answers `{"gate":"fail","blocking":["Confirmed conflict"]}`; sent again, or after "Run check", it adds no check. The tests in `tests/ci/pipeline-demo.test.ts` take these steps through the import, the checks and the POST of the app, and read the answer of the gate after each.

### Limits of the gate

- The URL of the gate is a secret, as the token is. Whoever has the URL can send tokens to it. A token of the wrong form is refused before anything is read, but a call with a token of the right form reads app storage at least once, and every read counts against the budget that the page and the connector use too: Forge counts the reads of app storage of an installation in requests of 10 KB, at most 4000 a minute (Forge reference "KVS and Custom Entity Store limits").
- One GET that evaluates an assessment right after its import makes 26 get operations on app storage for the demo, 70 in 74 requests of 10 KB for the sample, and 146 for the largest bundle that an import takes. A call can get a key more than once, so these are operations, not keys. A check or a revalidation stores records that the gate reads, so the numbers grow after them: for the demo, a GET makes 28 get operations after the fix of release-order, and 28 after "Run check" of it. The tests in `tests/ci/reads-of-a-gate.test.ts` give these numbers; they take the size of a get as the length of its key and value, and what Forge counts as the size of an answer has not been measured.
- A POST makes get and set operations on app storage as well, and how many depends on what was stored before it. Right after the import of the demo, a POST of the fixed artifact of release-order makes 44 get and 10 set operations. In the order of builds of the demo, from right after the import: the first build, which sends `release-order.json`, makes 49 get and 7 set operations, and the second, which sends `release-order.fixed.json`, 46 get and 10 set. After "Run check" of release-order, a POST of its stored artifact makes 29 get operations and no set. Right after the import of the largest bundle, a POST of a changed artifact of it makes 166 get and 12 set operations. Each of these gets is smaller than 10 KB. The tests in `tests/ci/reads-of-a-post.test.ts` give these numbers. Forge counts the writes of app storage of an installation too, at most 4000 a minute.
- An artifact keeps 10 evidence records: its seeds and the results of its checks together. Each new revision adds one record for each finding of the artifact that is checked; a revision that was checked before adds none. In the demo, release-order has one seed, so the tenth new revision is answered with 422. After that, the assessment needs "Reset demo data" and a new import.
- A finding keeps 200 check runs, and the record of an assessment 300 revisions; each new revision of an artifact moves the record of its assessment once.
- One pipeline sends one artifact to one assessment. A gate over several artifacts of one build is not supported: each POST answers for the assessment after its own artifact, and nothing binds the answers of several POSTs, or of a later GET, to the revisions that one build sent.
- Use one assessment for each release branch. Two pipelines that send different revisions of the same artifact to one assessment move it back and forth. A call whose artifact was replaced before the checks at the end of the call is answered with 409; a replacement after them is judged by the next call.
- A work item that is being created when the gate changes its finding is called off before Jira is asked, if the finding no longer needs action. The app tries to store that it was called off three times; another change of the finding stored right before each try makes it fail. When four changes of the gate fall in that short time, the finding keeps "Creating…" without a work item, although its verdict no longer needs action; the verdict and the gate are not affected. One minute after the create began, "Check again" finds no work item and asks to choose "Create anyway", which is offered only for a finding that needs action. If the finding needs action again, "Create anyway" creates its work item with the label of the first try. Until then, only "Reset demo data" and a new import clear it. This has not been seen on a site.
- Forge gives a web trigger 55 seconds. A POST starts no check after 40 seconds from the start of the call; it is then answered with 500, and the checks that finished stay stored, so sending the artifact again goes on from there. A POST that reaches a limit keeps the checks that finished before it as well. The time of a call of the gate has not been measured on a site.
- A token does not expire. It stays valid until an admin revokes it in Settings; revoke it at once if it leaks. "Reset demo data" does not revoke it. After a revocation, a pipeline that uses the token gets 401 until a new token is stored in its secret.
- A token is shown once. If "Copy the token now" was closed before the token was copied, or the answer to "Create token" did not reach the page, revoke the token and create a new one.
- The logs of a public repository are public. The example workflows print the answers of the gate, which hold verdict labels only, and GitHub masks the values of secrets in its logs.
- The URL of the gate and the buttons of the token are shown only to users with "Administer projects". A user with "Browse projects" sees whether a token is active, and the ids of the assessments.
- The bundles that the gate evaluates and the artifacts that a pipeline sends must be synthetic and contain no patient data. ContextGuard does not detect or block patient data.

## The sample, artifact by artifact

"Load sample migration" imports seven synthetic MedicationRequest artifacts, one for each kind of result that the demo shows. Six of them have the claim `MedicationRequest.requester` on US Core 3.1.1 → 6.1.0. The seventh, case-t, has the claim `MedicationRequest.dosageInstruction` on the synthetic specification 1.0.0 → 2.0.0. The files are in `src/sample/fixtures/`, and `src/sample/sample-bundle.ts` puts them together with their evidence.

| Artifact | What it holds | Revisions | Verdict | Why |
| --- | --- | --- | --- | --- |
| plan-a | Intent `plan`, with a requester | 1 | Evidence retained | The check that was recorded against US Core 3.1.1 found one requester, and one requester also satisfies the rule of 6.1.0. |
| order-b | Intent `order`, with a requester | 1 | Evidence retained | The check that was recorded against 3.1.1 found one requester, which is what us-core-21 requires of an order in 6.1.0. |
| plan-c | Intent `plan`, without a requester | 1 | Selected check passed | Its check ran against 6.1.0, where a plan may have no requester, and it passed. |
| order-d | Intent `order`; revision 1 has a requester, revision 2 has none | 2 | Confirmed conflict | The check ran against 6.1.0 on revision 2 and failed, because us-core-21 requires a requester for an order. |
| order-e | Intent `order`, with a requester in both revisions; revision 2 adds a note | 2 | Revalidation required | The only check is of revision 1, and evidence applies to one artifact revision only. |
| integration-f | Intent `order`, with a requester | 1 | Insufficient context | The sample records that it is not known whether the claim applies to this integration, so the recorded check decides nothing. |
| case-t | Intent `order`, without a requester and without dosage instructions | 1 | Revalidation required | Its only evidence is a simulated partner test run that passed under 1.0.0, where 0..* allowed no dosage instructions, so it does not prove the 1..* of 2.0.0. |

No artifact of the sample has the verdict "Out of scope" (see "Limitations").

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
- The Teamwork Graph connector is optional. On the demo site Rovo Search displayed its documents, and Rovo Chat answered from them. It sends every finding with the permission "everyone", Rovo is behind ContextGuard by a time that has no upper limit, and a finding that is gone from ContextGuard stays in Rovo until an admin disconnects the connector; see "Limits of the connector".

## Architecture

```text
src/engine/     Pure rules: reads a StructureDefinition snapshot, compares two specifications,
                classifies the changes, and reconciles evidence with the target rule into a
                verdict, a reason code and a basis. No Forge import, no clock, no randomness.
src/app/        Pure use cases: import a bundle, evaluate, run a check, revalidate, and the state
                of a work item. Time and ids are injected; storage is an interface.
src/adapters/   Forge KVS repository (append-only revision log) and the Jira REST client, which
                calls Jira as the user.
src/resolvers/  Forge resolvers: they parse every payload with strict zod schemas, check the Jira
                project permissions of the caller, and map named errors to result codes. The
                project page has one resolver, and the panel of a work item has its own.
src/frontend/   UI Kit (@forge/react): the project page (Onboarding, Assessment, Finding,
                Settings) and the read-only panel on a Jira work item.
src/rovo/       The one read-only action of the Rovo agent, get-assessment-status.
src/connector/  The optional Teamwork Graph connector: it reads the findings of every project
                from app storage, maps each to one document through an allowlist of fields, and
                sends them to Teamwork Graph in the task that Atlassian is asked to run at a
                requested interval of 5 minutes, one sync of a connection at a time. It deletes
                none.
src/ci/         The CI gate: a web trigger that checks the token of a project, reads one
                assessment of that project, and answers whether it passes. A GET only reads; a
                POST first checks one artifact that the pipeline sends, as the page does.
src/sample/     The synthetic sample: artifacts, two published US Core profiles and two synthetic
                specifications.
```

Forge modules: `jira:projectPage` with the function `resolver`; `jira:issueContext`, the panel on a work item, with the function `issue-panel`, which only reads; `rovo:agent` and one `action` with the function `rovo-status`; `graph:connector` with the functions `connector-change` and `connector-task`; `webtrigger`, the CI gate, with the function `ci-gate`, which only reads for a GET and runs the checks of the artifact that a POST sends. Storage is Forge KVS (`@forge/kvs`). Scopes: `read:jira-work`, `write:jira-work`, `read:jira-user`, `storage:app`, and for the connector `read:object:jira`, `write:object:jira` and `delete:object:jira`. Atlassian requires the three for a Teamwork Graph connector; the connector calls nothing that deletes a document. The app calls no service outside Atlassian. The connector asks Atlassian’s GraphQL gateway for the host name of the site, and asks Jira as the app for its base URL only if the gateway gives none; it reads nothing else from Jira.

Forge reported the development deployments of version 3.0.0 (commit `bb92b43`, 18 December 2026), version 4.0.0 (commit `200d52d`), version 5.0.0 (commit `7a9eef4`), version 5.2.0 (commit `796b835`), version 5.6.0 (commit `0bb6f1f`), version 5.7.0 (commit `f3638a9`), version 5.8.0 (commit `f61ec21`, 20 December 2026) and version 5.9.0 (commit `deff04f`, 20 December 2026), and the production deployments of version 3.0.0 (commit `e3d9869`) and version 3.1.0 (commit `36c1284`), both on 20 December 2026, as eligible for the Runs on Atlassian program. Versions 5.0.0, 5.2.0, 5.6.0, 5.7.0 and 5.8.0 and production versions 3.0.0 and 3.1.0 ask for the seven scopes above. The commits after `36c1284` up to `684b4d5` change tests, documents, and comments in one script and in the configuration of the tests: `src/`, `manifest.yml`, `package.json` and `package-lock.json` are the same as at `36c1284`. The commits after `684b4d5` add the CI gate to `src/`, `manifest.yml`, tests, documents and examples, with the same scopes, `package.json` and `package-lock.json` as before. The commits after `4ac8385` add the POST of an artifact. Development version 5.9.0 was deployed from commit `deff04f`, which has it; Forge made it a minor version and asked for no approval. It is installed on no site, and the commits after `deff04f` are in no deployed version. Development version 5.8.0 was deployed from commit `f61ec21`, before the branch was rebased onto `684b4d5`; its `src/`, `manifest.yml`, `package.json` and `package-lock.json` are those of commit `f0fe475`. Forge made it a minor version and asked for no approval, and `forge lint` found no issues. It is installed on no site. The app calls no service outside Atlassian: the CI gate answers whoever calls its URL with one of its fixed answers, and the app stores data only in Forge storage.

The sample and a pasted bundle go through the same path: import, comparison of the two specifications, then reconciliation of the evidence. A verdict "Selected check passed" or "Confirmed conflict" comes only from a check that ContextGuard ran itself against the target rule.

## Where to start reading the code

- `src/engine/reconcile.ts`: the decision itself. From the target rule, whether the claim applies, and the evidence, it gives the verdict, the reason code and the basis.
- `src/app/assessment.ts`: the import of a bundle, which is the one path of the sample and of a pasted bundle, and the view of an assessment.
- `src/app/revalidate.ts`: running the selected check on a finding and revalidating a new artifact revision, with the order of the writes that keeps what is shown consistent.
- `src/resolvers/handlers.ts`: every function that the frontend calls, each with its payload schema, the permissions it needs, and the one place where named errors become result codes.
- `src/frontend/writes.ts`: the rule that the page sends one write at a time, and what it does with a write whose screen is gone.
- `src/rovo/actions.ts`: what the Rovo agent is given, which is codes and identifiers and no text that a bundle brought.
- `src/connector/map.ts` and `src/connector/sync.ts`: what the Teamwork Graph connector sends of a finding, which is the fields of an allowlist, and how it sends them: as an upsert in batches of at most 100, each after a read of the connection, which has to be the one that the run began with.
- `src/connector/lease.ts`, `src/connector/connection.ts` and `src/connector/sequence.ts`: why only one sync or change of a connection runs at a time, why a connection that was disconnected stays gone for a run that began before, and how a document gets its sequence number.
- `src/frontend/screens/IssuePanel.tsx` and `src/resolvers/issue-panel.ts`: the panel on a Jira work item and its read-only resolver.
- `src/ci/gate.ts` and `src/ci/tokens.ts`: the CI gate, which answers with one of a fixed set of answers, and its token, whose form is checked before anything is read and which is stored only as a hash. `src/ci/artifact.ts`: the POST of one artifact, validated whole before the first write and checked with `runCheck`, as "Update artifact and revalidate" checks it.


## License

The code of the app is licensed under the MIT License; see [LICENSE](LICENSE). The two US Core profiles in `src/sample/specs/us-core/` are published by HL7 under CC0-1.0 (see [docs/PROVENANCE.md](docs/PROVENANCE.md)).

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
