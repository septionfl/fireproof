// The two token states that only a revocation clears. createToken refuses with these texts, and the
// CI gate section shows them as the token's state. The frontend uses this module, so it imports
// nothing.
export const INCOMPLETE_TOKEN_TEXT = "The last token was not stored completely. Revoke it before you create a new one.";

export const UNREADABLE_TOKEN_TEXT = "The stored token could not be read. Revoke it before you create a new one.";
