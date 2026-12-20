import { kvsAsKvLike } from "../adapters/kv";
import { answerGate, type StaticAnswer } from "./gate";

// The function of the web trigger of the CI gate. It runs without a user and without the
// context of a project; the project is the one that the token is bound to.
export function handler(request: unknown): Promise<StaticAnswer> {
  return answerGate(
    {
      kv: kvsAsKvLike,
      now: () => new Date().toISOString(),
      // One line for each failure, as the resolvers write theirs (src/resolvers/handlers.ts).
      log: (line) => {
        console.error(JSON.stringify(line));
      },
    },
    request,
  );
}
