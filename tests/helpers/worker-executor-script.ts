/** A fast fake must not exit before the parent writes its prompt: EPIPE triggers recovery. */
export function afterExecutorPrompt(lines: readonly string[]): string {
  return [
    "process.stdin.once('end', () => {",
    ...lines,
    "});",
    "process.stdin.resume();",
  ].join("\n");
}
