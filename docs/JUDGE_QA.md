# Judge Q&A

Short answers to the questions a judge is likely to ask about Fireproof. The app is described in the [README](../README.md), its limits in [LIMITATIONS.md](LIMITATIONS.md), and the walkthrough in [DEMO_WALKTHROUGH.md](DEMO_WALKTHROUGH.md).

## 1. Why not just rerun the FHIR Validator or Inferno?

When a check is cheap, rerun it; Fireproof's selected check is one click. The hard cases are evidence that is expensive or not re-runnable (partner test runs, manual QA sign-off, certification sessions), and knowing which Jira work an upgrade touches. A validator reports the current state of a resource; it does not say which prior sign-offs still hold, it does not open or track remediation, and it does not stop "Done" from being read as "verified".

## 2. What is new compared with traceability tools?

Traceability, baselines and suspect links already exist. The difference is deciding per claim whether stored evidence still proves the new rule (including conditional rules such as us-core-21), with a stated reason and basis, and treating a finding as resolved only on new evidence, whatever the Jira status says.

## 3. Did the official change cause a regression?

No. The requester change is a relaxation, and Fireproof reports it as one. The tightening in the sample is synthetic and labelled as such.

## 4. Is the demo hard-coded?

No. The sample, a pasted bundle and pasted MedicationRequest resources go through the same import path. Paste the bundle in [DEMO_WALKTHROUGH.md](DEMO_WALKTHROUGH.md#the-sample-isnt-hard-coded), or your own resources, to see other verdicts. Use synthetic or test data only. The repository's tests include 50 defined cases, F01–F50, and import that bundle and the official HL7 examples through the same handlers as the app.

## 5. How do you know old evidence is trustworthy?

Only checks run by Fireproof's current evaluator can confirm or refute a rule. External results count only when a project admin attests them with an execution reference, and they are labelled "Admin-attested external evidence". When a verdict rests on them, its explanation says that they are not independently verified by Fireproof. For supported, applicable claims, no evidence gives "Revalidation required". If evidence exists but none of it is trusted and complete, the result is "Insufficient context". Imported external results need an execution reference.

## 6. Does AI decide compliance?

No. Verdicts are deterministic; the Rovo agent only translates the codes.

## 7. How much time does it save?

That hasn't been measured, so no figure is claimed. Fireproof shows which evidence still holds and which claims need a new check, and it keeps a finding open until a check passes.

## 8. Does it handle patient data?

It is designed for synthetic or test data only. It doesn't detect or block patient data, and the import screen and the MCP tool warn against it. What you import stays in your site's Forge storage; the app calls no service outside Atlassian. Resolver logs exclude request payloads.

## 9. Can the findings be found in Rovo Search?

Yes, with the optional Teamwork Graph connector. On a demo site, Rovo Search displayed its documents and Rovo Chat answered from them. Each finding is one document with its verdict, claim, work item key and the time of its last check, and no artifact content or person. Documents are visible to everyone in the workspace, and a finding that's gone stays until an admin disconnects the connector. See [TEAMWORK_GRAPH.md](TEAMWORK_GRAPH.md).

## 10. Can I try it with my own data?

Yes. Choose "Import your data", paste one to eight FHIR R4 MedicationRequest resources (one resource, an array, a Bundle, or NDJSON), and choose "Import and check". Fireproof checks the requester rule of US Core 6.1.0, or records a check against 3.1.1. A bundle ([BUNDLE_FORMAT.md](BUNDLE_FORMAT.md)) brings your own specifications and evidence, but can't add a rule: other claims get "Insufficient context", for review by hand. Use synthetic or test data only.

## 11. How do agents outside Jira use it?

Through Fireproof's MCP server. Its tools check MedicationRequest resources against both US Core versions, give a project's release gate, and read an assessment's status; all of them only read. A Rovo Studio agent can add them, and an admin can let a client outside Atlassian connect (Preview). See [MCP.md](MCP.md).
