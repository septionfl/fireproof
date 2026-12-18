import type { PrefixKv } from "../../src/connector/ports";

// The rule of Forge storage for a key (reference "Key-Value Store limits", read on 18 Dec 2026):
// at most 500 characters, each a letter, a digit, a colon, a dot, an underscore, a hyphen, a hash
// or whitespace, and not whitespace only.
const KEY_OF_FORGE = /^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/;
const MAX_KEY_LENGTH = 500;

export class KeyRefusedByForge extends Error {
  constructor() {
    super("synthetic: Forge storage does not take this key");
    this.name = "KeyRefusedByForge";
  }
}

function refuseUnlessTaken(key: string): void {
  if (key.length > MAX_KEY_LENGTH || !KEY_OF_FORGE.test(key)) {
    throw new KeyRefusedByForge();
  }
}

// A storage that refuses a key as Forge storage does, before anything is read or written. The
// fakes of the tests take any text as a key, so a key that Forge would refuse goes unseen without
// this.
export function kvWithForgeKeyRules(inner: PrefixKv): PrefixKv {
  return {
    async get(key) {
      refuseUnlessTaken(key);
      return inner.get(key);
    },
    async set(key, value, opts) {
      refuseUnlessTaken(key);
      await inner.set(key, value, opts);
    },
    async delete(key) {
      refuseUnlessTaken(key);
      await inner.delete(key);
    },
    keysWithPrefix: (prefix) => inner.keysWithPrefix(prefix),
  };
}
