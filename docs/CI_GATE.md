# Use ContextGuard as a release gate in CI

A CI pipeline can ask whether an assessment of this project passes. Only a passing check resolves a finding. The pipeline sends one GET request with the token of the project and the id of one assessment. The gate fails while a finding of that assessment is "Confirmed conflict", "Revalidation required" or "Insufficient context", and passes otherwise. Blocking a release requires a CI pipeline that enforces the gate. The gate only answers, and the example workflows end with exit 1 when it fails. Retained evidence, including approved external evidence, can satisfy a claim without a new check. A GET only reads: it stores nothing, runs no check, and does not call Jira.

A pipeline can also send a new revision of one artifact of the assessment with a POST. ContextGuard checks it on the server, as "Update artifact and revalidate" does, and answers with the gate of the assessment after the checks. The pipeline sends the content of the artifact and nothing else: a verdict, evidence or any other field is refused, so only a check that ContextGuard runs itself can make a finding "Selected check passed" or "Confirmed conflict". What a POST records shows in the history of a finding as "CI pipeline". A POST does not call Jira and creates no work item. An assessment is imported in the app; a pipeline never imports.

## Set it up

Settings guides you through three steps. Creating and revoking a token need "Administer projects".

1. In the project, choose Apps, then ContextGuard, then `Settings`. The section "CI gate" is at the top.
2. Under "1. Create a token", choose `Create token`. The modal "Copy the token now" shows the token, and ContextGuard shows it only once. Copy it, then choose `Done`. A project has one token at a time.
3. Under "2. Add two secrets", copy the gate URL. In the repository on GitHub, store the URL as the secret `CONTEXTGUARD_GATE_URL` and the token as the secret `CONTEXTGUARD_TOKEN`.
4. Under "3. Add the workflow", copy the id of the assessment that the pipeline asks about: the section lists every assessment of the project with its id. Store it as the repository variable `CONTEXTGUARD_ASSESSMENT_ID`.
5. Add the workflow that Settings shows under `.github/workflows/` in that repository. It's the same file as [examples/github-actions/contextguard-gate.yml](../examples/github-actions/contextguard-gate.yml), and it asks the gate only.
6. To send an artifact and take the answer to it as the result, copy [examples/github-actions/contextguard-gate-with-artifact.yml](../examples/github-actions/contextguard-gate-with-artifact.yml) instead. Store the name of the artifact, as the assessment shows it next to its findings, as the variable `CONTEXTGUARD_ARTIFACT_NAME`, and the path of its JSON file in the repository as the variable `CONTEXTGUARD_ARTIFACT_FILE`. The file holds one JSON value: a file that is empty or holds more than one ends the workflow with exit 2 before it sends anything.

## Send an artifact

The POST goes to the same URL, with the same `Authorization` header, the header `Content-Type: application/json`, no query, and this body, with exactly one artifact:

```json
{ "assessmentId": "a_…", "artifacts": [{ "name": "release-order", "resource": { "resourceType": "MedicationRequest", "…": "…" } }] }
```

ContextGuard validates the whole request before it writes anything. When the artifact differs from the revision that the assessment has, the new revision is checked with the first finding of the artifact and becomes the revision of every claim about it; when the rule of that finding is not one that ContextGuard evaluates, the revision still becomes the revision of the artifact, without a check. Then each finding of the artifact that is "Revalidation required" is checked, one after the other. Each check is the selected check of its finding. An artifact that did not change adds no check to a finding that is "Confirmed conflict" or "Selected check passed". A pipeline sends one artifact to one assessment; a gate over several artifacts of one build is not supported (see "Limits of the gate").

A finding whose rule ContextGuard does not evaluate gets no check. After a new revision it stays "Insufficient context" at that revision, with the explanation "This rule is outside the semantics ContextGuard evaluates. Review it manually.", and its history names "CI pipeline". It blocks the gate, as every "Insufficient context" does. No check resolves it, and neither does a work item that is Done: review the rule yourself, and for the gate to pass, import a bundle without that claim, which makes a new assessment, and store the id of the new assessment as `CONTEXTGUARD_ASSESSMENT_ID`.

