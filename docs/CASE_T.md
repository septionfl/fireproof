# Case T: why the sample has a synthetic tightening

The sample shows two kinds of specification change. The change of `MedicationRequest.requester` from US Core 3.1.1 to 6.1.0 is real, and it's a relaxation. The tightening, case-t, is a synthetic specification, labelled as synthetic wherever it appears. This document explains why.

## What was searched for

A tightening that ContextGuard could show on official files: an element of a US Core profile that is optional in 3.1.1 and required in 6.1.0, of a kind that a claim of ContextGuard can hold. The element had to be:

- made required: its `min` goes from 0 to 1 or more;
- at the root of its resource, such as `Observation.category`, not nested deeper and not a slice;
- not a choice element (`[x]`);
- without slicing and without a condition, in both versions;
- of the same types in both versions, and either only primitive types or only complex types.

These are the conditions of ContextGuard's registry of claims, applied to both versions of the element.

## How it was searched

`scripts/find-tightening.ts` reads every `StructureDefinition-*.json` at the top of two package folders, pairs the definitions by `url`, compares each pair with the engine's own diff, and prints one line for each element that meets all the conditions above. A definition that the engine can't read is left out with a warning. `tests/scripts/find-tightening.test.ts` checks the filter on synthetic definitions.

The packages are the official `hl7.fhir.us.core` 3.1.1 and 6.1.0, from <https://packages.fhir.org/hl7.fhir.us.core/3.1.1> and <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>. Each archive holds a folder `package/`. Extract each archive into a folder of its own, then run:

```text
npx tsx scripts/find-tightening.ts spec-src/3.1.1/package spec-src/6.1.0/package
```

`spec-src/` is ignored by Git, so the packages stay out of the repository.

## What it found

No candidate. The script ends with exit 0, and prints nothing on stdout (no candidate) or on stderr (no definition left out).

The 3.1.1 package has 30 `StructureDefinition-*.json` files and the 6.1.0 package has 59; 29 of them pair by `url`. In those 29 pairs, five elements go from a `min` of 0 to 1 or more, and each fails a condition:

| Profile | Element | Types (3.1.1 → 6.1.0) | 3.1.1 → 6.1.0 | Fails because |
| --- | --- | --- | --- | --- |
| `us-core-ethnicity` | `Extension.extension` | Extension | 0..* → 1..* | sliced in both versions |
| `us-core-pulse-oximetry` | `Observation.code.coding` | Coding | 0..* → 2..* | not at the root; sliced in both versions |
| `us-core-race` | `Extension.extension` | Extension | 0..* → 1..* | sliced in both versions |
| `us-core-smokingstatus` | `Observation.category` | CodeableConcept | 0..* → 1..* | sliced in 6.1.0 |
| `us-core-smokingstatus` | `Observation.effective[x]` | dateTime, Period, Timing, instant → dateTime | 0..1 → 1..1 | a choice element; sliced in 6.1.0; its types differ |

The two closest are both in the Smoking Status profile. In 6.1.0, `Observation.category` is required through a new slice that is bound to one terminology code, and `Observation.effective[x]` is required through a slice of one type. ContextGuard doesn't evaluate slicing, choice elements or terminology bindings, so neither can be shown without new engine rules.

HL7's published comparison of the two versions, <https://www.hl7.org/fhir/us/core/STU6.1/comparison-v3.1.1/index.html>, lists the same five raised minimums.

## The synthetic pair

The sample uses a synthetic pair instead:

- the synthetic MedicationRequest profile `https://example.org/fhir/StructureDefinition/meridian-synthetic-medicationrequest`, in `src/sample/specs/synthetic/`, versions 1.0.0 and 2.0.0;
- the element `MedicationRequest.dosageInstruction`, which goes from 0..* in 1.0.0 to 1..* in 2.0.0;
- the one-liner "Synthetic specification 2.0.0 makes dosage instructions required: every medication request must now include at least one."

The app labels this pair "Synthetic specification", and the evidence of case-t "Simulated external evidence". No version of it is called US Core.

case-t starts as `src/sample/fixtures/case-t.missing.json`, an order without dosage instructions. `src/sample/fixtures/case-t.fixed.json` is the same order with `"dosageInstruction": [{ "text": "Synthetic: once daily" }]`. The selected check gives:

| Artifact | Against 1.0.0 | Against 2.0.0 |
| --- | --- | --- |
| case-t.missing.json | passes | fails |
| case-t.fixed.json | passes | passes |

## What case-t proves, and what it doesn't

It proves that ContextGuard handles a tightening from end to end, on a specification that it evaluates:

- evidence that passed under 1.0.0 doesn't prove the rule of 2.0.0, so the finding is "Revalidation required";
- the check against 2.0.0 fails, so the finding becomes "Confirmed conflict". The failure comes from the upgrade: the same artifact passes 1.0.0;
- the fixed artifact passes 2.0.0, and the finding becomes "Selected check passed".

It doesn't prove that US Core 6.1.0 tightens anything that ContextGuard evaluates, and it doesn't show ContextGuard catching a published tightening. The official US Core change in the sample is the relaxation of `MedicationRequest.requester`, from 1..1 to 0..1 with the invariant us-core-21.
