import { expect, test } from "vitest";

import { openKvsRepository } from "../../src/adapters/kvs-repo";
import { importBundle } from "../../src/app/assessment";
import { buildResourceBundle } from "../../src/app/resource-bundle";
import { findingToGraphContent } from "../../src/connector/map";
import { findingsOfEveryProject } from "../../src/connector/read";
import axid from "../../src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json";
import tylenol from "../../src/sample/examples/us-core/MedicationRequest-self-tylenol.json";
import { fakePrefixKv } from "../helpers/fake-prefix-kv";
import { seqGen } from "../helpers/generation-ids";

const SITE = "https://example.atlassian.net";
const IMPORTED_AT = "2026-12-20T12:00:00.000Z";
const NOW = "2026-12-21T03:00:00.000Z";
const RESOLVED_ONLY_BY_A_CHECK = "Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira.";

const AXID_WITHOUT_REQUESTER = Object.fromEntries(Object.entries(axid).filter(([key]) => key !== "requester"));

// Pasted resources can hold anything. A document of the connector is indexed for search, so it holds
// the claim, the verdict and times, and nothing that the resources hold.
test("the documents of an import of resources hold the claim and the verdict, and nothing of the resources", async () => {
  const kv = fakePrefixKv();
  const repo = await openKvsRepository(kv, "10000", seqGen());
  const bundle = buildResourceBundle([axid, AXID_WITHOUT_REQUESTER, tylenol], "TARGET");
  await importBundle({ repo, now: () => IMPORTED_AT }, bundle, { accountId: "synthetic-account-1" }, "BUNDLED");

  const { findings } = await findingsOfEveryProject({ kv, now: () => NOW, siteUrl: () => Promise.resolve(SITE) });
  const documents = findings.map(findingToGraphContent);

  const passed = ["Status: Evidence still valid", "Verdict: Selected check passed", "Claim: Who requested the medication (MedicationRequest.requester)", RESOLVED_ONLY_BY_A_CHECK];
  const failed = ["Status: Needs action", "Verdict: Confirmed conflict", "Claim: Who requested the medication (MedicationRequest.requester)", RESOLVED_ONLY_BY_A_CHECK];
  expect(documents.map((document) => [document.displayName, document.url, document["atlassian:document"].content.text]).sort()).toEqual(
    [
      ["ContextGuard: Who requested the medication — Confirmed conflict", SITE, failed.join("\n")],
      ["ContextGuard: Who requested the medication — Selected check passed", SITE, passed.join("\n")],
      ["ContextGuard: Who requested the medication — Selected check passed", SITE, passed.join("\n")],
    ].sort(),
  );
  const sent = JSON.stringify(documents);
  const pasted = JSON.stringify([axid, tylenol]);
  for (const value of ["Shaw", "Ronald Bone", "Nizatidine", "Tylenol", "Headache", "coded-oral-axid", "self-tylenol", "Practitioner/", "Patient/"]) {
    expect(pasted).toContain(value);
    expect(sent).not.toContain(value);
  }
  // The artifact names, which the server writes, are not sent either.
  expect(sent).not.toContain("medicationrequest-1");
});
