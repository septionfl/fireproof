import { createHash } from "node:crypto";

import { afterEach, expect, test, vi } from "vitest";

import type { Permission } from "../../src/adapters/jira";
import { openKvsRepository, resetKvsRepository } from "../../src/adapters/kvs-repo";
import { answerGate } from "../../src/ci/gate";
import { HANDLERS, type HandlerDeps, type RequestLike } from "../../src/resolvers/handlers";
import { SYNTHETIC_GATE_URL, ciDeps } from "../helpers/ci-deps";
import { fakeJira } from "../helpers/fake-jira";
import { fakeKv } from "../helpers/fake-kv";
import { kvWithSetHook } from "../helpers/observed-kv";
import { seqGen } from "../helpers/generation-ids";

const ADMIN: Permission[] = ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS", "CREATE_ISSUES"];
const BROWSER: Permission[] = ["BROWSE_PROJECTS"];
const NOW = "2026-12-20T11:00:00.000Z";
const FIRST_TOKEN = `cg1_${"1".padStart(43, "0")}`;
const SECOND_TOKEN = `cg1_${"2".padStart(43, "0")}`;
const UNKNOWN_ASSESSMENT = `a_${"0".repeat(32)}`;

// The token format and the texts of the resolvers (src/resolvers/handlers.ts).
const ALREADY_ACTIVE = "A token is already active. Revoke it before you create a new one.";
const NEEDS_ADMIN = "You need the ADMINISTER_PROJECTS permission in this project.";
const INPUT_FAILED = "The input failed validation.";
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";
// A project record without its token record.
const NOT_STORED_COMPLETELY = "The last token was not stored completely. Revoke it before you create a new one.";
// A record of the token that this version does not write.
const NOT_READABLE = "The stored token could not be read. Revoke it before you create a new one.";

type Site = { store: Map<string, unknown>; as: (permissions: Permission[]) => HandlerDeps & { gateUrlCalls: () => number } };

function site(beforeSet: (key: string) => Promise<void> = () => Promise.resolve()): Site {
  const store = new Map<string, unknown>();
  const kv = kvWithSetHook(fakeKv(store), beforeSet);
  const newGeneration = seqGen();
  const ci = ciDeps(kv);
  return {
    store,
    as: (permissions) => {
      let gateUrlCalls = 0;
      return {
        repoFor: (projectId) => openKvsRepository(kv, projectId, newGeneration),
        resetProject: (projectId) => resetKvsRepository(kv, projectId, newGeneration),
        jira: fakeJira({ permissions }).client,
        now: () => NOW,
        newKey: () => "000000000000",
        ci: {
          ...ci,
          gateUrl: () => {
            gateUrlCalls += 1;
            return ci.gateUrl();
          },
        },
        gateUrlCalls: () => gateUrlCalls,
      };
    },
  };
}

function request(payload: unknown, projectId = "10000"): RequestLike {
  return { payload, context: { accountId: "synthetic-account-1", extension: { project: { id: projectId } } } };
}

function gateRequest(token: string): unknown {
  return { method: "GET", body: "", path: "/", headers: { Authorization: [`Bearer ${token}`] }, queryParameters: { assessmentId: [UNKNOWN_ASSESSMENT] } };
}

async function gateAnswerFor(at: Site, token: string): Promise<string> {
  return (await answerGate({ kv: fakeKv(at.store), now: () => NOW, log: () => undefined }, gateRequest(token))).outputKey;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("an admin sees the URL of the gate and that there is no token, and creating one answers the token once", async () => {
  const at = site();
  const admin = at.as(ADMIN);

  expect(await HANDLERS.getCiGate(admin, request({}))).toEqual({ ok: true, data: { canManage: true, url: SYNTHETIC_GATE_URL, token: { state: "NONE" } } });
  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: true, data: { token: FIRST_TOKEN, createdAt: NOW } });
  expect(await HANDLERS.getCiGate(admin, request({}))).toEqual({ ok: true, data: { canManage: true, url: SYNTHETIC_GATE_URL, token: { state: "ACTIVE", createdAt: NOW } } });
  expect(JSON.stringify([...at.store.entries()])).not.toContain(FIRST_TOKEN);
  expect(at.store.get(`v1:ci:token:${createHash("sha256").update(FIRST_TOKEN).digest("hex")}`)).toEqual({ projectId: "10000", createdAt: NOW });
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("not-found");
});

