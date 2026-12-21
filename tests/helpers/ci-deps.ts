import type { KvLike } from "../../src/adapters/kv-types";
import type { HandlerDeps } from "../../src/resolvers/handlers";

// A URL on a host that the reserved domain .invalid keeps from being any site.
export const SYNTHETIC_GATE_URL = "https://ci-gate.synthetic.invalid/gate";

// What the resolvers of the CI gate are given: the storage of the site, the URL of the web trigger,
// and tokens of the right form, one after the other.
export function ciDeps(kv: KvLike): HandlerDeps["ci"] {
  let drawn = 0;
  return {
    kv,
    gateUrl: () => Promise.resolve(SYNTHETIC_GATE_URL),
    newToken: () => {
      drawn += 1;
      return `cg1_${String(drawn).padStart(43, "0")}`;
    },
  };
}
