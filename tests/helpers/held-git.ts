import { ChildProcess } from "node:child_process";
import type { TestContext } from "node:test";

/**
 * Make one real Git command look as if it survives being killed.
 *
 * The first command matching `words` is killed as soon as it starts: through
 * `child.kill`, and by firing the caller's own limit of `timeoutMs` at once. The
 * kill has no effect, and the child's exit is held back until the caller's
 * 60-second wait for it, shortened to nothing here, has ended. The real process
 * finishes by itself. `started` settles once it is running, and
 * `later` lists the Git commands started after it.
 */
export function holdGit(t: TestContext, words: Pick<RegExp, "test">, timeoutMs?: number): { later: string[]; started: Promise<void>; closed: () => Promise<unknown> } {
  let held: ChildProcess | undefined;
  let limited = false;
  let events: Array<() => void> | undefined = [];
  let closed: Promise<unknown> | undefined;
  const later: string[] = [];
  let begin!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  const release = () => { const pending = events ?? []; events = undefined; for (const emit of pending) emit(); };
  // A test that fails early leaves neither the process nor its events behind.
  t.after(() => { release(); if (held?.exitCode === null && held.signalCode === null) kill.call(held, "SIGKILL"); });
  const prototype = ChildProcess.prototype as unknown as { spawn(options: { args?: string[] }): unknown };
  const spawn = prototype.spawn, kill = ChildProcess.prototype.kill, timeout = globalThis.setTimeout;
  t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals) {
    return this === held ? true : kill.call(this, signal);
  });
  t.mock.method(globalThis, "setTimeout", ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (held !== undefined && ms === 60_000 && run.toString().includes("killedChildUnconfirmed")) {
      return timeout(() => { run(...args); setImmediate(release); }, 0);
    }
    if (held !== undefined && !limited && ms === timeoutMs) {
      limited = true;
      return timeout(run, 0, ...args);
    }
    return timeout(run, ms, ...args);
  }) as typeof setTimeout);
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    const command = (options.args ?? []).join(" ");
    if (held !== undefined) later.push(command);
    const result = spawn.call(this, options);
    if (held === undefined && words.test(command)) {
      held = this;
      const emit = this.emit.bind(this) as (event: string, ...args: unknown[]) => boolean;
      this.emit = ((event: string, ...args: unknown[]) => {
        if (events === undefined || (event !== "exit" && event !== "close")) return emit(event, ...args);
        events.push(() => emit(event, ...args));
        return true;
      }) as typeof this.emit;
      closed = new Promise((resolve) => this.once("close", resolve));
      queueMicrotask(() => { this.kill("SIGTERM"); begin(); });
    }
    return result;
  });
  return { later, started, closed: () => closed ?? Promise.reject(new Error("no Git command was held")) };
}
