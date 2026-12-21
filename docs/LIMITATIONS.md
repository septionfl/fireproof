# Supported scope and limitations

## Supported scope

ContextGuard evaluates the claims of its registry and nothing else. The screen "Settings" shows the same list.

| Profile | Element | What is evaluated |
| --- | --- | --- |
| US Core MedicationRequest (`http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest`), 3.1.1 → 6.1.0 | `MedicationRequest.requester` | Cardinality, and the invariant us-core-21 |
| Synthetic MedicationRequest (`https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest`), 1.0.0 → 2.0.0 | `MedicationRequest.dosageInstruction` | Cardinality |

us-core-21 is the one invariant that is evaluated. In US Core 6.1.0 the requester is 0..1, and us-core-21 requires it when `MedicationRequest.intent` is one of order, original-order, reflex-order, filler-order, instance-order. In US Core 3.1.1 the requester is 1..1. So the official change is a relaxation, and the sample reports it as one. The tightening in the sample (case-t) is a synthetic specification, labelled as synthetic; see [CASE_T.md](CASE_T.md).

## Limitations

- Checks cardinality and selected invariants only. Doesn't evaluate slicing, choice elements, terminology bindings, Must Support, or general FHIRPath. Doesn't establish US Core or FHIR conformance. Evidence applies to this artifact revision only.
- An assessment covers the registered claims only. Other changes of a specification are listed as "Not evaluated by ContextGuard", and a claim on a rule outside the registry gets "Insufficient context" with "This rule is outside the semantics ContextGuard evaluates. Review it manually."
- "Import your data" takes FHIR R4 MedicationRequest resources only, and checks one claim of them: `MedicationRequest.requester`, with us-core-21, on the bundled US Core 3.1.1 → 6.1.0 pair. Resources of other types are skipped. Any other profile, element or resource type needs an assessment bundle; see [BUNDLE_FORMAT.md](BUNDLE_FORMAT.md).
- The app doesn't detect patient data. Use synthetic or test data only.
- The Jira create screen must allow the Labels field.
- ContextGuard reconciles work-item creation through a correlation label before retrying; it can't guarantee exactly-once creation.
- Jira status is shown for up to 100 ContextGuard work items per project.
- A finding has one work item. A new work item for a later artifact revision isn't supported; a work item that was created for an earlier revision is shown with "Created for an earlier artifact revision." and isn't counted under "Done in Jira, not verified".
- Records are stored as an append-only revision log using KVS FAIL_IF_EXISTS. The latest-revision hint and the active-dataset pointer are last-write-wins hints; readers search forward, so they never return an older revision.
- App storage has no transactions. After a failure, or when two people write at the same time, a request can end with "Another change was saved at the same time. Refresh and try again.", and records that are no longer used can stay in app storage until a reset.
- Reset demo data starts a fresh dataset. Earlier records stay in app storage but are no longer shown.
- A reset doesn't cancel a Jira operation that is under way. A work item that is created during a reset stays in Jira with its label, but isn't linked to a finding.
- Scope exclusion (the verdict "Out of scope") is supported by the engine, but there's no screen yet to record an approved scope exclusion.
- A specification that is imported in a pasted bundle is labelled "Custom specification (source not verified)". Admin-attested evidence is labelled as such and isn't independently verified by ContextGuard.
- Imported evidence in the sample data is simulated, and is labelled "Simulated external evidence".
- A bundle import takes at most 400 KB, 8 artifacts, 16 mappings and 32 evidence seeds. An import of resources takes at most 8 MedicationRequest resources of 100 KB each, and 400 KB in all. An artifact keeps at most 10 evidence records, an artifact revision for a revalidation is at most 100 KB, and a project keeps at most 10 assessments. At a storage limit the app answers "Limit reached. Reset demo data to continue."
- Status messages and the waiting indicator aren't announced to screen readers as live regions; Forge UI Kit gives no control over this.
- The Rovo agent and the MCP tools are read-only, and need Rovo on the site. MCP clients outside Atlassian are a Preview feature that an admin turns on; see [MCP.md](MCP.md).
- The Teamwork Graph connector is optional. It sends every finding with the permission "everyone", Rovo is behind ContextGuard by a time that has no upper limit, and a finding that is gone from ContextGuard stays in Rovo until an admin disconnects the connector; see [TEAMWORK_GRAPH.md](TEAMWORK_GRAPH.md).
- The CI gate has limits of its own, among them a token that doesn't expire and one artifact per POST; see [CI_GATE.md](CI_GATE.md#limits-of-the-gate).

## Known follow-ups

- **Whether `read:jira-user` is still needed.** No Jira REST call of the app needs it; the history of a finding shows people with UI Kit's `User` component. Removing a scope needs a major version of the app, which every admin has to approve again, so it's left as it is until that's checked.
- **Forge dependency upgrades.** `npm audit --omit=dev` reports advisories in packages under `@forge/bridge` and `@forge/react`. The fixes that npm suggests are major versions of those packages, which haven't been tested with ContextGuard.
- **`app.rovo`.** The manifest has no `app.rovo` section yet, because the current Forge manifest validator doesn't accept it. Atlassian’s documentation makes it required for a deploy from 5 January 2027; it's added once the validator takes it.
