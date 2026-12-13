import { pingAction } from "./actions";

// The function rovo-ping of manifest.yml, behind the action ping-contextguard. Rovo calls it with
// the inputs of the action and a context; the spike has no input and uses neither.
export const rovoPing = pingAction;
