export type ErrorCode = "FORBIDDEN" | "NOT_FOUND" | "INPUT_INVALID" | "CONFLICT" | "UPSTREAM";

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } };

export function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function fail(code: ErrorCode, message: string): Result<never> {
  return { ok: false, error: { code, message } };
}
