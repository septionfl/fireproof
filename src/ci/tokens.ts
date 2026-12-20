import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { KeyExistsError, type KvLike } from "../adapters/kv-types";
import type { CiTokenState } from "../resolvers/views";

// The prefix lets secret scanning recognise a token; the rest is 32 random bytes.
const TOKEN_PREFIX = "cg1_";
const BEARER = /^Bearer (cg1_[A-Za-z0-9_-]{43})$/;

// Why a token was not accepted. The gate answers every reason alike; the reason
// goes to the log only.
export type NotAcceptedReason = "NO_SINGLE_HEADER" | "MALFORMED" | "UNKNOWN" | "NOT_ACTIVE" | "UNREADABLE";

// The record that could not be read, for the log: an admin replaces it by revoking the token in
// Settings. The key of a token record holds the hash, so only the key of a project
// record is named.
export type UnreadableRecord = { record: "TOKEN" } | { record: "PROJECT"; key: string };

export class TokenNotAcceptedError extends Error {
  readonly reason: NotAcceptedReason;
  readonly unreadable: UnreadableRecord | undefined;

  constructor(reason: NotAcceptedReason, unreadable?: UnreadableRecord) {
    super(`The token was not accepted: ${reason}.`);
    this.name = "TokenNotAcceptedError";
    this.reason = reason;
    this.unreadable = unreadable;
  }
}

export class TokenAlreadyActiveError extends Error {
  constructor() {
    super("A token is already active. Revoke it before you create a new one.");
    this.name = "TokenAlreadyActiveError";
  }
}

// A create that stopped after its first write. Nothing rolls it back on its own; the
// admin revokes it, which deletes what is left.
export class TokenIncompleteError extends Error {
  constructor() {
    super("The last token was not stored completely. Revoke it before you create a new one.");
    this.name = "TokenIncompleteError";
  }
}

// A record of the token that this version does not write. A reset leaves it,
// so the text names the revocation, which deletes it.
export class TokenUnreadableError extends Error {
  constructor() {
    super("The stored token could not be read. Revoke it before you create a new one.");
    this.name = "TokenUnreadableError";
  }
}

// The project of a token has the form that resolveCaller takes.
const TokenRecordSchema = z.strictObject({ projectId: z.string().regex(/^\d+$/), createdAt: z.iso.datetime() });
const ProjectRecordSchema = z.strictObject({ tokenHash: z.string().regex(/^[0-9a-f]{64}$/), createdAt: z.iso.datetime() });

// Both keys are outside v1:p:, so the query of the connector and a reset of the
// project leave them alone.
function tokenKeyOf(tokenHash: string): string {
  return `v1:ci:token:${tokenHash}`;
}

function projectKeyOf(projectId: string): string {
  return `v1:ci:project:${projectId}`;
}

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newCiToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

// Nothing is read before the header has the form of a token, because whoever
// has the URL can call the gate, and every read comes from the budget of app storage that the UI
// and the connector use.
export function tokenOfHeaders(headers: Record<string, string[]>): string {
  const values = Object.entries(headers)
    .filter(([name]) => name.toLowerCase() === "authorization")
    .flatMap(([, given]) => given);
  if (values.length !== 1) {
    throw new TokenNotAcceptedError("NO_SINGLE_HEADER");
  }
  const [value] = values;
  const token = BEARER.exec(value)?.[1];
  if (token === undefined) {
    throw new TokenNotAcceptedError("MALFORMED");
  }
  return token;
}

// The two keys are written one after the other, without a transaction, so a token is
// active only when both are there and name each other, as the gate needs them (point 5). A project
// record without such a token record is a create that stopped after its first write. A record that
// this version does not write is a state of its own (points 8 and 9), which a revocation clears.
export async function tokenStateOf(kv: KvLike, projectId: string): Promise<CiTokenState> {
  const stored = await kv.get(projectKeyOf(projectId));
  if (stored === undefined) {
    return { state: "NONE" };
  }
  const record = ProjectRecordSchema.safeParse(stored);
  if (!record.success) {
    return { state: "UNREADABLE" };
  }
  const storedToken = await kv.get(tokenKeyOf(record.data.tokenHash));
  if (storedToken === undefined) {
    return { state: "INCOMPLETE" };
  }
  const token = TokenRecordSchema.safeParse(storedToken);
  if (!token.success) {
    return { state: "UNREADABLE" };
  }
  if (token.data.projectId !== projectId) {
    return { state: "INCOMPLETE" };
  }
  return { state: "ACTIVE", createdAt: record.data.createdAt };
}

// One token a project. The key of the project is claimed first, so of two creates
// only one stores a token.
export async function createToken(kv: KvLike, projectId: string, token: string, createdAt: string): Promise<void> {
  const { state } = await tokenStateOf(kv, projectId);
  if (state === "INCOMPLETE") {
    throw new TokenIncompleteError();
  }
  if (state === "UNREADABLE") {
    throw new TokenUnreadableError();
  }
  const tokenHash = hashOf(token);
  try {
    await kv.set(projectKeyOf(projectId), { tokenHash, createdAt }, { failIfExists: true });
  } catch (error: unknown) {
    if (error instanceof KeyExistsError) {
      throw new TokenAlreadyActiveError();
    }
    throw error;
  }
  await kv.set(tokenKeyOf(tokenHash), { projectId, createdAt });
}

// The key of the project goes first, and the check needs both keys, so the token is
// revoked from the first delete on. A record that cannot be read is deleted too; a
// token key left behind is never accepted. A token record that names another
// project is that project's token, which stays.
export async function revokeToken(kv: KvLike, projectId: string): Promise<void> {
  const key = projectKeyOf(projectId);
  const stored = await kv.get(key);
  if (stored === undefined) {
    return;
  }
  await kv.delete(key);
  const record = ProjectRecordSchema.safeParse(stored);
  if (!record.success) {
    return;
  }
  const tokenKey = tokenKeyOf(record.data.tokenHash);
  const token = TokenRecordSchema.safeParse(await kv.get(tokenKey));
  if (!token.success || token.data.projectId === projectId) {
    await kv.delete(tokenKey);
  }
}

// The lookup by hash tells nothing by its time, since a caller controls only
// the preimage; the hashes are compared in constant time all the same.
export async function projectOfToken(kv: KvLike, token: string): Promise<string> {
  const tokenHash = hashOf(token);
  const stored = await kv.get(tokenKeyOf(tokenHash));
  if (stored === undefined) {
    throw new TokenNotAcceptedError("UNKNOWN");
  }
  const record = TokenRecordSchema.safeParse(stored);
  if (!record.success) {
    throw new TokenNotAcceptedError("UNREADABLE", { record: "TOKEN" });
  }
  const projectKey = projectKeyOf(record.data.projectId);
  const active = await kv.get(projectKey);
  if (active === undefined) {
    throw new TokenNotAcceptedError("NOT_ACTIVE");
  }
  const project = ProjectRecordSchema.safeParse(active);
  if (!project.success) {
    throw new TokenNotAcceptedError("UNREADABLE", { record: "PROJECT", key: projectKey });
  }
  if (!timingSafeEqual(Buffer.from(project.data.tokenHash, "hex"), Buffer.from(tokenHash, "hex"))) {
    throw new TokenNotAcceptedError("NOT_ACTIVE");
  }
  return record.data.projectId;
}
