import { invoke } from "@forge/bridge";

import type { Result } from "../resolvers/result";

export async function call<T>(name: string, payload?: object): Promise<Result<T>> {
  const response = await invoke<Result<T>>(name, payload);
  // The bridge wraps the value in { body, metadata } only when metadata is requested, which this
  // call never does. The branch exists because invoke's return type includes both shapes.
  return "ok" in response ? response : response.body;
}

// What a screen holds of one call. A resolver answers with a Result, and invoke itself can reject,
// either with Forge's access request error or with a runtime error. Either way the screen shows a
// text, so both are one state.
export type Loaded<T> = { status: "loading" } | Settled<T>;
export type Settled<T> = { status: "loaded"; data: T } | { status: "failed"; message: string };

// The text for a failed request that has no user-facing text of its own. The resolver gives the
// same one for an error it does not map.
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";

export function load<T>(name: string, payload: object | undefined, onSettled: (settled: Settled<T>) => void): void {
  call<T>(name, payload).then(
    (answer) => {
      onSettled(answer.ok ? { status: "loaded", data: answer.data } : { status: "failed", message: answer.error.message });
    },
    (reason: unknown) => {
      // What invoke rejects with is not text for a user. Shown as one, it would be "[object
      // Object]" or Forge's raw error. It goes to the browser console, where the runtime's message
      // about a missing scope is read. The log line holds the call's name and nothing of its
      // payload.
      console.error(`invoke ${name} was rejected:`, reason);
      onSettled({ status: "failed", message: COULD_NOT_COMPLETE });
    },
  );
}