## What the pipeline gets back

The example workflows end with exit 0 when the gate passes, 1 when it fails, and 2 when ContextGuard could not check the artifact or evaluate the gate. A POST is answered with the gate as a GET is, after its checks. The workflow that sends an artifact ends with the answer to its POST, and does not ask the gate again: another pipeline, or a revalidation in the app, can change the assessment right after the POST, and a later answer would be for that change and not for the artifact of the build. The workflow that only asks the gate answers for the assessment as it is stored when it asks, whoever wrote it last.

| HTTP status | Body | Exit |
| --- | --- | --- |
| 200 | `{"gate":"pass"}` | 0 |
| 200 | `{"gate":"fail","blocking":[…]}`, with the labels that block, in the order "Confirmed conflict", "Revalidation required", "Insufficient context" | 1 |
| 400 | `{"error":"The input failed validation."}` | 2 |
| 400 | `{"error":"Re-import this assessment to use the current rules."}` | 2 |
| 401 | `{"error":"The token is missing or not valid."}` | 2 |
| 404 | `{"error":"This item could not be found."}` | 2 |
| 405 | `{"error":"Use GET for the gate or POST for an artifact."}` | 2 |
| 409 | `{"error":"Another change was saved at the same time. Refresh and try again."}` | 2 |
| 413 | `{"error":"Too large. The limit is 100 KB."}` | 2 |
| 422 | `{"error":"Limit reached. Reset demo data to continue."}` | 2 |
| 500 | `{"error":"Stored data could not be read. A project admin can reset the demo data in Settings."}` | 2 |
| 500 | `{"error":"ContextGuard could not complete this request. Try again."}` | 2 |

- 400, "The input failed validation.": for a GET, the query is not one `assessmentId` of the form that ContextGuard gives, or it has another parameter. For a POST, the body is not JSON, has a field other than `assessmentId` and `artifacts`, has not exactly one artifact, or an artifact has a field other than `name` and `resource`; or the assessment has no artifact of that name, the resource is not a JSON object of the type of that artifact, or the request has a query.
- 400, "Re-import this assessment to use the current rules.": only for a POST. The assessment was imported under other rules of ContextGuard, so no check is recorded for it. Import its bundle again.
- 401: the request has no `Authorization` header with exactly one `Bearer` token of the right form, or the token is not active: it was never created, or it was revoked. Each of these gets the same answer.
- 404: the project of the token has no assessment with that id. The gate looks for the assessment in the project of the token only.
- 405: a method other than GET or POST.
- 409: another change was saved during the call: the artifact was moved to another revision, by another pipeline or from the page; the assessment or the evidence of its artifacts changed while the gate read them; or the project was reset. A POST is answered with 409 at once. A GET whose assessment or evidence changed reads again, twice at most, before it is; a GET during which the project was reset is answered with 409 at once. The gate never answers for an artifact that the call did not send. The verdicts of an answer are those of one moment: after its reads, the gate reads again each key that it found empty of the assessment, of the evidence logs of its artifacts and of the evidence records that those logs list, and answers only when each is still empty and the project was not reset meanwhile. This holds up to those checks at the end of the call: a change that is stored after them is not in the answer, and the next call judges it. Run the job again. The page of an assessment reads it in the same way. When the assessment changed during each of its reads, the page shows what it read last, with `Release gate: unavailable` in place of the gate.
- 413: the body of a POST is larger than 110,000 bytes, or its resource is larger than 100,000 bytes, the limit of "Update artifact and revalidate".
- 422: the artifact, a finding or the assessment has no room for what a check would store, or a record would grow too large to store (see "Limits of the gate"). Nothing of that check is stored; the checks that finished before it in the same call stay.
- 500, "Stored data could not be read. A project admin can reset the demo data in Settings.": a stored value is not one that this version of ContextGuard writes, or the assessment names a finding that is not stored. The gate then judges none of its findings. A new import of the same bundle stores a missing finding again.
- 500, "ContextGuard could not complete this request. Try again.": also when the time for checks ran out (see "Limits of the gate").