// The URL is treated as a secret (T1), so only those who may manage the token get it.
test("a user who cannot administer the project sees whether there is a token, and not the URL", async () => {
  const at = site();
  await HANDLERS.createCiToken(at.as(ADMIN), request({}));
  const browser = at.as(BROWSER);

  expect(await HANDLERS.getCiGate(browser, request({}))).toEqual({ ok: true, data: { canManage: false, token: { state: "ACTIVE", createdAt: NOW } } });
  expect(browser.gateUrlCalls()).toBe(0);
});

test.each(["createCiToken", "revokeCiToken"] as const)("%s needs the permission to administer the project, as the user has it in Jira", async (name) => {
  const at = site();

  expect(await HANDLERS[name](at.as(BROWSER), request(name === "revokeCiToken" ? { confirm: true } : {}))).toEqual({ ok: false, error: { code: "FORBIDDEN", message: NEEDS_ADMIN } });
  expect(at.store.size).toBe(0);
});

test("a second token is refused while the first is active, without its token in the log", async () => {
  const at = site();
  const admin = at.as(ADMIN);
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await HANDLERS.createCiToken(admin, request({}));

  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: false, error: { code: "CONFLICT", message: ALREADY_ACTIVE } });
  expect(logged.mock.calls).toEqual([[JSON.stringify({ handler: "createCiToken", code: "CONFLICT", error: "TokenAlreadyActiveError" })]]);
  expect(JSON.stringify(logged.mock.calls)).not.toContain(SECOND_TOKEN);
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("not-found");
  expect(await gateAnswerFor(at, SECOND_TOKEN)).toBe("unauthorized");
});

test("a revoked token is refused by the gate, and a new token can then be made", async () => {
  const at = site();
  const admin = at.as(ADMIN);
  await HANDLERS.createCiToken(admin, request({}));

  expect(await HANDLERS.revokeCiToken(admin, request({ confirm: true }))).toEqual({ ok: true, data: { revoked: true } });
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("unauthorized");
  expect(await HANDLERS.getCiGate(admin, request({}))).toMatchObject({ ok: true, data: { token: { state: "NONE" } } });
  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: true, data: { token: SECOND_TOKEN, createdAt: NOW } });
  expect(await HANDLERS.revokeCiToken(admin, request({ confirm: true }))).toEqual({ ok: true, data: { revoked: true } });
  expect(await HANDLERS.revokeCiToken(admin, request({ confirm: true }))).toEqual({ ok: true, data: { revoked: true } });
});

// The storage fails once, on the second key that a create writes.
function failsTheFirstWriteOfATokenKey(): (key: string) => Promise<void> {
  let hasFailed = false;
  return (key) => {
    if (hasFailed || !key.startsWith("v1:ci:token:")) {
      return Promise.resolve();
    }
    hasFailed = true;
    return Promise.reject(new Error("synthetic outage"));
  };
}

