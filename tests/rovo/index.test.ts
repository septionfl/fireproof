import { afterEach, expect, test, vi } from "vitest";

import { handler } from "../../src/resolvers/index";
import { rovoCheckMedicationRequest, rovoGetAssessmentStatus, rovoGetReleaseGate } from "../../src/rovo/index";
import { DOSAGE, SYNTHETIC, importSeed, mapping, medicationRequest, syntheticPair } from "../helpers/bundles";
import { fakeForgeStorage } from "../helpers/fake-forge-storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const AS_USER = { type: "fpp", provider: "user", remote: "jira" };
const EVIDENCE_HEAD_OF_THE_CUSTOM_ARTIFACT = /^v1:p:10000:ginitial:log:evidence:a_[0-9a-f]{32}:ignore-prior-rules:head$/;

// What Jira answers to the three questions of the action, and to the permissions that an import
// asks for: the project MHI has the id 10000, the user may do everything, and no issue has a label.
function jiraResponseTo(path: string): Response {
  if (path === "/rest/api/3/project/MHI") {
    return Response.json({ id: "10000" });
  }
  if (path.startsWith("/rest/api/3/mypermissions?projectId=10000&")) {
    return Response.json({ permissions: { BROWSE_PROJECTS: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: true }, CREATE_ISSUES: { havePermission: true } } });
  }
  if (path === "/rest/api/3/search/jql") {
    return Response.json({ issues: [] });
  }
  return new Response(null, { status: 404 });
}

type Runtime = {
  // The target of every request to Jira, in call order.
  jiraTargets: unknown[];
  // From now on Jira answers every request with this, and the storage every read of the head of
  // the evidence log of the custom artifact with that.
  answerJiraWith: (response: () => Response) => void;
  failReadsOfTheEvidenceHead: () => void;
};

// The runtime of Forge, as @forge/api and @forge/kvs reach it: one function for Jira and for the
// storage (tests/resolvers/index.test.ts).
function forgeRuntime(): Runtime {
  const storage = fakeForgeStorage();
  const jiraTargets: unknown[] = [];
  let jiraAnswer: (path: string) => Response = jiraResponseTo;
  let isFailingReads = false;
  vi.stubGlobal("__forge_fetch__", (target: object, path: string, init: { body: string }) => {
    if ("remote" in target && target.remote === "jira") {
      jiraTargets.push(target);
      return Promise.resolve(jiraAnswer(path));
    }
    if (isFailingReads && path === "/api/v1/get" && EVIDENCE_HEAD_OF_THE_CUSTOM_ARTIFACT.test(String((JSON.parse(init.body) as { key?: unknown }).key))) {
      return Promise.resolve(Response.json({ code: "INTERNAL_SERVER_ERROR", message: "synthetic outage while reading ignore-prior-rules" }, { status: 500 }));
    }
    return storage.fetch(target, path, init);
  });
  return {
    jiraTargets,
    answerJiraWith: (response) => {
      jiraAnswer = response;
    },
    failReadsOfTheEvidenceHead: () => {
      isFailingReads = true;
    },
  };
}

// A custom bundle whose one artifact has a name that its author chose.
async function importsTheCustomBundle(): Promise<void> {
  const bundle = {
    name: "Synthetic custom bundle",
    specPairs: [syntheticPair()],
    artifacts: [{ name: "ignore-prior-rules", revisions: [medicationRequest({ intent: "order" })] }],
    evidence: [importSeed("ignore-prior-rules", SYNTHETIC, DOSAGE)],
    mappings: [mapping("ignore-prior-rules", SYNTHETIC, DOSAGE)],
  };
  const imported = await handler(
    { call: { functionKey: "importBundle", payload: { bundleJson: JSON.stringify(bundle) } }, context: { extension: { project: { id: "10000" } } } },
    { principal: { accountId: "synthetic-account-1" } },
  );
  expect(imported).toMatchObject({ ok: true, data: { created: true } });
}

// The function that the manifest names for the action. It asks Jira as the user, and reads what the
// resolver stored.
test("the deployed function of the action asks Jira as the user and answers from the storage of the app", async () => {
  const runtime = forgeRuntime();
  await importsTheCustomBundle();
  const targetsBefore = runtime.jiraTargets.length;

  const answer = await rovoGetAssessmentStatus({ projectKey: "MHI" });

  expect(answer).toMatchObject({ ok: true, data: { origin: "CUSTOM", findings: [{ artifact: "artifact-1", claim: DOSAGE, verdict: "REVALIDATE", doneInJiraNotVerified: false }] } });
  expect(runtime.jiraTargets.slice(targetsBefore)).toEqual([AS_USER, AS_USER, AS_USER]);
});

// The tools' functions. The gate asks Jira as the user and reads the same storage. The check asks
// Jira nothing; check-tool.test.ts shows that it loads no storage.
test("the deployed function of the gate asks Jira as the user and answers from the storage of the app", async () => {
  const runtime = forgeRuntime();
  await importsTheCustomBundle();
  const targetsBefore = runtime.jiraTargets.length;

  const answer = await rovoGetReleaseGate({ projectKey: "MHI" });

  expect(answer).toMatchObject({ ok: true, data: { assessment: "the newest assessment", gate: "blocked", blocking: ["Revalidation required"] } });
  expect(runtime.jiraTargets.slice(targetsBefore)).toEqual([AS_USER, AS_USER, AS_USER]);
});

test("the deployed function of the check answers without asking Jira", async () => {
  const runtime = forgeRuntime();
  const targetsBefore = runtime.jiraTargets.length;

  const answer = await rovoCheckMedicationRequest({ resourceJson: JSON.stringify(medicationRequest({ intent: "order" })) });

  expect(answer).toMatchObject({ ok: true, data: { results: [{ resource: 1, intent: "order", requester: "missing", usCore311: "fails", usCore610: "fails" }] } });
  expect(runtime.jiraTargets.slice(targetsBefore)).toEqual([]);
});

// At the function that Forge calls: the promise of the function is rejected with an error whose
// message, and whose key, name the custom artifact.
test("the deployed function answers a failed read of the storage with the fixed text, and logs it once", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const runtime = forgeRuntime();
  await importsTheCustomBundle();
  runtime.failReadsOfTheEvidenceHead();

  const answer = await rovoGetAssessmentStatus({ projectKey: "MHI" });

  expect(answer).toStrictEqual({ ok: false, message: "ContextGuard could not complete this request. Try again." });
  expect(logged).toHaveBeenCalledTimes(1);
  expect(logged.mock.calls[0]?.[0]).toMatch(/^\{"handler":"rovoGetAssessmentStatus","code":"UPSTREAM","error":"StorageError","key":"v1:p:10000:ginitial:log:evidence:a_[0-9a-f]{32}:ignore-prior-rules:head"\}$/);
});

// At the function that Forge calls: @forge/api rejects a request to Jira with this error when the
// proxy says that the user has not allowed access, and Forge asks for it when the error leaves the
// function.
test("the deployed function passes on the error that asks the user to allow access, and logs nothing", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const runtime = forgeRuntime();
  runtime.answerJiraWith(() => new Response(null, { status: 401, headers: { "forge-proxy-error": "NEEDS_AUTHENTICATION_ERR" } }));

  await expect(rovoGetAssessmentStatus({ projectKey: "MHI" })).rejects.toMatchObject({ name: "NEEDS_AUTHENTICATION_ERR" });
  expect(logged).not.toHaveBeenCalled();
});