The answer names no artifact, finding or project. The table holds the answers of the handler of the gate only. Forge, or a proxy on the way, can answer a request with another status and body before the handler does; the example workflows print only "ContextGuard could not evaluate the gate (HTTP <status>)." for a GET, or "ContextGuard could not check the artifact (HTTP <status>)." for a POST, and end with exit 2. They check the status before they print anything, and print an answer of 200 only when it is one of the two answers of the gate in the table.

## Demo

The sample cannot make the gate pass: its finding "Insufficient context" is one that no check resolves. The demo of the gate has a bundle of its own in `examples/pipeline-demo/`, which is synthetic like the sample.

1. In ContextGuard, choose `Import your data`, then the tab `Assessment bundle (JSON)`, paste the text of [examples/pipeline-demo/bundle.json](../examples/pipeline-demo/bundle.json), and choose `Import`. The assessment "Pipeline demo" opens with two findings on the same rule: stable-order is "Evidence retained", and release-order is "Revalidation required". The bundle is synthetic. Use synthetic or test data only.
2. In Settings, copy the id of "Pipeline demo", and store it as the variable `CONTEXTGUARD_ASSESSMENT_ID`.
3. Run the workflow. The gate answers `{"gate":"fail","blocking":["Revalidation required"]}`, and the workflow ends with exit 1.
4. Choose `Inspect` for release-order, then `Update artifact and revalidate`. Replace the text of "Artifact revision (JSON)" with the text of [examples/pipeline-demo/release-order.fixed.json](../examples/pipeline-demo/release-order.fixed.json), then choose `Revalidate`. The verdict becomes "Selected check passed".
5. Run the workflow again. The gate answers `{"gate":"pass"}`, and the workflow ends with exit 0.

"Run check" on release-order before step 4 makes it "Confirmed conflict", and the gate then fails on that label.

The pipeline can make step 4 itself. Put the text of `release-order.fixed.json` in a file of the repository, store its path as `CONTEXTGUARD_ARTIFACT_FILE` and `release-order` as `CONTEXTGUARD_ARTIFACT_NAME`, and run the workflow with the artifact in place of steps 4 and 5. The POST answers `{"gate":"pass"}`, the workflow ends with exit 0, and the history of release-order names "CI pipeline". Sending [examples/pipeline-demo/release-order.json](../examples/pipeline-demo/release-order.json), the artifact of release-order as the bundle has it, checks release-order while it is "Revalidation required" and answers `{"gate":"fail","blocking":["Confirmed conflict"]}`; sent again, or after "Run check", it adds no check. The tests in `tests/ci/pipeline-demo.test.ts` take these steps through the import, the checks and the POST of the app, and read the answer of the gate after each.

## Assessments of your own data

An assessment that `Import your data` made from MedicationRequest resources works with the gate as any other does. Its artifacts are named medicationrequest-1, medicationrequest-2 and so on, as its table shows them; use that name as `CONTEXTGUARD_ARTIFACT_NAME` to send a new revision of one. Use synthetic or test data only. The test "an assessment of imported MedicationRequest resources passes the gate, and a POST of the order without its requester blocks it" in `tests/docs/ci-gate.test.ts` takes the coded Axid order through the import, the GET and the POST.

## Limits of the gate

