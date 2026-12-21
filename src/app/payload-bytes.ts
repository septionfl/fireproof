// The page measures a payload in the same UTF-8 bytes that the resolver measures. The frontend uses
// this module, so it imports nothing.
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

// The runCheck resolver's envelope, which the page measures before it sends a revision. It is also
// the limit for a CI gate POST's body.
export const RUN_CHECK_ENVELOPE_BYTES = 110_000;

// A revision has at most this many bytes of JSON text. The page previews pasted resources against
// it, so it lives here and not in assessment.ts, which reaches node:crypto.
export const MAX_REVISION_BYTES = 100_000;
