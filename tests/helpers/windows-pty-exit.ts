/**
 * On Windows, node-pty sends `exit` when the terminal's output closes, and sets
 * the exit code from a separate callback once the process itself has ended. When
 * the output closes first, the event has no code, but the real one follows.
 */

/** How long a code may follow its exit event before the event is passed on without one. */
export const LATE_EXIT_CODE_MS = 10_000;
const POLL_MS = 5;

interface PtyExit {
  readonly exitCode: number;
  readonly signal?: number;
}

/**
 * Like `pty.onExit`, but an event without a code waits for the code node-pty
 * then receives for that same process. Nothing is assumed: if no code arrives in
 * time, the listener gets the original event, so a check for a code still fails.
 */
export function onExitWithCode(
  pty: { onExit(listener: (event: PtyExit) => void): { dispose(): void } },
  listener: (event: PtyExit) => void,
  timeoutMs = LATE_EXIT_CODE_MS,
): { dispose(): void } {
  let timer: NodeJS.Timeout | undefined;
  const subscription = pty.onExit((event) => {
    // The pinned library's own record for this terminal; other platforms have none.
    const agent = (pty as { readonly _agent?: { readonly exitCode?: unknown } })._agent;
    if (event?.exitCode !== undefined || agent === undefined) {
      listener(event);
      return;
    }
    const started = performance.now();
    const look = (): void => {
      const waited = performance.now() - started;
      const code = agent.exitCode;
      if (code === undefined && waited < timeoutMs) {
        timer = setTimeout(look, POLL_MS);
        return;
      }
      timer = undefined;
      process.stderr.write(code === undefined
        ? `Windows PTY exit: no exit code within ${timeoutMs} ms of the exit event (#1369)\n`
        : `Windows PTY exit: the exit code followed the exit event by ${Math.round(waited)} ms (#1369)\n`);
      listener(code === undefined ? event : { ...event, exitCode: code as number });
    };
    look();
  });
  return {
    dispose(): void {
      clearTimeout(timer);
      subscription.dispose();
    },
  };
}
