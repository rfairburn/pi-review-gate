/**
 * One real terminal session for a test, on the pinned `@lydell/node-pty`.
 *
 * `withPty` owns the child from spawn to confirmed exit. However its body ends,
 * the child is stopped and its own exit is observed before `withPty` settles. A
 * child that cannot be confirmed gone fails the test.
 *
 * The child gets exactly the environment it is given, plus `TERM` (node-pty also
 * sets `PWD` on POSIX). Terminal queries are never answered.
 */
import { stripVTControlCharacters } from "node:util";
import type { IPty } from "@lydell/node-pty";
import { Terminal } from "@xterm/headless";
import { ChangeSignal } from "./change-signal";
import { onExitWithCode } from "./windows-pty-exit";

/** How long a POSIX child may take to act on SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 1_000;
/** Windows gives a program that handles the closing console several seconds before ending it. */
const EXIT_CONFIRM_MS = 30_000;
/** Conditions on files have no output event, so they are also read on this cadence. */
const RECHECK_MS = 150;

export interface PtyOptions {
  readonly file: string;
  readonly args: string[];
  readonly cwd: string;
  /** The whole environment; undefined values are left out. */
  readonly env: NodeJS.ProcessEnv;
  readonly cols?: number;
  readonly rows?: number;
  /** Limit for the whole session. No wait runs past it. */
  readonly limitMs: number;
}

export interface PtyExit {
  readonly exitCode: number;
  /** Absent when the child exited by itself. */
  readonly signal?: number;
}

