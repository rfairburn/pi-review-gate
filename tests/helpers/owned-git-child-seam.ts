/*
 * #815: test seam for the non-Git enumerator's owned Git children.
 *
 * `src/execution/wave-repository.ts` runs each enumerator command through the
 * callback form of `child_process.execFile` precisely so it can wait for the
 * child's real `close` event. Proving that settlement timing deterministically
 * needs a stand-in child whose kill, `execFile` callback, and `close` event are
 * each driven by the test: a real killed child closes too quickly to tell
 * "settled at the abort event" from "settled at close", and a real long-lived
 * child cannot survive the kill a cancellation is required to perform. The
 * callback and the close event are therefore delivered SEPARATELY, so a test can
 * show that neither settlement nor temp-directory removal proceeds on the
 * callback alone.
 *
 * Two commands are matchable: the inventory command (identified by the
 * `pi-wave-enum-` temporary GIT_DIR only it sets) and the temp-directory
 * commands (`git init --quiet` and `git config core.worktree …`, whose cwd IS
 * that temp directory). Discovery probes, staging, verification, and every other
 * command still run for real, and `promisify(execFile)` keeps working unchanged
 * for every pass-through call.
 *
 * Unlike `promisify(execFile)`, which a module captures at load time, the
 * callback form is resolved on `child_process.execFile` at call time, so the
 * seam has to stay installed while the intercepted command runs.
 */
import { EventEmitter } from "node:events";
// The real CommonJS exports object, deliberately: `import * as ns` would compile
// to a synthesized namespace copy whose properties are getters, and patching that
// copy would not patch the module every caller actually requires.
import childProcess = require("node:child_process");
import type { ChildProcess, ExecFileException, ExecFileOptions } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";

/** One intercepted invocation of an enumerator command. */
export interface InventoryCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: ExecFileOptions;
  /** The enumerator's own temporary directory: its GIT_DIR parent, or its cwd. */
  readonly tempDir: string;
  /** The command's working directory, exactly as the product requested it. */
  readonly cwd: string | undefined;
}

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;

/** Return this from a seam handler to run the intercepted call for real. */
export const PASSTHROUGH = Symbol("owned-git-child-passthrough");

/**
 * One owned Git child whose whole lifecycle is driven by the test. `kill()`
 * records the request the way a real kill would and settles nothing. The
 * `execFile` callback and the `close` event are delivered independently by
 * `deliverCallback`/`deliverCallbackFailure` and `deliverClose`, in the order
 * Node delivers them (callback from its own close handler, then the listener the
 * caller registered afterwards). Nothing settles on its own.
 */
export class FakeOwnedGitChild extends EventEmitter {
  readonly pid = 4_242_424;
  private readonly killSignals: (NodeJS.Signals | number)[] = [];
  private readonly callback: ExecFileCallback;
  private callbackDone = false;
  private closeDone = false;

  constructor(callback: ExecFileCallback) {
    super();
    this.callback = callback;
  }

  /** Whether the product killed this child (the cancellation is delivered). */
  get killRequested(): boolean {
    return this.killSignals.length > 0;
  }

  /** Every kill signal the product requested, in order. */
  get requestedKillSignals(): readonly (NodeJS.Signals | number)[] {
    return this.killSignals;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal ?? "SIGTERM");
    return true;
  }

  /** Whether the child's real `close` event has been delivered. */
  get closeObserved(): boolean {
    return this.closeDone;
  }

  /** Whether the `execFile` callback has been delivered. */
  get callbackObserved(): boolean {
    return this.callbackDone;
  }

  /** Deliver only the `execFile` callback for a normal exit; no `close` event. */
  deliverCallback(output: { stdout?: string; stderr?: string } = {}): void {
    this.deliver(null, output.stdout ?? "", output.stderr ?? "");
  }

  /** Deliver only the `execFile` callback for a failed exit; no `close` event. */
  deliverCallbackFailure(error: Error): void {
    this.deliver(error as ExecFileException, "", "");
  }

  /** Deliver only the child's real `close` event; no `execFile` callback. */
  deliverClose(): void {
    if (this.closeDone) throw new Error("this fake git child already reported close");
    this.closeDone = true;
    this.emit("close", this.callbackFailed ? null : 0, this.callbackFailed ? "SIGKILL" : null);
  }

  /** Deliver the `execFile` callback for a normal exit, then the real `close`. */
  close(output: { stdout?: string; stderr?: string } = {}): void {
    this.deliverCallback(output);
    this.deliverClose();
  }

  /** Deliver the `execFile` callback for a failed exit, then the real `close`. */
  fail(error: Error): void {
    this.deliverCallbackFailure(error);
    this.deliverClose();
  }

  /** Deliver the callback for a child the product killed, then the real `close`. */
  closeAfterKill(): void {
    this.fail(Object.assign(new Error("Command failed: git"), { killed: true, signal: "SIGKILL" }));
  }

  private callbackFailed = false;

  private deliver(error: ExecFileException | null, stdout: string, stderr: string): void {
    if (this.callbackDone) throw new Error("this fake git child already reported its exit");
    this.callbackDone = true;
    this.callbackFailed = error !== null;
    this.callback(error, stdout, stderr);
  }
}

