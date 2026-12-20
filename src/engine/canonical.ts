import { createHash } from "node:crypto";

import { canonicalJson } from "./canonical-json";

// Re-exported so that the interface of this module stays whole. The function is in
// canonical-json.ts, which a module that the frontend bundles can import.

export { canonicalJson };

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
