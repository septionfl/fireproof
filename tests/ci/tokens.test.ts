import { createHash } from "node:crypto";

import { expect, test } from "vitest";

import type { KvLike } from "../../src/adapters/kv-types";
import { TokenAlreadyActiveError, TokenIncompleteError, TokenNotAcceptedError, TokenUnreadableError, createToken, newCiToken, projectOfToken, revokeToken, tokenOfHeaders, tokenStateOf } from "../../src/ci/tokens";
import { fakeKv } from "../helpers/fake-kv";
import { observedKv } from "../helpers/observed-kv";

// Cg1_ and the base64url of 32 bytes.
const TOKEN_A = `cg1_${"A".repeat(43)}`;
const TOKEN_B = `cg1_${"b-_9".repeat(10)}xyz`;
const CREATED_AT = "2026-12-20T09:00:00.000Z";

function sha256Of(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function reasonOf(attempt: Promise<unknown>): Promise<string> {
  const error: unknown = await attempt.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof TokenNotAcceptedError)) {
    throw new Error("the token was accepted");
  }
  return error.reason;
}

test("a new token is cg1_ and 43 characters of base64url, and two are not the same", () => {
  const first = newCiToken();
  const second = newCiToken();

  expect(first).toMatch(/^cg1_[A-Za-z0-9_-]{43}$/);
  expect(second).toMatch(/^cg1_[A-Za-z0-9_-]{43}$/);
  expect(first).not.toBe(second);
});

test("a token is stored as its SHA-256 only, under the two keys of D-57, and names its project", async () => {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);

  await createToken(kv, "10000", TOKEN_A, CREATED_AT);

  expect([...store.keys()].sort()).toEqual([`v1:ci:project:10000`, `v1:ci:token:${sha256Of(TOKEN_A)}`].sort());
  expect(store.get("v1:ci:project:10000")).toEqual({ tokenHash: sha256Of(TOKEN_A), createdAt: CREATED_AT });
  expect(store.get(`v1:ci:token:${sha256Of(TOKEN_A)}`)).toEqual({ projectId: "10000", createdAt: CREATED_AT });
  expect(JSON.stringify([...store.entries()])).not.toContain(TOKEN_A);
  expect(await projectOfToken(kv, TOKEN_A)).toBe("10000");
  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "ACTIVE", createdAt: CREATED_AT });
  expect(await tokenStateOf(kv, "10001")).toEqual({ state: "NONE" });
});

test("a second token is refused while the first is active, and the first stays the one that is accepted", async () => {
  const kv = fakeKv();
  await createToken(kv, "10000", TOKEN_A, CREATED_AT);

  const second = createToken(kv, "10000", TOKEN_B, "2026-12-20T09:05:00.000Z");

  await expect(second).rejects.toThrow(TokenAlreadyActiveError);
  await expect(second).rejects.toThrow("A token is already active. Revoke it before you create a new one.");
  expect(await projectOfToken(kv, TOKEN_A)).toBe("10000");
  expect(await reasonOf(projectOfToken(kv, TOKEN_B))).toBe("UNKNOWN");
});

test("a revoked token is no longer accepted, a new one can be made, and revoking without a token succeeds", async () => {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);
  await createToken(kv, "10000", TOKEN_A, CREATED_AT);

  await revokeToken(kv, "10000");

  expect(store.size).toBe(0);
  expect(await reasonOf(projectOfToken(kv, TOKEN_A))).toBe("UNKNOWN");
  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "NONE" });
  await revokeToken(kv, "10000");
  await createToken(kv, "10000", TOKEN_B, CREATED_AT);
  expect(await projectOfToken(kv, TOKEN_B)).toBe("10000");
});

// The key of the project goes first, so a revocation holds from the first delete.
test("a revocation that stops after its first delete has already ended the token, and a second revocation leaves no key", async () => {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);
  await createToken(kv, "10000", TOKEN_A, CREATED_AT);
  const stopsAfterTheFirstDelete: KvLike = {
    get: (key) => kv.get(key),
    set: (key, value, opts) => kv.set(key, value, opts),
    delete: (key) => (key.startsWith("v1:ci:token:") ? Promise.reject(new Error("synthetic crash")) : kv.delete(key)),
  };

  await expect(revokeToken(stopsAfterTheFirstDelete, "10000")).rejects.toThrow("synthetic crash");

  expect([...store.keys()]).toEqual([`v1:ci:token:${sha256Of(TOKEN_A)}`]);
  expect(await reasonOf(projectOfToken(kv, TOKEN_A))).toBe("NOT_ACTIVE");
  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "NONE" });
  await createToken(kv, "10000", TOKEN_B, CREATED_AT);
  expect(await reasonOf(projectOfToken(kv, TOKEN_A))).toBe("NOT_ACTIVE");
  expect(await projectOfToken(kv, TOKEN_B)).toBe("10000");
});

