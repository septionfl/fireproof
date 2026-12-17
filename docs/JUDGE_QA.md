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

The 50 cases are F01–F50. `npx vitest run` on 17 December 2026 ran 49 test files with 1886 tests, and all passed. One of those tests imports the bundle of the README through the same handler as the app.

## 5. How do you know old evidence is trustworthy?

Only checks run by ContextGuard's current evaluator can confirm or refute a rule. External results count only when a project admin attests them with an execution reference, and they are labelled "admin-attested, not independently verified". For supported, applicable claims, no evidence gives "Revalidation required". If evidence exists but none of it is trusted and complete, the result is "Insufficient context". Imported external results need an execution reference.

## 6. Does AI decide compliance?

No. Verdicts are deterministic; the Rovo agent only translates the codes.

## 7. How much time does it save?

Not measured, so not claimed. What ContextGuard offers is coordination, and findings that are resolved only on new evidence.

## 8. Does it handle patient data?

It is designed for synthetic test data only. It does not detect or block patient data; the import screen warns against it. Resolver logs exclude request payloads.
