import { invoke } from "@forge/bridge";

import type { Result } from "../resolvers/result";

export async function call<T>(name: string, payload?: object): Promise<Result<T>> {
  const response = await invoke<Result<T>>(name, payload);
  // The bridge wraps the value in { body, metadata } only when metadata is requested, which
  // this call never does; the branch exists because invoke's return type includes both shapes.
  return "ok" in response ? response : response.body;
}

// What a screen holds of one call. A resolver answers with a Result, and invoke itself can
// reject: with the error with which Forge asks for access, or with one of the runtime.
// Either way the screen shows a text, so both are one state.
export type Loaded<T> = { status: "loading" } | Settled<T>;
export type Settled<T> = { status: "loaded"; data: T } | { status: "failed"; message: string };

// The text of a request that failed and has no text of its own for the user. The
// resolver gives the same one for an error that it does not map.
const COULD_NOT_COMPLETE = "ContextGuard could not complete this request. Try again.";

export function load<T>(name: string, payload: object | undefined, onSettled: (settled: Settled<T>) => void): void {
  call<T>(name, payload).then(
    (answer) => {
      onSettled(answer.ok ? { status: "loaded", data: answer.data } : { status: "failed", message: answer.error.message });
    },
    (reason: unknown) => {
      // What invoke rejects with is no text for a user. Shown as
      // one it was "[object Object]", or the raw error of Forge. It goes to the console of the
      // browser, which is where the message of the runtime about a missing scope is read now,
      // with the name of the call and nothing of its payload.
      console.error(`invoke ${name} was rejected:`, reason);
      onSettled({ status: "failed", message: COULD_NOT_COMPLETE });
    },
  );
}
