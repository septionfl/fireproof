import { kvsAsKvLike } from "../adapters/kv";
import { answerGate, type StaticAnswer } from "./gate";

// The CI gate's web trigger function. It runs without a user and without a project context; the
// project is the one that the token is bound to.
export function handler(request: unknown): Promise<StaticAnswer> {
  return answerGate(
    {
      kv: kvsAsKvLike,
      now: () => new Date().toISOString(),
      // One line per failure, as the resolvers write theirs (src/resolvers/handlers.ts).
      log: (line) => {
        console.error(JSON.stringify(line));
      },
    },
    request,
  );
}
