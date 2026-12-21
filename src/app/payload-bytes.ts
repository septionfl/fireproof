// The page measures a payload in the UTF-8 bytes in which the resolver measures it. The frontend
// uses this module, so it imports nothing.
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

// The envelope of the resolver runCheck, which the page measures before it sends a revision, and
// which is the limit of the body of a POST of the CI gate.
export const RUN_CHECK_ENVELOPE_BYTES = 110_000;
