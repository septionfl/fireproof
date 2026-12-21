# ContextGuard — FHIR change assurance for Jira

When a FHIR specification changes, ContextGuard tells you which integrations still pass — and blocks the release until a real check proves it. Blocking a release requires a CI pipeline that enforces the gate. Retained evidence, including approved external evidence, can satisfy a claim without a new check. ContextGuard is an Atlassian Forge app for Jira. It decides, claim by claim, whether recorded evidence still holds, and only a passing check closes a finding.

The sample and the examples are synthetic data or official HL7 examples, and the US Core specifications are the official HL7 files; see [docs/PROVENANCE.md](docs/PROVENANCE.md).

## Try it in five minutes

[Install ContextGuard](https://developer.atlassian.com/console/install/9233083f-73c1-4b40-b4f0-ed25259b0944?signature=AYABeIr9bjuHvEB%2BxN4N8%2BR86fMAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBijLmbhMa8wr2z5vcLMnytwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDITqKUy3LzM1lI8ZhAIBEIA7aPTGGzH3PWomqhCOa5EXwNI2xj0%2Bbu%2B6AvObVWJ6tAMxvEfkbatBxgNinpwvX53gSACV3%2BbFBUE0EpIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgEGicFQdYUXIr9z8ccABaAxAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMUWad8YhIpTm33ibUAgEQgDvifDmDBoxc%2BWmyRyWo%2BSQYVI98mFRJGlDLOPtntqSVA96kJJLFBAWuKVXCLbMD2TF5XoGfuiUM%2BBR3EwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATDNDcc73LUQUv%2BY3YgsS1YAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyh1JKZ0NXKnVLyuMECARCAO1m3T13QhaA4%2Ffs9KQyEAs%2FnDF6m%2BjsOoEChK60VuRv9QVr%2BOslM%2F3OpzYZ2Qag52eYIEH5SS345r0EGAgAAAAAMAAAQAAAAAAAAAAAAAAAAAArFgniwnMNyU%2BaAUvGSJzP%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJSWaA7BsZPLKOKT2em3ZdSTVkvqginUmRppa5I6b%2BC8nN23SMAxI7o2APXk4WBuuy%2F5qQPI4uDXFZdNGyKZxjoIPQ%3D&product=jira) — Jira only; choose your own site. Installing from the link needs an admin of that Jira site.

Use a Jira project that has no ContextGuard data yet, because the sample is offered only in a project without an assessment. In it you need "Browse projects" and "Administer projects". A project that has data can start again with `Reset demo data` in `Settings`; read what a reset does first, in [docs/DEMO_WALKTHROUGH.md](docs/DEMO_WALKTHROUGH.md#the-sample-step-by-step).

1. Install it, open that project, then choose Apps → ContextGuard. If Jira asks you to allow access for the app, allow it.
2. **Try the sample.** Choose `Load sample migration (US Core 3.1.1 → 6.1.0)`. The assessment "Meridian sample migration" opens with `Release gate: blocked`, four cards that count the findings by group, and a table of seven findings, each with its verdict, why it has it, and the next step. Choose `Inspect` on a row to open a finding, then `Assessments` to go back to the assessment.
3. **Check your own MedicationRequest.** Use synthetic or test data only. Choose `Import your data`, then `Use example: Axid order`, then `Import and check`. The new assessment shows `Selected check passed`. Choose `Import your data` again, use the same example, remove its `requester` block from the text, and choose `Import and check`: this time the finding is `Confirmed conflict`.
4. **Optional.** Gate your releases from a CI pipeline ([docs/CI_GATE.md](docs/CI_GATE.md)), choose `Ask the Assurance Agent` on an assessment (the site needs Rovo), or call ContextGuard's MCP tools from a Rovo agent or another client ([docs/MCP.md](docs/MCP.md)). A pipeline and the MCP tools take data of your own too: use synthetic or test data only.

To close a finding of the sample, go back to it first: in the list `Assessments` above the assessment, choose the entry that begins with "Meridian sample migration". Then open case-t with `Inspect`, choose `Run check` (it becomes `Confirmed conflict`), then `Update artifact and revalidate`. Replace the text with this fixed artifact, which is `src/sample/fixtures/case-t.fixed.json`, and choose `Revalidate`:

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

The verdict becomes `Selected check passed`. Every screen of the demo, step by step, is in [docs/DEMO_WALKTHROUGH.md](docs/DEMO_WALKTHROUGH.md).

Permissions inside the app follow the Jira project. Reading needs "Browse projects". Loading the sample, importing, running a check, revalidating and resetting need "Administer projects". Creating a work item needs "Browse projects" and "Create issues", and the project's create screen must have the field Labels. The walkthrough also moves a work item to Done in Jira, which needs Jira's "Transition issues".

## What it does

An integration team has verification evidence for its FHIR artifacts: check results, partner test runs, sign-offs. When the specification is upgraded (the sample is US Core 3.1.1 → 6.1.0), ContextGuard decides for each selected claim on each artifact revision whether that evidence still proves the target rule.

- It compares the source and the target specification, lists the change events, and gives every claim a verdict with its reason and the basis of its evidence.
- Import your own data: paste FHIR R4 MedicationRequest resources, and ContextGuard checks them against US Core right away. Or paste an assessment bundle with your own specifications, artifacts and evidence for the claims that ContextGuard evaluates; a bundle can't add a rule ([docs/BUNDLE_FORMAT.md](docs/BUNDLE_FORMAT.md)). Use synthetic or test data only.
- The release gate: an assessment passes only when no finding needs action or context. The app shows it on the assessment, a CI pipeline asks it with a token, and an agent asks it through MCP. Blocking a release requires a CI pipeline that enforces the gate. Retained evidence, including approved external evidence, can satisfy a claim without a new check.
- On request, it runs the selected check of a finding, and creates a Jira work item for it.
- Only a passing check resolves a finding. A work item that's moved to Done doesn't: the assessment counts it under "Done in Jira, not verified", and ContextGuard doesn't change the work item's status in Jira.
- On a work item that ContextGuard created, the ContextGuard panel shows the finding: its verdict, whether the work item is Done in Jira but not verified, and when a passing check resolved it.
- A read-only Rovo agent, "ContextGuard Assurance Agent", explains the results of the open project. It can't change them.
- Optional: a Teamwork Graph connector sends every finding to Teamwork Graph as a document, so Rovo Search can find it and Rovo Chat can refer to it ([docs/TEAMWORK_GRAPH.md](docs/TEAMWORK_GRAPH.md)).

The six verdicts, as the app labels them:

| Verdict | Group | Meaning |
| --- | --- | --- |
| Evidence retained | Evidence still valid | Earlier evidence still proves the target rule for this claim and artifact revision. |
| Selected check passed | Evidence still valid | ContextGuard ran the selected check against the target specification on this artifact revision, and it passed. |
| Revalidation required | Needs action | The recorded evidence does not prove the target rule for this artifact revision, or the artifact changed after the evidence was recorded. |
| Confirmed conflict | Needs action | ContextGuard ran the selected check against the target specification on this artifact revision, and it failed. |
| Insufficient context | Needs context | ContextGuard cannot decide the claim from what is recorded, for example because the evidence is not trusted, observations disagree, or it is not known whether the claim applies. |
| Out of scope | Excluded by approved scope | An approved scope record excludes this claim. |

## What it checks, and what it doesn't

ContextGuard evaluates two claims, the ones that Settings lists:

- Who requested the medication: `MedicationRequest.requester` in US Core MedicationRequest, 3.1.1 → 6.1.0. It checks the cardinality and the invariant us-core-21: in 6.1.0 the requester is required when `MedicationRequest.intent` is order, original-order, reflex-order, filler-order or instance-order.
- Dosage instructions: `MedicationRequest.dosageInstruction` in the synthetic sample profile, 1.0.0 → 2.0.0. It checks the cardinality.

It doesn't evaluate slicing, choice elements, terminology bindings, Must Support, or general FHIRPath. Other changes of a specification are listed for you to review, and a claim on a rule outside these gets "Insufficient context". It doesn't establish US Core or FHIR conformance. Each verdict covers one selected claim on one artifact revision.

Use synthetic or test data only. ContextGuard doesn't detect patient data. What you import stays in your site's Forge storage, and the app calls no service outside Atlassian. More in [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## How it works

```text
engine → app → adapters / resolvers → frontend
               ci, rovo, connector

src/engine/     pure rules: compares two specifications, runs a check, decides a verdict
src/app/        pure use cases: import, evaluate, check, revalidate
src/adapters/   Forge storage, and Jira called as the user
src/resolvers/  the page's backend: strict input schemas and Jira project permissions
src/frontend/   UI Kit: the project page and the panel on a work item
src/ci/         the CI gate, a web trigger
src/rovo/       the agent's action and the MCP tools, all read-only
src/connector/  the optional Teamwork Graph connector
```

Everything runs on Atlassian: Forge functions, Forge storage, and Jira's REST API. There's no external backend and no egress. The CI gate is a Forge web trigger whose answers are fixed in the manifest. Blocking a release requires a CI pipeline that enforces the gate. Verdicts come from deterministic code, and no AI decides them: the agent and the MCP tools only read and report them. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

The production version, 3.5.0, is eligible for Atlassian's Runs on Atlassian program.

## Deploy it yourself

You need Node.js 24 LTS, the Forge CLI (`npm install -g @forge/cli`), an Atlassian account with an API token, and a developer site. The tests, the typecheck and the lint need Node.js 22.13 or a later 22, or Node.js 24, as ESLint, Vite and Vitest state in `package-lock.json`. The Forge CLI states its own versions: 16.2 takes Node.js 24 from 24.22.1. How to create the API token is in Atlassian's [Forge getting started guide](https://developer.atlassian.com/platform/forge/getting-started/).

1. `git clone https://github.com/septionfl/contextguard.git`, then `cd contextguard`.
2. `npm ci`
3. `forge login`. Run it yourself in your own terminal; it asks for the e-mail address of your Atlassian account and the API token.
4. `forge register`. It replaces `app.id` in `manifest.yml` with an app of your own.
5. `forge deploy -e development`
6. `forge install --product jira --site <your-site>.atlassian.net -e development`

The scopes in `manifest.yml`, and why the app needs each:

| Scope | Why |
| --- | --- |
| `read:jira-work` | Read the caller's permissions in the project, the project, the work item types it can create, and the status of ContextGuard's work items. |
| `write:jira-work` | Create a work item for a finding. |
| `read:jira-user` | The history of a finding shows who took each step with UI Kit's `User` component. No Jira REST call of the app needs it. |
| `storage:app` | Store assessments, evidence, findings, CI token hashes and the connector's state in Forge storage. |
| `read:object:jira`, `write:object:jira`, `delete:object:jira` | The Teamwork Graph connector. Atlassian's manifest reference lists all three as required for a connector; the connector deletes no document. |

## Develop

```text
npm ci
npm test
npm run typecheck
npm run lint
npm run schema:bundle
```

`npm test` runs the whole suite, including the 50 defined regression cases F01–F50 and the property tests. `npm run schema:bundle` writes [docs/assessment-bundle.schema.json](docs/assessment-bundle.schema.json) from the bundle schema, and a test fails when the committed file differs. GitHub Actions runs the typecheck, the lint and the tests on every push and pull request.

## Documentation

- [docs/DEMO_WALKTHROUGH.md](docs/DEMO_WALKTHROUGH.md): the demo screen by screen, and how to check your own data.
- [docs/SAMPLE.md](docs/SAMPLE.md): the seven artifacts of the sample, and why each gets its verdict.
- [docs/BUNDLE_FORMAT.md](docs/BUNDLE_FORMAT.md): every field of an assessment bundle, with a template.
- [docs/CI_GATE.md](docs/CI_GATE.md): ask the release gate from a CI pipeline, and send it an artifact.
- [docs/MCP.md](docs/MCP.md): the three MCP tools, in Rovo Studio and in other clients.
- [docs/TEAMWORK_GRAPH.md](docs/TEAMWORK_GRAPH.md): the optional connector, what it sends, and its limits.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the layers, the Forge modules, and where to start reading the code.
- [docs/LIMITATIONS.md](docs/LIMITATIONS.md): what ContextGuard doesn't do.
- [docs/JUDGE_QA.md](docs/JUDGE_QA.md): short answers to likely questions.
- [docs/PROVENANCE.md](docs/PROVENANCE.md): the source and checksum of every copied HL7 file.
- [docs/CASE_T.md](docs/CASE_T.md): why the sample's tightening is synthetic.

## License

The code of the app is licensed under the MIT License; see [LICENSE](LICENSE). The two US Core profiles in `src/sample/specs/us-core/` and the four US Core examples in `src/sample/examples/us-core/` are published by HL7 under CC0-1.0 (see [docs/PROVENANCE.md](docs/PROVENANCE.md)).

## Data and attribution

HL7® and FHIR® are registered trademarks of Health Level Seven International. Use does not constitute endorsement by HL7.

The two US Core MedicationRequest profiles in `src/sample/specs/us-core/` are unchanged copies from the packages `hl7.fhir.us.core` 3.1.1 and 6.1.0, and the four MedicationRequest examples in `src/sample/examples/us-core/` are unchanged copies from `hl7.fhir.us.core` 6.1.0 (licence CC0-1.0). Their sources and checksums are in [docs/PROVENANCE.md](docs/PROVENANCE.md). The specifications in `src/sample/specs/synthetic/`, every artifact and every evidence record of the sample are written for this project and are synthetic.