/** The enumerator's inventory command: identified by the temp GIT_DIR only it sets. */
export function isEnumeratorInventoryCall(file: unknown, args: unknown, options: unknown): boolean {
  if (file !== "git" || !Array.isArray(args) || args.join(" ") !== "ls-files --others --exclude-standard -z") {
    return false;
  }
  const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
  return typeof env?.GIT_DIR === "string" && env.GIT_DIR.includes("pi-wave-enum-");
}

/**
 * The enumerator's temp-directory commands: `git init --quiet` and
 * `git config core.worktree …`, whose working directory IS the enum temp
 * directory. This is the command whose cwd a lingering child actually holds.
 */
export function isEnumeratorTempDirCall(file: unknown, args: unknown, options: unknown): boolean {
  if (file !== "git" || !Array.isArray(args)) return false;
  const argv = args as readonly string[];
  const isInit = argv.length === 2 && argv[0] === "init" && argv[1] === "--quiet";
  const isWorktreeConfig = argv.length === 3 && argv[0] === "config" && argv[1] === "core.worktree";
  if (!isInit && !isWorktreeConfig) return false;
  const cwd = (options as { cwd?: unknown } | undefined)?.cwd;
  return typeof cwd === "string" && cwd.includes("pi-wave-enum-");
}

/** Both enumerator-owned commands; the default seam matcher. */
export function isEnumeratorOwnedGitCall(file: unknown, args: unknown, options: unknown): boolean {
  return isEnumeratorInventoryCall(file, args, options) || isEnumeratorTempDirCall(file, args, options);
}

function tempDirOf(options: unknown): string | undefined {
  const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
  if (typeof env?.GIT_DIR === "string") return dirname(env.GIT_DIR);
  const cwd = (options as { cwd?: unknown } | undefined)?.cwd;
  return typeof cwd === "string" ? cwd : undefined;
}

/** A command matcher: return true to intercept the call. */
export type OwnedGitCallMatcher = (file: unknown, args: unknown, options: unknown) => boolean;

export interface OwnedGitChildSeamOptions {
  /** Defaults to every enumerator-owned command. */
  match?: OwnedGitCallMatcher;
}

export interface OwnedGitChildSeam {
  /** Restore the real `child_process.execFile`. */
  restore(): void;
  /** Every intercepted call, in order. */
  readonly calls: InventoryCall[];
  /** Every intercepted child, in order, before the test settles any of them. */
  readonly children: FakeOwnedGitChild[];
  /** The enumerator temporary directories the intercepted commands used. */
  readonly tempDirs: string[];
}

/**
 * Replace `child_process.execFile` with a pass-through that hands matching
 * enumerator commands to `onCall` instead of spawning Git. Everything else,
 * including every `promisify(execFile)` call, reaches the real implementation
 * unchanged. A handler that decides against intercepting one call (a test that
 * wants the real command to run) returns {@link PASSTHROUGH} and the call is
 * forwarded unchanged to the real `execFile`. The caller must
 * {@link OwnedGitChildSeam.restore} the original function when done.
 */
export function installOwnedGitChildSeam(
  onCall: (call: InventoryCall, child: FakeOwnedGitChild) => void | typeof PASSTHROUGH,
  options: OwnedGitChildSeamOptions = {},
): OwnedGitChildSeam {
  const descriptor = Object.getOwnPropertyDescriptor(childProcess, "execFile")!;
  const realExecFile = childProcess.execFile.bind(childProcess) as typeof childProcess.execFile;
  // Captured before the patch so pass-through calls use Node's own promisified
  // execFile, with its exact error enrichment, and never re-enter the seam.
  // This promisifies the ORIGINAL function, not the bound copy: `bind()` drops
  // the `promisify.custom` symbol, and promisifying the copy would resolve with
  // a bare stdout string instead of Node's `{ stdout, stderr }`.
  const realExecFileAsync = promisify(childProcess.execFile);
  const matches = options.match ?? isEnumeratorOwnedGitCall;
  const calls: InventoryCall[] = [];
  const children: FakeOwnedGitChild[] = [];
  const tempDirs: string[] = [];

  const intercepted = Object.assign(
    (...args: unknown[]): ChildProcess => {
      const [file, rawArgs, options_, callback] = args as [unknown, unknown, unknown, unknown];
      const tempDir = matches(file, rawArgs, options_) ? tempDirOf(options_) : undefined;
      if (typeof callback === "function" && typeof tempDir === "string") {
        const cwd = (options_ as { cwd?: unknown } | undefined)?.cwd;
        const call: InventoryCall = {
          file: file as string,
          args: rawArgs as readonly string[],
          options: options_ as ExecFileOptions,
          tempDir,
          cwd: typeof cwd === "string" ? cwd : undefined,
        };
        calls.push(call);
        tempDirs.push(tempDir);
        const child = new FakeOwnedGitChild(callback as ExecFileCallback);
        if (onCall(call, child) !== PASSTHROUGH) {
          children.push(child);
          return child as unknown as ChildProcess;
        }
      }
      return (realExecFile as unknown as (...forwarded: unknown[]) => ChildProcess)(...args);
    },
    {
      [promisify.custom]: (file: string, args: string[], options_: ExecFileOptions) =>
        realExecFileAsync(file, args, options_),
    },
  );

  // Installed as a plain writable data descriptor and restored to the captured
  // original descriptor, which is never merged with a value.
  Object.defineProperty(childProcess, "execFile", { value: intercepted, writable: true, configurable: true });
  return {
    restore: () => Object.defineProperty(childProcess, "execFile", descriptor),
    calls,
    children,
    tempDirs,
  };
}
