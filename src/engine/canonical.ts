import { createHash } from "node:crypto";

import { canonicalJson } from "./canonical-json";

// Re-exported so this module's interface stays whole. The function lives in canonical-json.ts,
// which a frontend-bundled module can import.
export { canonicalJson };

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
