# ContextGuard's MCP tools

ContextGuard has an MCP server, `contextguard-mcp`, named "ContextGuard". It offers three tools, and each of them only reads: none creates a work item, runs a stored check, or changes a verdict.

| Tool | What it does | Data it reads | Example question |
| --- | --- | --- | --- |
| `check-medication-request` | Checks 1 to 8 FHIR R4 MedicationRequest resources against `MedicationRequest.requester` (with us-core-21) in US Core 3.1.1 and 6.1.0, and says per version whether each passes. | Only the resources it's given. It reads no Jira data and stores nothing. | "Does this MedicationRequest still pass the requester rule in US Core 6.1.0?" |
| `get-release-gate` | Says whether the newest assessment of a Jira project passes the release gate, which verdicts block it, and the next step for each finding that needs attention. | The newest ContextGuard assessment of the project, and the status of its work items in Jira. | "Can the release of project MHI go ahead?" |
| `get-assessment-status` | Reads the newest assessment of a Jira project as codes: verdicts, groups, reason codes, and the status of the work items. It's the same action that the Rovo agent uses, so the agent answers for the newest assessment too, whichever one is open on the page. | The newest ContextGuard assessment of the project, and the status of its work items in Jira. | "Which claims need action after the upgrade, and why?" |

Use synthetic or test data only. ContextGuard doesn't detect patient data.

## What each tool returns

Every tool answers with `ok: true` and its data, or with `ok: false` and a `message`.

### check-medication-request

The input `resourceJson` is the text of one MedicationRequest resource, a JSON array, a FHIR Bundle, or NDJSON containing up to eight MedicationRequest resources: the same text that "Import your data" takes. The text itself is at most 400 KB, where an import measures the JSON payload around it, and each resource has the limits of an import ([DEMO_WALKTHROUGH.md](DEMO_WALKTHROUGH.md#check-your-own-data)).

The tool runs its own deterministic check of the rule against both versions, on the text that it's given. It stores nothing and reads no assessment, unlike `get-release-gate` and `get-assessment-status`, which read the newest assessment that the project has stored.

```text
rule        claim "MedicationRequest.requester", and the rule of US Core 3.1.1 and of 6.1.0
results     one line per MedicationRequest:
              resource    its position, from 1
              intent      its intent, or "missing or not a FHIR code"
              requester   "present" or "missing"
              usCore311   "passes", "fails", or "cannot decide" with a reason
              usCore610   the same, for US Core 6.1.0
              summary     for example "Fails in US Core 3.1.1, passes in 6.1.0." for a plan
                          without a requester
skipped     the number of resources of other types
scope       "Checks one rule only: MedicationRequest.requester, with us-core-21 in US Core 6.1.0.
            It doesn't establish US Core or FHIR conformance. Nothing is stored."
```

A text that it can't take is answered with the message that the import would give, for example "Up to 8 MedicationRequest resources per import. This text has 9.", or with "Too large. The limit is 400 KB."

### get-release-gate

The input `projectKey` is the key of a Jira project. Leave it out to use the Jira project that is open.

```text
assessment      the name of the assessment, for one that ContextGuard built; otherwise
                "the newest assessment"
gate            "pass" or "blocked"
blocking        the verdict labels that block it, in the order "Confirmed conflict",
                "Revalidation required", "Insufficient context"
summary         the number of findings in each group, by the group's label
needsAttention  the findings that block the gate, each with its artifact, claim, verdict, reason
                and next step: those of "Confirmed conflict", then "Revalidation required", then
                "Insufficient context", 20 at most; the sample gives 4 of its 7 findings
scope           "Each verdict covers one selected claim on one artifact revision. ContextGuard
                doesn't establish US Core or FHIR conformance."
```

The artifacts of a pasted bundle are named by their place, as artifact-1, artifact-2 and so on, because a pasted name is the author's text.

### get-assessment-status

The input is the same `projectKey`. The answer holds ids, codes, numbers and identifiers only, and no text that a bundle brought: the assessment's id and origin, its specifications with their labels, the count of each group, the number of work items that are Done in Jira but not verified, and the findings that need action or context: those of the verdicts `CONFLICT`, then `REVALIDATE`, then `UNKNOWN`, 20 at most, each with its artifact, claim, verdict, group, reason code, basis, and its work item's key and Jira status category. The sample gives 4 of its 7 findings; the counts of the groups cover all of them.

### When a project can't be read

`get-release-gate` and `get-assessment-status` answer with one of these messages:

- "Project not found or not accessible."
- "No ContextGuard assessment in this project yet. Open ContextGuard in the project to load or import one."
- "No Jira project is known for this request. Ask the user for the Jira project key."

Any other failure gets "ContextGuard could not complete this request. Try again." `get-release-gate` reads the assessment as the CI gate does, so it gives that text where the CI gate answers `saved-at-the-same-time` or `stored-data-unreadable`: when the assessment changed during each of its reads, or names a finding that isn't stored. It answers for the assessment that is the newest when it answers: after it has read the assessment, it looks again for the newest assessment of the project, and when that is no longer the one it read, it chooses and reads again, twice at most, before it gives that text too. When Forge needs the user to allow access, the tool doesn't answer and the error goes back to Forge, as it does for the agent's action, so that Forge can ask the user for consent.

## Use it in Rovo Studio

Create a custom agent in Rovo Studio, and add tools from the ContextGuard MCP server to it. The agent then calls them as it calls any other tool. ContextGuard's own agent, "ContextGuard Assurance Agent", keeps its one action, `get-assessment-status`.

## Use it from a client outside Atlassian (Preview)

An admin turns this on in Atlassian Administration: choose Apps, then Sites, then the site, then "Connected apps", then ContextGuard. The client then connects to this endpoint:

```text
https://mcp.atlassian.com/forge/9233083f-73c1-4b40-b4f0-ed25259b0944
```

Tools that read Jira data, `get-release-gate` and `get-assessment-status`, ask the user for consent, and read only what that user may see. `check-medication-request` reads no Jira data.

## The manifest and app.rovo

The manifest has no `app.rovo` section yet. Atlassian’s documentation makes it required for a deploy from 5 January 2027, but the current Forge manifest validator doesn't accept it, so it's added once the validator takes it.