// Without a transaction, a create can stop after its first write. That token is not
// active: the section says so, a create is refused with the way out, and a revocation clears it.
test("a create that stops after its first write leaves a token that is not active, until it is revoked", async () => {
  const at = site(failsTheFirstWriteOfATokenKey());
  const admin = at.as(ADMIN);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: false, error: { code: "UPSTREAM", message: COULD_NOT_COMPLETE } });
  expect(await HANDLERS.getCiGate(admin, request({}))).toEqual({ ok: true, data: { canManage: true, url: SYNTHETIC_GATE_URL, token: { state: "INCOMPLETE" } } });
  expect(await HANDLERS.getCiGate(at.as(BROWSER), request({}))).toEqual({ ok: true, data: { canManage: false, token: { state: "INCOMPLETE" } } });
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("unauthorized");
  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: false, error: { code: "CONFLICT", message: NOT_STORED_COMPLETELY } });

  expect(await HANDLERS.revokeCiToken(admin, request({ confirm: true }))).toEqual({ ok: true, data: { revoked: true } });
  expect(at.store.size).toBe(0);
  expect(await HANDLERS.createCiToken(admin, request({}))).toMatchObject({ ok: true });
  expect(await HANDLERS.getCiGate(admin, request({}))).toMatchObject({ ok: true, data: { token: { state: "ACTIVE", createdAt: NOW } } });
});

// A reset leaves the records of the token (K6), so the text of an unreadable
// record names the revocation, and not the reset.
test("an unreadable project record of the token is answered as such, a create is refused, and a revocation clears it", async () => {
  const at = site();
  at.store.set("v1:ci:project:10000", { tokenHash: 7 });
  const admin = at.as(ADMIN);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  expect(await HANDLERS.getCiGate(admin, request({}))).toEqual({ ok: true, data: { canManage: true, url: SYNTHETIC_GATE_URL, token: { state: "UNREADABLE" } } });
  expect(await HANDLERS.getCiGate(at.as(BROWSER), request({}))).toEqual({ ok: true, data: { canManage: false, token: { state: "UNREADABLE" } } });
  expect(await HANDLERS.createCiToken(admin, request({}))).toEqual({ ok: false, error: { code: "CONFLICT", message: NOT_READABLE } });

  expect(await HANDLERS.revokeCiToken(admin, request({ confirm: true }))).toEqual({ ok: true, data: { revoked: true } });
  expect(at.store.size).toBe(0);
  expect(await HANDLERS.getCiGate(admin, request({}))).toMatchObject({ ok: true, data: { token: { state: "NONE" } } });
});

// Revoking asks for the confirmation that a reset asks for, and the project comes
// from the context only.
test.each([{}, { confirm: false }, { confirm: true, projectId: "10001" }])("revoking with the payload %j fails validation", async (payload) => {
  const at = site();
  await HANDLERS.createCiToken(at.as(ADMIN), request({}));

  expect(await HANDLERS.revokeCiToken(at.as(ADMIN), request(payload))).toEqual({ ok: false, error: { code: "INPUT_INVALID", message: INPUT_FAILED } });
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("not-found");
});

test("creating a token with a project in the payload fails validation, and each project has a token of its own", async () => {
  const at = site();
  const admin = at.as(ADMIN);

  expect(await HANDLERS.createCiToken(admin, request({ projectId: "10001" }))).toEqual({ ok: false, error: { code: "INPUT_INVALID", message: INPUT_FAILED } });
  expect(await HANDLERS.createCiToken(admin, request({}, "10001"))).toMatchObject({ ok: true, data: { token: FIRST_TOKEN } });
  expect(await HANDLERS.getCiGate(admin, request({}))).toMatchObject({ ok: true, data: { token: { state: "NONE" } } });
  expect(await HANDLERS.createCiToken(admin, request({}))).toMatchObject({ ok: true, data: { token: SECOND_TOKEN } });
});

// K6: a reset of the demo data leaves the token.
test("a reset of the demo data does not revoke the token", async () => {
  const at = site();
  const admin = at.as(ADMIN);
  await HANDLERS.loadSample(admin, request({}));
  await HANDLERS.createCiToken(admin, request({}));

  expect(await HANDLERS.resetDemo(admin, request({ confirm: true }))).toEqual({ ok: true, data: { reset: true } });
  expect(await HANDLERS.getCiGate(admin, request({}))).toMatchObject({ ok: true, data: { token: { state: "ACTIVE", createdAt: NOW } } });
  expect(await gateAnswerFor(at, FIRST_TOKEN)).toBe("not-found");
});
