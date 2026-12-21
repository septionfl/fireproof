# Assessment bundle format

An assessment bundle is one JSON document that holds a specification change, your artifacts, the evidence that you already have for them, and the claims to assess. Paste it under `Import your data`, on the tab `Assessment bundle (JSON)`, and choose `Import`.

Use synthetic or test data only. ContextGuard doesn't detect patient data.

- [assessment-bundle.schema.json](assessment-bundle.schema.json) is the JSON Schema of a bundle, generated from the schema that the server uses (`npm run schema:bundle`).
- [examples/bundle-template.json](../examples/bundle-template.json) is a small bundle to start from.

## When to use a bundle

For FHIR R4 MedicationRequest resources that you want checked against US Core 3.1.1 → 6.1.0, use the tab `MedicationRequest resources` instead: paste the resources, and ContextGuard builds the bundle for you ([DEMO_WALKTHROUGH.md](DEMO_WALKTHROUGH.md#check-your-own-data)). Use synthetic or test data only.

Write a bundle when you need more than that: your own pair of specifications, several revisions of an artifact, evidence that you recorded elsewhere, or a claim that some artifacts don't need to meet.

## What a bundle can't add

A bundle can't add a rule. Whatever specifications it brings, ContextGuard evaluates these claims only:

| Profile | Element | What is evaluated |
| --- | --- | --- |
| `http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest` | `MedicationRequest.requester` | Cardinality, and the invariant us-core-21 |
| `https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest` | `MedicationRequest.dosageInstruction` | Cardinality |

An applicable mapping to any other claim gets "Insufficient context" with "This rule is outside the semantics ContextGuard evaluates. Review it manually.", for you to review by hand. A `CHECK` or an `IMPORT` for such a claim refuses the whole bundle, with "The bundle is not valid at evidence.<position>.elementId.", because ContextGuard has no check to run or to record for it.

## Try the template

1. Choose `Import your data`, then the tab `Assessment bundle (JSON)`. Paste the text of [examples/bundle-template.json](../examples/bundle-template.json), and choose `Import`. The template is synthetic. Use synthetic or test data only.
2. The assessment "My first assessment" opens. Its one finding, my-order on "Dosage instructions", is "Revalidation required": the server's check against version 1.0.0, where dosage instructions are 0..*, passed without any, and that proves nothing about the 1..* of version 2.0.0.
3. Choose `Inspect`, then `Update artifact and revalidate`. Replace the text of "Artifact revision (JSON)" with the artifact below, which adds dosage instructions, and choose `Revalidate`.

   ```json
   {
     "resourceType": "MedicationRequest",
     "id": "my-order",
     "status": "active",
     "intent": "order",
     "medicationCodeableConcept": { "text": "Synthetic drug" },
     "subject": { "reference": "Patient/synthetic-1" },
     "dosageInstruction": [{ "text": "Synthetic: once daily" }]
   }
   ```

4. The verdict becomes "Selected check passed".

If the revision in the bundle already had dosage instructions, the import alone would give "Evidence retained": a check against 1.0.0 that found one proves the 1..* of 2.0.0 too.

## Fields

A bundle is an object with exactly these five fields. Every object in it is strict: a field that isn't listed here is refused.

| Field | Type | Limits |
| --- | --- | --- |
| `name` | string | 1–80 characters of `A–Z a–z 0–9`, space, `.`, `_`, `(`, `)` and `-`. Example: `"My first assessment"`. |
| `specPairs` | array | 1–3 pairs, each `{ synthetic, source, target }`. |
| `artifacts` | array | 1–8 artifacts, each `{ name, revisions }`. |
| `evidence` | array | 0–32 seeds, each a `CHECK` or an `IMPORT`. At most 10 seeds for one artifact. |
| `mappings` | array | 1–16 claims, each `{ artifactName, profileCanonical, elementId, applicability }`. |

### specPairs

| Field | Type | Limits |
| --- | --- | --- |
| `synthetic` | boolean | A hint. A pasted bundle's specifications are always labelled "Custom specification (source not verified)". |
| `source`, `target` | object | `{ structureDefinition, sourceUrl, accessedAt? }`. |
| `structureDefinition` | object | A FHIR StructureDefinition with `url`, `version`, `type`, `kind`, `derivation`, `fhirVersion`, and a snapshot. The source and the target of a pair have the same `url`, and two pairs have different ones. |
| `sourceUrl` | string | 1–300 characters: where the definition came from. Example: `"synthetic"`. |
| `accessedAt` | string, optional | A calendar date, `YYYY-MM-DD`. |

### artifacts

| Field | Type | Limits |
| --- | --- | --- |
| `name` | string | 1–40 characters of `a–z`, `0–9` and `-`. Unique in the bundle. Example: `"my-order"`. |
| `revisions` | array | 1–5 revisions, the oldest first. Each is a FHIR resource, a JSON object with a `resourceType`, of at most 100 KB. The last revision is the one that the claims are about. |

### evidence

A `CHECK` asks the server to run the selected check itself, during the import:

| Field | Type | Limits |
| --- | --- | --- |
| `kind` | `"CHECK"` | |
| `artifactName` | string | The name of an artifact of the bundle. |
| `revision` | integer | The position of the revision in `revisions`, from 0. |
| `against` | `"SOURCE"` or `"TARGET"` | The specification that the check runs against. |
| `profileCanonical` | string | 1–300 characters: the `url` of a pair's specifications. |
| `elementId` | string | A letter, then up to 199 of `A–Z a–z 0–9 . [ ] : _ -`. Example: `"MedicationRequest.dosageInstruction"`. |

An `IMPORT` records a run that passed somewhere else, against the source specification:

| Field | Type | Limits |
| --- | --- | --- |
| `kind` | `"IMPORT"` | |
| `artifactName`, `revision`, `profileCanonical`, `elementId` | | As for a `CHECK`. |
| `result` | `"PASS"` | The only result that an import records. |
| `evaluator` | object | `{ name, version }`: a name of 1–100 characters and a version of 1–40. |
| `executionRef` | string | 1–200 of `A–Z a–z 0–9 . _ : / # -`: the id of the run in the tool that made it. |
| `executedAt` | string | An instant, such as `"2026-12-01T09:30:00Z"`, with `Z` or an offset, and no finer than a millisecond. |
| `approved` | boolean | Whether a project admin approves this run. |

### mappings

| Field | Type | Limits |
| --- | --- | --- |
| `artifactName` | string | The name of an artifact of the bundle. The `artifactName`, `profileCanonical` and `elementId` of a mapping are unique together: an artifact is mapped to an element of a profile once. |
| `profileCanonical` | string | The `url` of a pair's specifications. |
| `elementId` | string | The element of the claim. Its first part is the `resourceType` of every revision of the artifact. |
| `applicability` | `"APPLICABLE"` or `"UNRESOLVED"` | Whether the claim applies to the artifact. `"UNRESOLVED"` gives "Insufficient context". |

### Limits of the whole bundle

- The JSON payload that carries the pasted text is at most 400 KB. In it, each character that JSON escapes, such as a quotation mark or a backslash, takes two bytes or more.
- The JSON is nested at most 25 levels deep and has at most 50,000 values.
- A project keeps at most 10 assessments. After that, the import answers "Limit reached. Reset demo data to continue."

A bundle that breaks a rule is refused as a whole, with a message that names the place, such as "The bundle is not valid at mappings.0.artifactName.", or that names the problem of a definition, such as "StructureDefinition has no snapshot. Generate a snapshot (for example with SUSHI or the IG Publisher) before importing."

## CHECK and IMPORT

A `CHECK` is evidence that ContextGuard makes itself: the server runs the selected check on the named revision against the source or the target specification. Its source is shown as "Server check".

An `IMPORT` is a claim that a run passed elsewhere. ContextGuard doesn't run it again. It counts only when `approved` is true: the admin who imports the bundle approves it, and it's shown as "Admin-attested external evidence", which ContextGuard doesn't verify independently. With `approved` false it's shown as "Unapproved external evidence" and isn't trusted, so it can't support a verdict. An import can't be recorded against a conditional rule, such as us-core-21, because a run that says "passed" doesn't say which intent it saw.

Only a check that ContextGuard runs can make a finding "Selected check passed" or "Confirmed conflict". The finding shows each piece of its evidence with its source, and the basis of its verdict.

## Specification labels

The specifications of a pasted bundle are always labelled "Custom specification (source not verified)", whatever `synthetic` says. The resources that you import on the tab `MedicationRequest resources` are checked against the US Core files that ContextGuard carries, labelled "Published HL7 US Core".

## What the server builds from MedicationRequest resources

The tab `MedicationRequest resources` makes a bundle on the server:

- its name is "MedicationRequest import", followed by 8 characters of a hash of the resources and the choice of "Check against";
- one spec pair, the bundled US Core MedicationRequest 3.1.1 → 6.1.0;
- one artifact for each resource, named medicationrequest-1, medicationrequest-2 and so on, with that resource as its one revision;
- one `CHECK` of `MedicationRequest.requester` for each artifact, against 3.1.1 or 6.1.0 as "Check against" says;
- one mapping of `MedicationRequest.requester`, `"APPLICABLE"`, for each artifact.

No name comes from a resource's id or text, and the bundle holds no `IMPORT`.

## What the JSON Schema doesn't hold

The schema has every field, type, pattern and count above, and refuses other fields. JSON Schema can't hold these rules, which the server checks as well:

- `accessedAt` is a real calendar date, and `executedAt` a valid instant; the schema checks only that each is a string.
- A `structureDefinition` and a revision can be any JSON in the schema; the server checks them as above.
- Names that refer to each other: an artifact, a profile or a revision that the bundle has; unique artifact names; one mapping for each `artifactName`, `profileCanonical` and `elementId` together; the type of a revision against its element id; at most 10 seeds for one artifact.
- The 400 KB of the payload that carries the text, and the depth and number of values of the JSON.
