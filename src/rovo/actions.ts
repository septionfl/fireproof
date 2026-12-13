// The action of the spike. It reads nothing and answers with a fixed text, so
// what the agent says shows whether Rovo called the function.
export function pingAction(): Promise<{ message: string }> {
  return Promise.resolve({ message: "ContextGuard is connected." });
}
