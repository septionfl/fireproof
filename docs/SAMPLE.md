# The sample, artifact by artifact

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

No artifact of the sample has the verdict "Out of scope" (see [LIMITATIONS.md](LIMITATIONS.md)). Why the tightening of case-t is synthetic is in [CASE_T.md](CASE_T.md), and the steps of the demo are in [DEMO_WALKTHROUGH.md](DEMO_WALKTHROUGH.md).