- The URL of the gate is a secret, as the token is. Whoever has the URL can send tokens to it. A token of the wrong form is refused before anything is read, but a call with a token of the right form reads app storage at least once, and every read counts against the budget that the page and the connector use too: Forge counts the reads of app storage of an installation in requests of 10 KB, at most 4000 a minute (Forge reference "KVS and Custom Entity Store limits").
- One GET that evaluates an assessment right after its import makes 26 get operations on app storage for the demo, 70 in 74 requests of 10 KB for the sample, and 146 for the largest bundle that an import takes. A call can get a key more than once, so these are operations, not keys. A check or a revalidation stores records that the gate reads, so the numbers grow after them: for the demo, a GET makes 28 get operations after the fix of release-order, and 28 after "Run check" of it. The tests in `tests/ci/reads-of-a-gate.test.ts` give these numbers; they take the size of a get as the length of its key and value, and what Forge counts as the size of an answer has not been measured.
- A POST makes get and set operations on app storage as well, and how many depends on what was stored before it. Right after the import of the demo, a POST of the fixed artifact of release-order makes 44 get and 10 set operations. In the order of builds of the demo, from right after the import: the first build, which sends `release-order.json`, makes 49 get and 7 set operations, and the second, which sends `release-order.fixed.json`, 46 get and 10 set. After "Run check" of release-order, a POST of its stored artifact makes 29 get operations and no set. Right after the import of the largest bundle, a POST of a changed artifact of it makes 166 get and 12 set operations. Each of these gets is smaller than 10 KB. The tests in `tests/ci/reads-of-a-post.test.ts` give these numbers. Forge counts the writes of app storage of an installation too, at most 4000 a minute.
- An artifact keeps 10 evidence records: its seeds and the results of its checks together. Each new revision adds one record for each finding of the artifact that is checked; a revision that was checked before adds none. In the demo, release-order has one seed, so the tenth new revision is answered with 422. After that, the assessment needs "Reset demo data" and a new import.
- A finding keeps 200 check runs, and the record of an assessment 300 revisions; each new revision of an artifact moves the record of its assessment once.
- One pipeline sends one artifact to one assessment. A gate over several artifacts of one build is not supported: each POST answers for the assessment after its own artifact, and nothing binds the answers of several POSTs, or of a later GET, to the revisions that one build sent.
- Use one assessment for each release branch. Two pipelines that send different revisions of the same artifact to one assessment move it back and forth. A call whose artifact was replaced before the checks at the end of the call is answered with 409; a replacement after them is judged by the next call.
- A work item that is being created when the gate changes its finding is called off before Jira is asked, if the finding no longer needs action. The app tries to store that it was called off three times; another change of the finding stored right before each try makes it fail. When four changes of the gate fall in that short time, the finding keeps "Creating…" without a work item, although its verdict no longer needs action; the verdict and the gate are not affected. One minute after the create began, "Check again" finds no work item and asks to choose "Create anyway", which is offered only for a finding that needs action. If the finding needs action again, "Create anyway" creates its work item with the label of the first try. Until then, only "Reset demo data" and a new import clear it. This has not been seen on a site.
- Forge gives a web trigger 55 seconds. A POST starts no check after 40 seconds from the start of the call; it is then answered with 500, and the checks that finished stay stored, so sending the artifact again goes on from there. A POST that reaches a limit keeps the checks that finished before it as well. The time of a call of the gate has not been measured on a site.
- A token does not expire. It stays valid until an admin revokes it in Settings; revoke it at once if it leaks. "Reset demo data" does not revoke it. After a revocation, a pipeline that uses the token gets 401 until a new token is stored in its secret.
- A token is shown once. If "Copy the token now" was closed before the token was copied, or the answer to "Create token" did not reach the page, revoke the token and create a new one.
- The logs of a public repository are public. The example workflows print the answers of the gate, which hold verdict labels only, and GitHub masks the values of secrets in its logs.
- The URL of the gate and the buttons of the token are shown only to users with "Administer projects". A user with "Browse projects" sees whether a token is active, and the ids of the assessments.
- The bundles that the gate evaluates and the artifacts that a pipeline sends must be synthetic and contain no patient data. ContextGuard does not detect or block patient data.
