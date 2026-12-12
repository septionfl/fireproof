import { invoke } from "@forge/bridge";

import type { Result } from "../resolvers/result";

export async function call<T>(name: string, payload?: object): Promise<Result<T>> {
  const response = await invoke<Result<T>>(name, payload);
  // The bridge wraps the value in { body, metadata } only when metadata is requested, which
  // this call never does; the branch exists because invoke's return type includes both shapes.
  return "ok" in response ? response : response.body;
}

// What a screen holds of one call. A resolver answers with a Result, and invoke itself can
// reject, with a message of the runtime.
// Either way the screen shows the message, so both are one state.
export type Loaded<T> = { status: "loading" } | Settled<T>;
export type Settled<T> = { status: "loaded"; data: T } | { status: "failed"; message: string };

export function load<T>(name: string, payload: object | undefined, onSettled: (settled: Settled<T>) => void): void {
  call<T>(name, payload).then(
    (answer) => {
      onSettled(answer.ok ? { status: "loaded", data: answer.data } : { status: "failed", message: answer.error.message });
    },
    (reason: unknown) => {
      onSettled({ status: "failed", message: String(reason) });
    },
  );
}