test("a stored token record or project record that this version does not write is not accepted", async () => {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);
  store.set(`v1:ci:token:${sha256Of(TOKEN_A)}`, { projectId: "10000", createdAt: CREATED_AT, extra: true });
  store.set(`v1:ci:token:${sha256Of(TOKEN_B)}`, { projectId: "10001", createdAt: CREATED_AT });
  store.set("v1:ci:project:10001", { tokenHash: "not a hash", createdAt: CREATED_AT });

  expect(await reasonOf(projectOfToken(kv, TOKEN_A))).toBe("UNREADABLE");
  expect(await reasonOf(projectOfToken(kv, TOKEN_B))).toBe("UNREADABLE");
  expect(await tokenStateOf(kv, "10001")).toEqual({ state: "UNREADABLE" });
});

// A record that cannot be read is no state that a reset changes, since a reset
// leaves the token. Settings offers its revocation, and a create is refused until
// then.
test("an unreadable record of a token is a state of its own, which a create refuses and a revocation clears", async () => {
  const store = new Map<string, unknown>([
    ["v1:ci:project:10000", { tokenHash: sha256Of(TOKEN_A), createdAt: CREATED_AT }],
    [`v1:ci:token:${sha256Of(TOKEN_A)}`, { projectId: 10000 }],
    ["v1:ci:project:10001", { tokenHash: 7 }],
  ]);
  const kv = fakeKv(store);

  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "UNREADABLE" });
  expect(await tokenStateOf(kv, "10001")).toEqual({ state: "UNREADABLE" });
  await expect(createToken(kv, "10000", TOKEN_B, CREATED_AT)).rejects.toBeInstanceOf(TokenUnreadableError);
  await expect(createToken(kv, "10001", TOKEN_B, CREATED_AT)).rejects.toBeInstanceOf(TokenUnreadableError);

  await revokeToken(kv, "10000");
  await revokeToken(kv, "10001");

  expect(store.size).toBe(0);
});

// An unreadable project record is deleted all the same, so the project can have a
// token again.
test("revoking deletes a project record that cannot be read", async () => {
  const store = new Map<string, unknown>([["v1:ci:project:10000", { tokenHash: 7 }]]);
  const kv = fakeKv(store);

  await revokeToken(kv, "10000");

  expect(store.size).toBe(0);
});

test("a token that is created while another create for the project is under way loses on the key of the project", async () => {
  const kv = fakeKv();

  const outcomes = await Promise.allSettled([createToken(kv, "10000", TOKEN_A, CREATED_AT), createToken(kv, "10000", TOKEN_B, CREATED_AT)]);

  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason instanceof TokenAlreadyActiveError] : []))).toEqual([true]);
});

test("a failure of storage on the key of the project is passed on as it is", async () => {
  const failing: KvLike = {
    get: () => Promise.resolve(undefined),
    set: () => Promise.reject(new Error("synthetic outage")),
    delete: () => Promise.resolve(),
  };

  await expect(createToken(failing, "10000", TOKEN_A, CREATED_AT)).rejects.toThrow("synthetic outage");
});

// The two keys are written one after the other, without a transaction. A token is
// active only when both keys are there and name each other. A project record without its token
// record is a token that was not stored completely: a create is refused until a revocation has
// cleared what is left, and nothing is rolled back on its own.
test("a create whose second write fails leaves a token that is not active, which a create refuses and a revocation clears", async () => {
  const store = new Map<string, unknown>();
  const kv = fakeKv(store);
  const failsOnTheTokenKey: KvLike = {
    get: (key) => kv.get(key),
    set: (key, value, opts) => (key.startsWith("v1:ci:token:") ? Promise.reject(new Error("synthetic outage")) : kv.set(key, value, opts)),
    delete: (key) => kv.delete(key),
  };

  await expect(createToken(failsOnTheTokenKey, "10000", TOKEN_A, CREATED_AT)).rejects.toThrow("synthetic outage");
  expect([...store.keys()]).toEqual(["v1:ci:project:10000"]);
  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "INCOMPLETE" });
  expect(await reasonOf(projectOfToken(kv, TOKEN_A))).toBe("UNKNOWN");
  await expect(createToken(kv, "10000", TOKEN_B, CREATED_AT)).rejects.toBeInstanceOf(TokenIncompleteError);
  expect([...store.keys()]).toEqual(["v1:ci:project:10000"]);

  await revokeToken(kv, "10000");

  expect(store.size).toBe(0);
  await createToken(kv, "10000", TOKEN_B, CREATED_AT);
  expect(await tokenStateOf(kv, "10000")).toEqual({ state: "ACTIVE", createdAt: CREATED_AT });
});

