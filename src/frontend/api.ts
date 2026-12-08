import { invoke } from "@forge/bridge";

import type { Result } from "../resolvers/result";

export async function call<T>(name: string, payload?: object): Promise<Result<T>> {
  const response = await invoke<Result<T>>(name, payload);
  // The bridge wraps the value in { body, metadata } only when metadata is requested, which
  // this call never does; the branch exists because invoke's return type includes both shapes.
  return "ok" in response ? response : response.body;
}