/** Why no terminal can be opened here, if so. */
export function ptyProblem(): string | undefined {
  try {
    loadPty();
    return undefined;
  } catch (error) {
    return `the pinned @lydell/node-pty cannot be loaded: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function loadPty(): typeof import("@lydell/node-pty") {
  return require("@lydell/node-pty") as typeof import("@lydell/node-pty");
}

/** False when no such process group exists. */
function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  // Zero and one would address this test's own group or every process.
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`refusing to signal pid ${pid}`);
  // Windows has no POSIX process groups. Signal only the owned PID there.
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Signal a child that has not been reaped, and its group. The group is named by
 * the child's pid. Until the child has started its own session that group does
 * not exist, and it is still in the caller's group, so only the child is signalled.
 */
export function signalOwnedChild(pid: number, signal: NodeJS.Signals): void {
  if (signalGroup(pid, signal)) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone. The caller waits for the exit itself.
  }
}

export class TestPty {
  private readonly pty: IPty;
  private readonly terminal: Terminal;
  private readonly subscriptions: { dispose(): void }[];
  private readonly changed = new ChangeSignal();
  private readonly deadline: number;
  /** Output the terminal has drawn, so it always agrees with `screen()`. */
  private output = "";
  private received = 0;
  private sentAt = 0;
  private exited?: PtyExit;

  constructor(private readonly options: PtyOptions) {
    const { file, args, cwd, cols = 120, rows = 40 } = options;
    // Everything that can fail comes before the spawn.
    const { spawn } = loadPty();
    const env = Object.fromEntries(Object.entries(options.env).filter(([, value]) => value !== undefined));
    if (process.platform === "win32") {
      const root = env.SystemRoot ?? process.env.SystemRoot ?? process.env.WINDIR;
      if (!root) throw new Error("Windows PTY requires SystemRoot");
      env.SystemRoot = root;
    }
    this.terminal = new Terminal({ cols, rows, allowProposedApi: true });
    this.deadline = performance.now() + options.limitMs;
    this.pty = spawn(file, args, { name: "xterm-256color", cols, rows, cwd, env: { ...env, TERM: "xterm-256color" }, useConptyDll: true });
    this.subscriptions = [
      this.pty.onData((data) => {
        this.received += data.length;
        this.terminal.write(data, () => {
          this.output += data;
          this.changed.notify();
        });
      }),
      onExitWithCode(this.pty, ({ exitCode, signal }) => {
        this.exited = signal ? { exitCode, signal } : { exitCode };
        this.changed.notify();
      }),
    ];
  }

  /** On Windows this is 0 until the terminal has connected. */
  get pid(): number {
    return this.pty.pid;
  }

  /** The child's own exit, once observed. */
  get exit(): PtyExit | undefined {
    return this.exited;
  }

  /** The rows the terminal shows now. */
  screen(): string[] {
    const buffer = this.terminal.buffer.active;
    return Array.from({ length: this.terminal.rows }, (_, row) =>
      buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "");
  }

  /** Output drawn since the last `send`, with its control sequences. */
  freshRaw(): string {
    return this.output.slice(this.sentAt);
  }

  /** Text drawn since the last `send`, in output order and without control sequences. */
  fresh(): string {
    return stripVTControlCharacters(this.freshRaw());
  }

  /** Type `keys`, then keep reading for `settleMs`. */
  async send(keys: string, settleMs: number): Promise<void> {
    if (this.exited) throw new Error("the terminal's child exited before the next input");
    this.sentAt = this.received;
    this.pty.write(keys);
    await this.settle(settleMs);
  }

  /** Keep reading for `ms`, or until the child exits. */
  async settle(ms: number): Promise<void> {
    await this.until(() => false, ms);
  }

  /** Whether `check` holds within `timeoutMs`. Ends early when the child exits. */
  async until(check: () => boolean, timeoutMs: number): Promise<boolean> {
    const left = this.deadline - performance.now();
    // A timer may fire just under a millisecond early.
    if (left < 1) throw new Error(`the terminal session exceeded its ${this.options.limitMs}ms limit`);
    let met = false;
    let failure: unknown;
    const done = (): boolean => {
      try {
        met = check();
      } catch (error) {
        failure = error;
      }
      return met || failure !== undefined || this.exited !== undefined;
    };
    // Node truncates fractional timer delays; do not lose another millisecond at the session limit.
    await this.changed.waitForRecheck(done, Math.min(timeoutMs, Math.ceil(left)), "terminal", undefined, RECHECK_MS).catch(() => undefined);
    if (failure !== undefined) throw failure;
    return met;
  }

  /** Like `until`, but a condition that does not hold fails with the latest output. */
  async waitFor(what: string, check: () => boolean, timeoutMs: number): Promise<void> {
    if (await this.until(check, timeoutMs)) return;
    const reason = this.exited ? `the child exited (${JSON.stringify(this.exited)}) before` : "timed out waiting for";
    throw new Error(`${reason} ${what}; latest output:\n${this.fresh().slice(-4_000)}`);
  }

  /** Wait for the child to exit by itself. */
  async waitForExit(timeoutMs: number): Promise<PtyExit> {
    await this.waitFor("the child's exit", () => this.exited !== undefined, timeoutMs);
    return this.exited!;
  }

  /** Stop the child and what it started, and confirm its exit. `withPty` calls this. */
  async close(): Promise<void> {
    const settled = (timeoutMs: number): Promise<void> =>
      this.changed.waitFor(() => this.exited !== undefined, timeoutMs, "exit").catch(() => undefined);
    try {
      if (process.platform === "win32") {
        // Closing the console is the one way node-pty stops a Windows child. It
        // ends every program attached to it.
        if (!this.exited) this.pty.kill();
        await settled(EXIT_CONFIRM_MS);
        if (this.exited) {
          const { closeExitedOwnedConptyReader } = await import("./session-host-native-windows-harness");
          await closeExitedOwnedConptyReader(this.pty);
        }
      } else {
        if (!this.exited) {
          signalOwnedChild(this.pid, "SIGTERM");
          await settled(TERM_GRACE_MS);
        }
        if (this.exited) {
          // The child has been reaped. Its pid stays reserved while anything it
          // started is left in the group, so only the group is addressed.
          signalGroup(this.pid, "SIGKILL");
        } else {
          signalOwnedChild(this.pid, "SIGKILL");
          await settled(EXIT_CONFIRM_MS);
        }
      }
    } finally {
      for (const subscription of this.subscriptions) subscription.dispose();
      this.terminal.dispose();
    }
    if (!this.exited) throw new Error(`the terminal's child ${this.pid} was not confirmed gone`);
  }
}

/** Run `body` against a new terminal session, then stop the child and confirm its exit. */
export async function withPty<T>(options: PtyOptions, body: (pty: TestPty) => T | Promise<T>): Promise<T> {
  const pty = new TestPty(options);
  let result: T;
  try {
    result = await body(pty);
  } catch (error) {
    await pty.close().catch((cleanup: unknown) => {
      throw new AggregateError([error, cleanup], `${String(error)}\nand cleanup failed: ${String(cleanup)}`);
    });
    throw error;
  }
  await pty.close();
  return result;
}