test("a project record whose token record names another project is not an active token", async () => {
  const store = new Map<string, unknown>([
    ["v1:ci:project:10000", { tokenHash: sha256Of(TOKEN_A), createdAt: CREATED_AT }],
    [`v1:ci:token:${sha256Of(TOKEN_A)}`, { projectId: "10001", createdAt: CREATED_AT }],
  ]);

  expect(await tokenStateOf(fakeKv(store), "10000")).toEqual({ state: "INCOMPLETE" });
});

// A revocation is the project's own. The record of a project that names the token of
// another one is not active; revoking it deletes that record and leaves the token of the other
// project, which stays accepted.
test("revoking a project whose record names the token of another project leaves that token active", async () => {
  const store = new Map<string, unknown>([
    ["v1:ci:project:10000", { tokenHash: sha256Of(TOKEN_B), createdAt: CREATED_AT }],
    ["v1:ci:project:10001", { tokenHash: sha256Of(TOKEN_B), createdAt: CREATED_AT }],
    [`v1:ci:token:${sha256Of(TOKEN_B)}`, { projectId: "10001", createdAt: CREATED_AT }],
  ]);
  const kv = fakeKv(store);
  expect([await tokenStateOf(kv, "10000"), await tokenStateOf(kv, "10001")]).toEqual([{ state: "INCOMPLETE" }, { state: "ACTIVE", createdAt: CREATED_AT }]);

  await revokeToken(kv, "10000");

  expect([await tokenStateOf(kv, "10000"), await tokenStateOf(kv, "10001")]).toEqual([{ state: "NONE" }, { state: "ACTIVE", createdAt: CREATED_AT }]);
  expect(await projectOfToken(kv, TOKEN_B)).toBe("10001");
});

// The header is found by its name in any case and holds exactly one value
// "Bearer <token>". A header that is missing or not of that form is refused without a read.
test.each<{ name: string; headers: Record<string, string[]>; reason: string }>([
  { name: "no header", headers: {}, reason: "NO_SINGLE_HEADER" },
  { name: "an empty list of values", headers: { authorization: [] }, reason: "NO_SINGLE_HEADER" },
  { name: "two values", headers: { authorization: [`Bearer ${TOKEN_A}`, `Bearer ${TOKEN_A}`] }, reason: "NO_SINGLE_HEADER" },
  { name: "two names that differ in case", headers: { authorization: [`Bearer ${TOKEN_A}`], Authorization: [`Bearer ${TOKEN_A}`] }, reason: "NO_SINGLE_HEADER" },
  { name: "another scheme", headers: { authorization: [`Basic ${TOKEN_A}`] }, reason: "MALFORMED" },
  { name: "a scheme in lower case", headers: { authorization: [`bearer ${TOKEN_A}`] }, reason: "MALFORMED" },
  { name: "a token without its prefix", headers: { authorization: [`Bearer ${"A".repeat(43)}`] }, reason: "MALFORMED" },
  { name: "a token that is one character short", headers: { authorization: [`Bearer ${TOKEN_A.slice(0, -1)}`] }, reason: "MALFORMED" },
  { name: "a token with a character outside base64url", headers: { authorization: [`Bearer cg1_${"A".repeat(42)}=`] }, reason: "MALFORMED" },
  { name: "a space after the token", headers: { authorization: [`Bearer ${TOKEN_A} `] }, reason: "MALFORMED" },
])("the header with $name is refused as $reason", ({ headers, reason }) => {
  let thrown: unknown = undefined;
  try {
    tokenOfHeaders(headers);
  } catch (error: unknown) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(TokenNotAcceptedError);
  expect(thrown instanceof TokenNotAcceptedError ? thrown.reason : undefined).toBe(reason);
});

test.each(["authorization", "Authorization", "AUTHORIZATION"])("the header named %s gives its token", (name) => {
  expect(tokenOfHeaders({ [name]: [`Bearer ${TOKEN_B}`], "content-type": ["application/json"] })).toBe(TOKEN_B);
});

test("a token that is checked reads its two keys and nothing else", async () => {
  const observed = observedKv(fakeKv());
  await createToken(observed.kv, "10000", TOKEN_A, CREATED_AT);
  observed.gets.length = 0;

  await projectOfToken(observed.kv, TOKEN_A);

  expect(observed.gets).toEqual([`v1:ci:token:${sha256Of(TOKEN_A)}`, "v1:ci:project:10000"]);
});
