# Judge Q&A

Short answers to the questions a judge is likely to ask about ContextGuard. The app, its limits and the walkthrough are in the [README](../README.md).

## 1. Why not just rerun the FHIR Validator or Inferno?

When a check is cheap, rerun it; ContextGuard's selected check is one click. The hard cases are evidence that is expensive or not re-runnable (partner test runs, manual QA sign-off, certification sessions), and knowing which Jira work an upgrade touches. A validator reports the current state of a resource; it does not say which prior sign-offs still hold, it does not open or track remediation, and it does not stop "Done" from being read as "verified".

## 2. What is new compared with traceability tools?

Traceability, baselines and suspect links already exist. The difference is deciding per claim whether stored evidence still proves the new rule (including conditional rules such as us-core-21), with a stated reason and basis, and treating a finding as resolved only on new evidence, whatever the Jira status says.

## 3. Did the official change cause a regression?

No. The requester change is a relaxation, and ContextGuard reports it as one: no false alarm. The tightening shown is clearly labelled synthetic.

## 4. Is the demo hard-coded?

Sample and custom input go through the same import path; paste the bundle from the README to see different verdicts; 50/50 defined test cases pass in the repository.

The 50 cases are F01–F50. `npx vitest run` on 20 December 2026 ran 68 test files with 2330 tests, and all passed. One of those tests imports the bundle of the README through the same handler as the app.

## 5. How do you know old evidence is trustworthy?

Only checks run by ContextGuard's current evaluator can confirm or refute a rule. External results count only when a project admin attests them with an execution reference, and they are labelled "admin-attested, not independently verified". For supported, applicable claims, no evidence gives "Revalidation required". If evidence exists but none of it is trusted and complete, the result is "Insufficient context". Imported external results need an execution reference.

## 6. Does AI decide compliance?

No. Verdicts are deterministic; the Rovo agent only translates the codes.

## 7. How much time does it save?

Not measured, so not claimed. What ContextGuard offers is coordination, and findings that are resolved only on new evidence.

## 8. Does it handle patient data?

It is designed for synthetic test data only. It does not detect or block patient data; the import screen warns against it. Resolver logs exclude request payloads.

## 9. Can the findings be found in Rovo Search?

On the demo site, with the app's optional Teamwork Graph connector connected, development version 5.0.0 completed three scheduled syncs, each with seven documents accepted and none rejected. Rovo Search displayed connector documents, and a result title changed from (MHI-3) to (MHI-4) after revalidation. Rovo Chat answered from connector documents without naming the artifacts: it found two findings that need action, "Confirmed conflict" and "Revalidation required", both of the claim "Who requested the medication", and said that it could not tell their artifacts apart, because the documents carry no name of an artifact. That is a stated limit of the connector: the name of an artifact is not sent. Development version 5.2.0, which sends all documents of a sync with one number of that sync, completed one scheduled sync with seven documents accepted and none rejected. On 20 December two more scheduled syncs of the development installation on the demo site, at 08.22 and 08.55 WIB (UTC+7), each had seven documents accepted and none rejected; the version of each run was not recorded. The intervals observed between syncs varied from about 20 to 33 minutes; that is an observation, not a guarantee. On 20 December at 14.47 WIB, production version 3.0.0 was deployed from commit `e3d9869`, which has the code of the connector of commit `f3638a9`, and Forge reported it as eligible for the Runs on Atlassian program. The production version was installed on the demo site, and the connector was connected at 14.58 WIB; its step at Connect (`onConnectionChange`) ran without an error. The first sync, at 14.59 WIB, had no document accepted, because the sample had not been loaded yet. The syncs at 15.19 and 15.39 WIB, about 20 minutes apart, each had seven documents accepted and none rejected. The commits after `e3d9869` up to `36c1284` change the comments throughout `src/` without changing the compiled code, move two helpers, used by tests and one development script, from `src/` to `tests/`, and change the connector: it no longer supports the obsolete storage forms of development versions, which it treats as unreadable or ignores, and it reads every record that production version 3.0.0 wrote. On 20 December at about 17.20 WIB, production version 3.1.0 was deployed from commit `36c1284`, and Forge reported it as eligible for the Runs on Atlassian program. The first scheduled sync after that, at 17.39 WIB and about 20 minutes after the deployment, had seven documents accepted, none rejected, and no project or finding that could not be read. Its line in the log does not name the version that ran it; the result is consistent with version 3.1.0 reading the state that version 3.0.0 stored. The sync at 17.19 WIB ran before or at the time of the deployment and is not counted as a run of version 3.1.0. The commits after `36c1284` change tests, documents, and comments in one script and in the configuration of the tests: `src/`, `manifest.yml`, `package.json` and `package-lock.json` are the same as at `36c1284`. Development version 5.7.0, deployed from commit `f3638a9`, was reported eligible as well; no sync of it has been recorded. A disconnect of the code of commit `f3638a9` or later has not been recorded on a tenant. The change of the title shows that a result in Rovo Search can change after a sync; it does not show that the verdict label of the same document changes. That, and who can see the documents across the permissions of Jira projects, are not shown yet. What the connector does is in the README under "Rovo Search and Chat (Teamwork Graph)", with the steps to connect it: it sends each finding as a document with its verdict, its claim, the key of its work item and the time of its last check. Its limits are stated there. The four that matter most: the documents are sent with the permission "everyone", because Jira project permissions are not copied; the connector removes no document, so a finding that is gone from ContextGuard stays in Rovo until an admin disconnects the connector; Rovo is behind ContextGuard, and 5 minutes is the interval that the connector asks for, not a limit, because the time of a sync, a sync that fails or is tried again, and the time that Rovo needs to index a document all add to it, and Atlassian decides when a sync runs (the observed intervals varied from about 20 to 33 minutes); and the documents do not carry "Done in Jira, not verified". No artifact content and no name or e-mail address of a person is sent.
