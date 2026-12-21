# Architecture

```text
src/engine/     Pure rules: reads a StructureDefinition snapshot, compares two specifications,
                classifies the changes, and reconciles evidence with the target rule into a
                verdict, a reason code and a basis. No Forge import, no clock, no randomness.
src/app/        Pure use cases: import a bundle, evaluate, run a check, revalidate, and the state
                of a work item. It also reads pasted MedicationRequest resources and builds the
                bundle that imports them. Time and ids are injected; storage is an interface.
src/adapters/   Forge KVS repository (append-only revision log) and the Jira REST client, which
                calls Jira as the user.
src/resolvers/  Forge resolvers: they parse every payload with strict zod schemas, check the Jira
                project permissions of the caller, and map named errors to result codes. The
                project page has one resolver, and the panel of a work item has its own.
src/frontend/   UI Kit (@forge/react): the project page (Onboarding, Assessment, Finding,
                Settings) and the read-only panel on a Jira work item.
src/rovo/       The read-only action of the Rovo agent, get-assessment-status, and the two tools
                that only the MCP server offers: check-medication-request and get-release-gate.
src/connector/  The optional Teamwork Graph connector: it reads the findings of every project
                from app storage, maps each to one document through an allowlist of fields, and
                sends them to Teamwork Graph in the task that Atlassian is asked to run at a
                requested interval of 5 minutes, one sync of a connection at a time. It deletes
                none.
src/ci/         The CI gate: a web trigger that checks the token of a project, reads one
                assessment of that project, and answers whether it passes. A GET only reads; a
                POST first checks one artifact that the pipeline sends, as the page does.
src/sample/     The synthetic sample: artifacts, two published US Core profiles and two synthetic
                specifications, and four official US Core MedicationRequest examples.
```

Forge modules:

- `jira:projectPage`, with the function `resolver`.
- `jira:issueContext`, the panel on a work item, with the function `issue-panel`, which only reads.
- `rovo:agent`, with one action, `get-assessment-status`, and the function `rovo-status`.
- `rovo:mcp`, the MCP server, with three tools: `check-medication-request` (function `rovo-check`), `get-release-gate` (function `rovo-gate`) and `get-assessment-status`. Each is a GET action and changes nothing. See [MCP.md](MCP.md).
- `graph:connector`, with the functions `connector-change` and `connector-task`.
- `webtrigger`, the CI gate, with the function `ci-gate`, which only reads for a GET and runs the checks of the artifact that a POST sends. See [CI_GATE.md](CI_GATE.md).

Storage is Forge KVS (`@forge/kvs`). The scopes, and why the app needs each, are in the [README](../README.md#deploy-it-yourself). The app calls no service outside Atlassian: the CI gate answers whoever calls its URL with one of its fixed answers, and the app stores data only in Forge storage. The connector asks Atlassian’s GraphQL gateway for the host name of the site, and asks Jira as the app for its base URL only if the gateway gives none; it reads nothing else from Jira.

The sample, a pasted bundle and pasted MedicationRequest resources go through the same path: import, comparison of the two specifications, then reconciliation of the evidence. A verdict "Selected check passed" or "Confirmed conflict" comes only from a check that ContextGuard ran itself against the target rule.

## Where to start reading the code

- `src/engine/reconcile.ts`: the decision itself. From the target rule, whether the claim applies, and the evidence, it gives the verdict, the reason code and the basis.
- `src/app/assessment.ts`: the import of a bundle, which is the one path of the sample, of a pasted bundle and of pasted resources, and the view of an assessment.
- `src/app/resource-intake.ts`: how the text of "Import your data" becomes MedicationRequest resources: one resource, an array, a FHIR Bundle or NDJSON, with the limits of an import and the messages that refuse a text.
- `src/app/resource-bundle.ts`: the bundle that the server builds from those resources, with the bundled US Core pair, one artifact for each resource, and one check that the server runs on each.
- `src/sample/us-core-pair.ts`: the two published US Core MedicationRequest profiles as the spec pair of an import.
- `src/app/revalidate.ts`: running the selected check on a finding and revalidating a new artifact revision, with the order of the writes that keeps what is shown consistent.
- `src/resolvers/handlers.ts`: every function that the frontend calls, each with its payload schema, the permissions it needs, and the one place where named errors become result codes.
- `src/frontend/writes.ts`: the rule that the page sends one write at a time, and what it does with a write whose screen is gone.
- `src/rovo/actions.ts`: what the Rovo agent is given, which is codes and identifiers and no text that a bundle brought.
- `src/rovo/check-tool.ts`: the MCP tool that checks MedicationRequest resources against both US Core versions, without reading Jira or storing anything.
- `src/rovo/gate-tool.ts`: the MCP tool that gives the release gate of a project's newest assessment. It reads the assessment at one moment, as a GET of the CI gate does, and builds its summary and its list of findings from that same read. After the read it looks for the newest assessment again, and chooses and reads again when that has changed.
- `src/connector/map.ts` and `src/connector/sync.ts`: what the Teamwork Graph connector sends of a finding, which is the fields of an allowlist, and how it sends them: as an upsert in batches of at most 100, each after a read of the connection, which has to be the one that the run began with.
- `src/connector/lease.ts`, `src/connector/connection.ts` and `src/connector/sequence.ts`: why only one sync or change of a connection runs at a time, why a connection that was disconnected stays gone for a run that began before, and how a document gets its sequence number.
- `src/frontend/screens/IssuePanel.tsx` and `src/resolvers/issue-panel.ts`: the panel on a Jira work item and its read-only resolver.
- `src/ci/gate.ts` and `src/ci/tokens.ts`: the CI gate, which answers with one of a fixed set of answers, and its token, whose form is checked before anything is read and which is stored only as a hash. `src/ci/artifact.ts`: the POST of one artifact, validated whole before the first write and checked with `runCheck`, as "Update artifact and revalidate" checks it. `src/ci/reads-of-one-moment.ts`: how a view is read at one moment, which a GET of the CI gate, the MCP tool and the page of an assessment share. The page shows `Release gate: unavailable` when its reads never held at one moment.
