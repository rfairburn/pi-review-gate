import { randomBytes } from "node:crypto";
import { execFile, spawn, type ChildProcess, type ExecFileOptions } from "node:child_process";
import { promises as fs, readlink as fsReadlink, Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { boundKilledChild, settleReadOnlyChild, settleWritingChild } from "../capture";
import { isCleanupUnconfirmed, killedChildrenClosed, trackKilledChild } from "../checkpoint/errors";
import { coreFilemodeOverrideFor } from "../git-checkpoint";
import { readCheckoutEolConfig, type CheckoutEolConfig } from "./checkout-eol-config";
import { atomicWrite } from "./durable-write";
import { deleteRecordedNativeSessions } from "./native-session-refs";
import { encodeSourceIdentityComponent, isSourceIdentity, sourceIdentitiesEqual, type SourceIdentity } from "./source-identity";
export type { SourceIdentity } from "./source-identity";
import { GIT_NO_LOCKS_ENV as GIT_ENV, isAbortError, validateSafeId } from "./wave-validation";

const readlinkBuffer = promisify(fsReadlink);

const execFileAsync = promisify(execFile);

/** Spawn a git command with stdin input and capture stdout. */
async function gitSpawn(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input: string | Buffer,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hasInput = typeof input === "string" ? input.length > 0 : input.byteLength > 0;
    let stdinError: NodeJS.ErrnoException | undefined;
    let settled = false;
    let interruption: Error | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      bound.end();
      reject(error);
    };
    const child = spawn("git", args, {
      cwd,
      env,
      timeout: timeoutMs,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const bound = boundKilledChild(child, fail);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: Buffer | string) => { stderr += chunk; });
    child.on("error", (error) => {
      // Node reports an abort here before the killed child has closed, while it
      // can still hold `cwd`. Only a child that never started settles now.
      if (child.pid === undefined) return fail(error);
      interruption ??= error;
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // Commands such as update-index and write-tree do not consume stdin and
      // may close the pipe before Node finishes an empty write. That is benign.
      // For commands that require input, retain the error and report it after
      // the child closes so callers never receive an empty/partial object id.
      if (error.code !== "EPIPE" || hasInput) stdinError = error;
    });
    child.on("close", (code, signal) => {
      if (interruption) return fail(interruption);
      if (settled) return;
      settled = true;
      bound.end();
      if (code !== 0 || signal) {
        reject(new Error(`git ${args.join(" ")} exited with code ${code} signal ${signal}: ${stderr.trim()}`));
      } else if (stdinError) {
        reject(new Error(`git ${args.join(" ")} failed while writing stdin: ${stdinError.message}`));
      } else {
        resolve(stdout.trim());
      }
    });

    // A single end(input) avoids the write/end race seen on Linux when a Git
    // command exits quickly. Waiting for "close" above also ensures all stdio
    // events have settled before the promise completes.
    child.stdin.end(input);
  });
}

export type WaveSourceType = "git-committed" | "git-unborn" | "non-git";

// ── typed capture errors ─────────────────────────────────────────────────────

export type WaveCaptureErrorCode =
  | "workspace_changing_during_capture"
  | "capture_failed"
  | "cancelled"
  | "source_entry_rejected";

/**
 * #467: the specific cause for which one eligible source entry made the
 * isolated capture impossible. Each value maps to exactly one validation
 * branch; other capture failures keep their own codes.
 */
export type WaveCaptureEntryRejectionReason =
  | "untracked_size_limit"
  | "unsupported_entry_type"
  | "symlink_target_absolute"
  | "symlink_target_escapes_root";

/** #467: the source entry that rejected an isolated capture before any worker existed. */
export interface WaveCaptureEntryRejection {
  reason: WaveCaptureEntryRejectionReason;
  /** Capture-root-relative path of the triggering entry, exactly as enumerated. */
  path: string;
  /** Actual capture boundary that contains the entry (the Git top level for Git sources). */
  captureRoot: string;
}

export class WaveCaptureError extends Error {
  constructor(
    message: string,
    public readonly code: WaveCaptureErrorCode,
    public readonly waveId?: string,
    public readonly phase?: string,
    /** Present exactly when code is "source_entry_rejected". */
    public readonly rejectedEntry?: WaveCaptureEntryRejection,
  ) {
    super(message);
    this.name = "WaveCaptureError";
  }
}

/** #467: the typed pre-start entry rejection carried by a capture error, if any. */
export function waveCaptureEntryRejectionOf(error: unknown): WaveCaptureEntryRejection | undefined {
  return error instanceof WaveCaptureError && error.code === "source_entry_rejected"
    ? error.rejectedEntry
    : undefined;
}

function entryRejection(
  message: string,
  reason: WaveCaptureEntryRejectionReason,
  path: string,
  captureRoot: string,
): WaveCaptureError {
  return new WaveCaptureError(message, "source_entry_rejected", undefined, "capturing", { reason, path, captureRoot });
}

export interface WaveSourceDiscovery {
  /** Resolved absolute path of the requested cwd. */
  requestedCwd: string;
  /** Root directory used as the capture boundary. */
  captureRoot: string;
  /** Whether the source is inside a Git worktree. */
  isGit: boolean;
  /** Git top-level working-tree directory (only when isGit is true). */
  gitTopLevel?: string;
  /** Git common-dir (shared metadata directory; only when isGit is true). */
  gitCommonDir?: string;
  /** Git git-dir (.git or equivalent; only when isGit is true). */
  gitDir?: string;
  /** Normalized relative path from capture root to requested cwd. */
  relativeCwd: string;
  /** HEAD commit SHA (only when isGit is true and HEAD is not unborn). */
  headCommit?: string;
  /** Whether HEAD exists but points to no commit (empty repo). */
  headUnborn: boolean;
  /** Classification of the source. */
  sourceType: WaveSourceType;
}

/**
 * Discover the source workspace at `cwd` for wave capture.
 *
 * Performs only read-only Git invocations (no writes to source, index, HEAD, or metadata).
 */
export async function discoverWaveSource(cwd: string, signal?: AbortSignal): Promise<WaveSourceDiscovery> {
  throwIfAborted(signal);
  const resolvedCwd = await fs.realpath(cwd);

  let gitResult: GitProbeResult | null;
  try {
    gitResult = await probeGit(resolvedCwd, signal);
  } catch (err) {
    if (isCleanupUnconfirmed(err)) throw err;
    // Git probe error that is not "not a git repository" — fail capture.
    throw new WaveCaptureError(
      `Git discovery failed: ${err instanceof Error ? err.message : String(err)}`,
      "capture_failed",
    );
  }

  if (!gitResult) {
    return {
      requestedCwd: resolvedCwd,
      captureRoot: resolvedCwd,
      isGit: false,
      relativeCwd: ".",
      headUnborn: false,
      sourceType: "non-git",
    };
  }

  const { topLevel, commonDir, gitDir, headCommit } = gitResult;
  const headInfo = headCommit === undefined
    ? await probeHead(topLevel, signal)
    : { commit: headCommit, unborn: false };

  const relativeCwd = normalizeRelative(relative(topLevel, resolvedCwd));

  const sourceType: WaveSourceType = headInfo.unborn ? "git-unborn" : "git-committed";

  return {
    requestedCwd: resolvedCwd,
    captureRoot: topLevel,
    isGit: true,
    gitTopLevel: topLevel,
    gitCommonDir: commonDir,
    gitDir,
    relativeCwd,
    headCommit: headInfo.commit,
    headUnborn: headInfo.unborn,
    sourceType,
  };
}

// ── internal helpers ──────────────────────────────────────────────────────────

interface GitProbeResult {
  topLevel: string;
  commonDir: string;
  gitDir: string;
  /** HEAD's commit, when the same process could resolve it. */
  headCommit?: string;
}

interface HeadInfo {
  commit: string | undefined;
  unborn: boolean;
}

/** Ask for the repository locations and HEAD's commit in one process. Undefined
 * unless Git answered all four on one line each; the separate probes then decide
 * what is wrong (no repository, an unborn or damaged HEAD, an unusual path). */
async function probeGitWithHead(cwd: string, signal?: AbortSignal): Promise<GitProbeResult | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await settleReadOnlyChild(execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel", "--git-common-dir", "--git-dir", "HEAD^{commit}"],
      { cwd, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
    )));
  } catch (error) {
    if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
    return undefined;
  }
  const [topLevel, commonDir, gitDir, headCommit, ...rest] = stdout.trim().split(/\r?\n/);
  if (!topLevel || !commonDir || !gitDir || rest.length > 0) return undefined;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headCommit ?? "")) return undefined;
  return { topLevel, commonDir: resolve(cwd, commonDir), gitDir: resolve(cwd, gitDir), headCommit };
}

async function probeGit(cwd: string, signal?: AbortSignal): Promise<GitProbeResult | null> {
  const combined = await probeGitWithHead(cwd, signal);
  if (combined) return combined;
  try {
    const { stdout } = await settleReadOnlyChild(execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel", "--git-common-dir", "--git-dir"],
      { cwd, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
    ));

    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 3) {
      return null;
    }

    return {
      topLevel: lines[0],
      commonDir: resolve(cwd, lines[1]),
      gitDir: resolve(cwd, lines[2]),
    };
  } catch (err) {
    // Only classify the explicit "not a git repository" condition as non-Git.
    // Malformed/inaccessible Git metadata/config and other git probe errors
    // must fail capture, never fall back to filesystem enumeration.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("not a git repository") && !(await hasGitMarker(cwd))) {
      return null;
    }
    // Re-throw for non-"not a git repository" errors (malformed config, etc.)
    throw err;
  }
}

async function hasGitMarker(cwd: string): Promise<boolean> {
  let current = resolve(cwd);
  for (;;) {
    if (await fs.lstat(join(current, ".git")).then(() => true, () => false)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function probeHead(topLevel: string, signal?: AbortSignal): Promise<HeadInfo> {
  try {
    const { stdout } = await settleReadOnlyChild(execFileAsync(
      "git",
      ["rev-parse", "--verify", "HEAD^{commit}"],
      { cwd: topLevel, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
    ));
    return { commit: stdout.trim(), unborn: false };
  } catch (error) {
    if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
    // A repository is unborn only when HEAD is a valid symbolic ref whose
    // target does not exist. Detached/corrupt/inaccessible HEAD failures must
    // not be reclassified as an empty repository.
    let headRef: string;
    try {
      const { stdout } = await settleReadOnlyChild(execFileAsync(
        "git",
        ["symbolic-ref", "-q", "HEAD"],
        { cwd: topLevel, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
      ));
      headRef = stdout.trim();
    } catch (refError) {
      throw isCleanupUnconfirmed(refError) ? refError : error;
    }
    if (!headRef) throw error;
    try {
      await settleReadOnlyChild(execFileAsync(
        "git",
        ["check-ref-format", headRef],
        { cwd: topLevel, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
      ));
    } catch (formatError) {
      throw isCleanupUnconfirmed(formatError) ? formatError : error;
    }
    try {
      await settleReadOnlyChild(execFileAsync(
        "git",
        ["show-ref", "--verify", "--quiet", headRef],
        { cwd: topLevel, env: { ...process.env, ...GIT_ENV }, timeout: 10_000, signal },
      ));
    } catch (showRefError) {
      if (signal?.aborted || isAbortError(showRefError)) throw showRefError;
      if (isExitCode(showRefError, 1)) return { commit: undefined, unborn: true };
      throw showRefError;
    }
    throw error;
  }
}

function isExitCode(error: unknown, code: number): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function normalizeRelative(p: string): string {
  if (!p || p === ".") {
    return ".";
  }
  return p.split(sep).join("/");
}

// ── source-path enumeration ──────────────────────────────────────────────────

/**
 * Enumerate the source paths eligible for a wave snapshot.
 *
 * Returns a deterministic sorted list of normalized repo-relative paths.
 * For Git sources this is the union of HEAD paths, index paths, and
 * non-ignored untracked paths.  For non-Git sources it uses a temporary
 * Git index to honour nested .gitignore files and global exclusions.
 * Git metadata directories (.git) are always omitted.
 */
export async function enumerateWaveSourcePaths(
  discovery: WaveSourceDiscovery,
  signal?: AbortSignal,
): Promise<string[]> {
  return (await enumerateWaveSourcePathSet(discovery, signal)).paths;
}

interface EnumeratedWavePaths {
  paths: string[];
  /** Paths whose current contents are not represented by HEAD or the index. */
  untrackedPaths: Set<string>;
  /** Paths represented by the captured HEAD tree. */
  headPaths: Set<string>;
}

async function enumerateWaveSourcePathSet(
  discovery: WaveSourceDiscovery,
  signal?: AbortSignal,
): Promise<EnumeratedWavePaths> {
  throwIfAborted(signal);
  if (discovery.isGit) {
    return enumerateGitPaths(discovery, signal);
  }
  const paths = await enumerateNonGitPaths(discovery, signal);
  return { paths, untrackedPaths: new Set(paths), headPaths: new Set() };
}

async function enumerateGitPaths(
  discovery: WaveSourceDiscovery,
  signal?: AbortSignal,
): Promise<EnumeratedWavePaths> {
  const root = discovery.gitTopLevel!;
  const paths = new Set<string>();
  const headPaths = new Set<string>();

  // 1. Paths from HEAD (if born)
  if (discovery.headCommit) {
    const listedHeadPaths = await gitNulList("ls-tree", ["-r", "--name-only", "HEAD"], root, signal);
    for (const p of listedHeadPaths) {
      paths.add(p);
      headPaths.add(p);
    }
  }

  // 2. Paths from the real index
  const indexPaths = await gitNulList("ls-files", ["--cached"], root, signal);
  for (const p of indexPaths) paths.add(p);

  // 3. Non-ignored untracked paths
  const untracked = await gitNulList("ls-files", ["--others", "--exclude-standard"], root, signal);
  for (const p of untracked) paths.add(p);

  const sortedPaths = filterAndSort([...paths]);
  const includedPaths = new Set(sortedPaths);
  return {
    paths: sortedPaths,
    untrackedPaths: new Set(filterAndSort(untracked).filter((path) => includedPaths.has(path))),
    headPaths,
  };
}

// ── owned Git children of the non-Git enumerator (#815) ──────────────────────

interface OwnedGitChildOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Operation deadline for this command, also the ceiling on the close wait. */
  timeoutMs: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
}

interface OwnedGitChildResult {
  stdout: string;
  stderr: string;
}

/**
 * The typed cancellation of an owned enumerator child. It keeps the identity
 * Node's own `promisify(execFile)` cancellation had (`AbortError` / `ABORT_ERR`)
 * so the module's existing `signal.aborted || isAbortError(error)` classification
 * still treats a settled cancellation as the expected outcome.
 */
function enumeratorAbortError(args: readonly string[]): Error {
  return Object.assign(new Error(`git ${args.join(" ")} was aborted`), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

/**
 * #815: an owned enumerator Git child whose real `close` event was never
 * observed inside the operation deadline, whether the trigger was the caller's
 * cancellation or the command's own timeout. A kill request never confirms
 * close, so the child may still be live and may still hold its working
 * directory.
 *
 * This identity is deliberately distinct from a settled cancellation and must
 * survive the capture paths: `captureWaveBase` and `wave-controller.ts`
 * classify any failure as `cancelled` while the signal is aborted, and
 * swallowing it there would hide the only evidence that an owned process was
 * left unsettled.
 */
export class WaveChildCloseUnconfirmedError extends Error {
  readonly code = "wave_child_close_unconfirmed";
  constructor(message: string) {
    super(message);
    this.name = "WaveChildCloseUnconfirmedError";
  }
}

/** Whether this failure reports an owned child whose close was never confirmed. */
export function isWaveChildCloseUnconfirmedError(error: unknown): boolean {
  return error instanceof WaveChildCloseUnconfirmedError
    || (error instanceof Error && error.name === "WaveChildCloseUnconfirmedError");
}

/** The single deadline outcome when close was never observed: settlement is
 * uncertain. The message names the elapsed deadline and the trigger that reached
 * it; it never claims the kill succeeded, because close was never observed. */
function enumeratorCloseUnconfirmedError(
  args: readonly string[],
  timeoutMs: number,
  trigger: "cancellation" | "timeout",
): Error {
  const cause = trigger === "cancellation"
    ? "was aborted"
    : `reached the ${timeoutMs}ms command timeout`;
  return new WaveChildCloseUnconfirmedError(
    `git ${args.join(" ")} ${cause} but its close event was not observed within the `
    + `${timeoutMs}ms operation deadline; the owned process may still be live and may `
    + "still hold its working directory",
  );
}


/** Whether a failed child result is only the artifact of a kill (ours, or the
 * command's own timeout kill) rather than a real command outcome. A buffer
 * overflow is deliberately NOT an artifact: Node killed the child for it, but
 * the overflow classification below must keep receiving that exact error. */
function isKillArtifact(error: Error): boolean {
  if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  return (error as { killed?: boolean }).killed === true
    || typeof (error as { signal?: unknown }).signal === "string";
}

/**
 * Run one owned Git child of the non-Git enumerator and settle only after that
 * child's real `close` event, following the contract already pinned for
 * checkpoint Git children in `src/checkpoint/run-git.ts`.
 *
 * `promisify(execFile)` settles an aborted child at the moment the signal fires,
 * while the killed `git.exe` can still hold its working directory; the
 * enumerator then removes the very directory it made that child's cwd, Windows
 * reports EBUSY, and the temp directory is leaked. Here an abort only kills the
 * child, and only the child's `close` event settles the promise — bounded by the
 * command's own operation deadline, which reports a truthful cleanup-uncertain
 * failure if the close never arrives.
 *
 * A child's own failure (including Node's `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`
 * error) is still reported unchanged, so the overflow diagnostic below keeps its
 * exact existing shape. The `timeout` and `maxBuffer` options are still handed to
 * `execFile` unchanged; only the cancellation ownership moves here.
 */
function runOwnedGitChild(
  args: readonly string[],
  options: OwnedGitChildOptions,
): Promise<OwnedGitChildResult> {
  const argv = [...args];
  return new Promise<OwnedGitChildResult>((resolvePromise, reject) => {
    // A signal that is already aborted never spawns: starting an owned child
    // only to kill it would leak a Git process into the cancelled turn and let
    // the cancellation be reported before its close was ever awaited.
    if (options.signal?.aborted) {
      reject(enumeratorAbortError(argv));
      return;
    }
    let child: ChildProcess;
    let settled = false;
    let closed = false;
    let aborted = false;
    let completion: (OwnedGitChildResult & { error: Error | null }) | undefined;

    const finish = (error: Error | null, result?: OwnedGitChildResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolvePromise(result!);
    };

    const settleWhenClosed = (): void => {
      // Both the child's `close` event and its `execFile` callback are required:
      // Node invokes that callback from the close handler, so this is the moment
      // the owned process is really gone and can no longer hold its cwd.
      if (settled || !closed || completion === undefined) return;
      const { error, stdout, stderr } = completion;
      if (error !== null && !isKillArtifact(error)) {
        // A real command failure outranks our own cancellation, exactly as the
        // previous `execFileAsync` call reported it.
        finish(error);
      } else if (aborted) {
        // Positive settlement of the killed child: now the cancellation is a
        // truthful expected outcome.
        finish(enumeratorAbortError(argv));
      } else if (error !== null) {
        finish(error);
      } else {
        finish(null, { stdout, stderr });
      }
    };

    const kill = (): void => {
      trackKilledChild(child);
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
    };

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      kill();
      // Reported by the child's close event below; the operation deadline
      // (never extended here) bounds that wait.
    };

    // One deadline policy for both triggers. Reaching it means neither the
    // child's close event nor its execFile callback has settled this operation,
    // and a kill request never confirms close: the child may still be live and
    // may still hold its cwd, so the outcome is reported as unconfirmed close
    // whether the trigger was the caller's cancellation or the command's own
    // timeout. The trigger stays in the diagnostic.
    const reportUnconfirmedClose = (): void => {
      if (settled) return;
      kill();
      trackKilledChild(child, true);
      finish(enumeratorCloseUnconfirmedError(argv, options.timeoutMs, aborted ? "cancellation" : "timeout"));
    };
    const deadline = setTimeout(reportUnconfirmedClose, options.timeoutMs);

    try {
      // No `signal` option: Node's own abort handling settles the callback at
      // the abort event rather than at close, which is the defect being fixed.
      // The kill stays ours so that only the child's close can settle this.
      const commandOptions: ExecFileOptions & { encoding: "utf8" } = {
        // The explicit spelling of execFile's default encoding, so the callback
        // is typed for text output.
        encoding: "utf8",
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
      };
      if (options.maxBufferBytes !== undefined) commandOptions.maxBuffer = options.maxBufferBytes;
      child = execFile("git", argv, commandOptions, (error, stdout, stderr) => {
        completion = { error: error ?? null, stdout, stderr };
        settleWhenClosed();
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    child.on("close", () => {
      closed = true;
      settleWhenClosed();
    });
    // Re-check after registration: an abort between the pre-spawn check and this
    // listener would otherwise be lost and the owned child allowed to run.
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Bounded window for removing this module's own temp directories (#815). On
 * Windows a just-killed owned child can keep its working-directory handle open
 * while the kernel finishes teardown, so the first removal can fail with EBUSY,
 * ENOTEMPTY or EPERM even though nothing is wrong. Only those transient codes are
 * retried, and only within an explicit attempt cap with fixed delays; anything
 * else fails immediately. The cap replaces a wall-clock deadline so a backward
 * system-clock adjustment can never lengthen the window, and the cap is checked
 * before every wait so no further attempt can start after it is reached. The
 * first attempt is unconditional.
 */
const OWNED_TMP_REMOVAL_MAX_ATTEMPTS = 20;
const OWNED_TMP_REMOVAL_INTERVAL_MS = 50;
const OWNED_TMP_TRANSIENT_REMOVAL_CODES: ReadonlySet<string> = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Remove one temp directory this module created, tolerating the
 * bounded transient window above. This never throws: a cleanup problem must not
 * replace the caller's own result or error. When removal is still unconfirmed
 * the leftover is disclosed instead of swallowed, so a leaked directory is
 * visible rather than silent (the previous `.catch(() => {})` did the opposite).
 */
async function removeOwnedTempDir(dir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const transient = typeof code === "string" && OWNED_TMP_TRANSIENT_REMOVAL_CODES.has(code);
      if (!transient || attempt >= OWNED_TMP_REMOVAL_MAX_ATTEMPTS) break;
      await delay(OWNED_TMP_REMOVAL_INTERVAL_MS);
    }
  }
  discloseLeftover(dir, lastError);
}

/**
 * Disclose a temp directory this module could not remove. This module has no
 * caller-supplied notice channel on the enumeration path (`onNativeSessionRefusal`
 * is capture-specific and is only ever fed native-session refusals), so the
 * leftover is reported on the process warning stream. This is the same
 * "cleanup unconfirmed" disclosure role that the console.warn sink in
 * src/bundle-initialization.ts plays for bundle resources, on the standard Node
 * channel because nothing here is capture-scoped. The sink is failure-insulated:
 * a throwing logger can never replace the caller's result or error.
 */
function discloseLeftover(dir: string, error: unknown): void {
  try {
    process.emitWarning(
      `review gate: wave capture cleanup unconfirmed; a temporary directory was left in place: ${dir}`,
      {
        code: (error as NodeJS.ErrnoException | undefined)?.code ?? "ERR_WAVE_ENUMERATOR_CLEANUP",
        detail: error instanceof Error ? error.message : String(error),
      },
    );
  } catch { /* preserve the caller's result or error */ }
}

async function enumerateNonGitPaths(
  discovery: WaveSourceDiscovery,
  signal?: AbortSignal,
): Promise<string[]> {
  const root = discovery.captureRoot;
  throwIfAborted(signal);
  const tmpDir = await fs.mkdtemp(join(tmpdir(), "pi-wave-enum-"));

  try {
    // Initialize a minimal Git repo in the temp directory.
    await runOwnedGitChild(
      ["init", "--quiet"],
      { cwd: tmpDir, env: { ...process.env, ...GIT_ENV }, timeoutMs: 10_000, signal },
    );

    // Configure the worktree so Git can find .gitignore files in the source.
    await runOwnedGitChild(
      ["config", "core.worktree", root],
      { cwd: tmpDir, env: { ...process.env, ...GIT_ENV }, timeoutMs: 10_000, signal },
    );

    // Use the temp repo env: empty index means --others lists every non-ignored
    // worktree file, honoring nested .gitignore and global excludes.
    const env = {
      ...process.env,
      ...GIT_ENV,
      GIT_DIR: join(tmpDir, ".git"),
      GIT_WORK_TREE: root,
    };

    let stdout: string;
    try {
      ({ stdout } = await runOwnedGitChild(
        ["ls-files", "--others", "--exclude-standard", "-z"],
        { cwd: root, env, timeoutMs: 15_000, maxBufferBytes: 64 * 1024 * 1024, signal },
      ));
    } catch (error) {
      // Only Node's explicit buffer-overflow code warrants narrower-scope
      // guidance. Cancellation and other command failures keep their handling.
      if (signal?.aborted || isAbortError(error)
        || !(error instanceof Error)
        || (error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw error;
      }
      // Node identifies the overflowing stream in these exact messages. Never
      // copy an arbitrary message, stdout/stderr, stack, cause, or error fields:
      // they can contain inventory paths, file contents, or credentials.
      const context = error.message === "stdout maxBuffer length exceeded"
        || error.message === "stderr maxBuffer length exceeded"
        ? `: ${error.message}`
        : " (overflowing stream not identified)";
      // JSON quotes/escapes C0 controls and backslashes; also encode Unicode
      // controls, format characters and line separators so workspace text stays
      // inert. Encode UTF-16 units so even supplementary controls are reversible.
      const workspace = JSON.stringify(root).replace(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
        (character) => character.split("").map(
          (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ).join(""),
      );
      throw new Error(
        `Non-Git source inventory command \`git ls-files --others --exclude-standard -z\` ` +
        `failed for selected workspace ${workspace}: the 64 MiB (67108864 bytes) maxBuffer limit was exceeded. ` +
        `Original failure: ERR_CHILD_PROCESS_STDIO_MAXBUFFER${context}. ` +
        `Choose a narrower workspace (the intended project directory) and retry.`,
      );
    }

    return filterAndSort(stdout.split("\0").filter(Boolean).map(normalizeRelative));
  } finally {
    // Bounded, transient-tolerant, and never swallowed: by this point every
    // owned child above has closed (or its close was reported as unconfirmed),
    // so a remaining refusal is either the OS still releasing the killed
    // child's handle or a real problem, and both are disclosed rather than
    // hidden. A cleanup failure can never replace the result or error the
    // caller is already receiving. Unlike the folders of #1363, this one is
    // removed even then (#815): it holds only an empty repository that the
    // child reads, so nothing is lost if a stuck one still has it open.
    await removeOwnedTempDir(tmpDir);
  }
}

/** Run a git command that outputs NUL-delimited paths. */
async function gitNulList(
  cmd: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  // For ls-tree and ls-files, -z goes before the rest.
  const orderedArgs = cmd === "ls-tree"
    ? [cmd, "-z", ...args]
    : [cmd, ...args, "-z"];

  const { stdout } = await settleReadOnlyChild(execFileAsync(
    "git",
    orderedArgs,
    { cwd, env: { ...process.env, ...GIT_ENV }, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, signal },
  ));
  return stdout.split("\0").filter(Boolean).map(normalizeRelative);
}

/** Remove git-metadata paths and return a sorted unique list. */
function filterAndSort(paths: string[]): string[] {
  const filtered = paths
    .filter((p) => !isGitMetadata(p))
    .sort();
  // Deduplicate while preserving sort order.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of filtered) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function isGitMetadata(p: string): boolean {
  return p.split("/").some((part) => part === ".git");
}

// ── synthetic wave base capture ──────────────────────────────────────────────

/** Per-file provenance entry inside a wave capture. */
export interface WaveEntry {
  /** Normalized repo-relative path. */
  path: string;
  /** Git mode string: "100644" | "100755" | "120000". */
  mode: string;
  /** Blob object SHA-1 (hex). */
  blobId: string;
  /** Size in bytes of the blob content. */
  size: number;
}

/** Options for capturing a synthetic wave base. */
export interface WaveCaptureOptions {
  /** Working directory to capture from. */
  cwd: string;
  /** Maximum total bytes allowed across non-ignored untracked blobs. Tracked/indexed blobs are always captured. */
  maxSnapshotBytes: number;
  /** Wave identifier (generated if omitted). */
  waveId?: string;
  /** Parent artifact directory for the wave root. */
  artifactDir?: string;
  /** Maximum number of capture attempts before giving up on consistency. Default 3. */
  maxCaptureAttempts?: number;
  /** Garbage-collect completed non-recovery wave roots older than this age. Zero disables GC. */
  artifactTtlMs?: number;
  /** Delete the native Pi sessions recorded under a wave root this GC already decided to remove. */
  deleteNativeSessions?: boolean;
  /** Abort signal used to cancel discovery, staging, verification, and checkout preparation. */
  signal?: AbortSignal;
  /** @internal Per-invocation capture fault hooks used by regression tests. */
  hooks?: WaveCaptureHooks;
  /**
   * Existing caller notice channel, used only to disclose a native Pi session
   * that opt-in cleanup (#533) refused to delete while its recording root was
   * removed. Never invoked when the setting is Off or nothing was refused.
   */
  onNativeSessionRefusal?: (message: string) => void;
}

/** @internal Per-invocation capture fault hooks used by regression tests. */
export interface WaveCaptureHooks {
  mutateSourceBetweenCaptureAndVerify?: (
    discovery: WaveSourceDiscovery,
    entries: WaveEntry[],
  ) => Promise<void> | void;
  /** After the verification tree matches, before the final source checks. */
  afterVerificationStaging?: (discovery: WaveSourceDiscovery) => Promise<void> | void;
}

/** Obtain the same strong root identity at capture, landing and recovery.
 * On NTFS, a path stat can omit the volume ID (dev=0) even though an opened
 * directory handle reports it. Never persist the incomplete path identity. */
export async function readSourceRootIdentity(root: string): Promise<SourceIdentity> {
  const windows = process.platform === "win32";
  const before = windows ? await fs.lstat(root, { bigint: true }) : await fs.lstat(root);
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error(`Source root is not a non-symlink directory: ${root}`);
  }
  if (process.platform !== "win32") {
    if (!isSourceIdentity({ dev: before.dev, ino: before.ino })) {
      throw new Error(`Source root identity (dev=${before.dev}, ino=${before.ino}) is not stable on this platform. Refusing to capture without a strong directory identity.`);
    }
    return { dev: before.dev as number, ino: before.ino as number };
  }

  const held = await fs.open(root, "r");
  try {
    const opened = await held.stat({ bigint: true });
    const after = await fs.lstat(root, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink()) {
      throw new Error(`Source root changed while reading its identity: ${root}`);
    }
    // Reopen the path while retaining the first handle. This also detects a
    // cross-volume retarget where both path stats omit dev and inode numbers
    // happen to coincide; a second handle must name the original volume.
    const reopened = await fs.open(root, "r");
    try {
      const current = await reopened.stat({ bigint: true });
      if (!opened.isDirectory() || !current.isDirectory()
        || opened.dev <= 0n || opened.ino <= 0n
        || opened.dev !== current.dev || opened.ino !== current.ino
        || before.ino !== opened.ino || after.ino !== opened.ino
        || (before.dev !== 0n && before.dev !== opened.dev)
        || (after.dev !== 0n && after.dev !== opened.dev)) {
        throw new Error(`Source root identity changed or is incomplete: ${root}`);
      }
      return { dev: encodeSourceIdentityComponent(opened.dev), ino: encodeSourceIdentityComponent(opened.ino) };
    } finally {
      await reopened.close();
    }
  } finally {
    await held.close();
  }
}

/** Provenance returned after a successful wave base capture. */
export interface WaveCaptureResult {
  /** The wave identifier. */
  waveId: string;
  /**
   * Root (original) wave identity of this capture's continuation chain.
   * Continuation captures carry the original wave id explicitly so candidate
   * lineage is never inferred from wave-id text. Defaults to waveId when
   * absent (original captures and pre-lineage records).
   */
  rootWaveId?: string;
  /**
   * Continuation generation of this capture: 0 for the original wave, N for
   * its Nth continuation. Only meaningful together with rootWaveId.
   */
  continuationGeneration?: number;
  /** Path to the private bare Git repository. */
  repositoryPath: string;
  /** Wave root directory (parent of the bare repo). */
  waveRoot: string;
  /** Base commit SHA. */
  baseCommit: string;
  /** Full ref name pinned to the base commit. */
  baseRef: string;
  /** Source discovery used for this capture. */
  discovery: WaveSourceDiscovery;
  /** Per-file provenance entries. */
  entries: WaveEntry[];
  /** Total bytes captured across all blobs. */
  totalBytes: number;
  /** Paths included in the snapshot. */
  paths: string[];
  /** Immutable identity of the source capture root (dev+ino). */
  sourceIdentity: SourceIdentity;
}

/**
 * Capture a synthetic wave base commit from the current filesystem state.
 *
 * Creates a private bare Git repository and a single commit whose tree
 * reflects the current filesystem. For committed Git sources the base
 * commit is parented by the captured source HEAD; unborn and non-Git
 * sources produce root commits.
 *
 * Uses torn-snapshot detection: after capturing eligible paths and bytes,
 * verifies a second observation before pinning. Retries on consistency
 * mismatch up to maxCaptureAttempts.
 *
 * For Git sources the private repository is pinned to the source checkout's
 * effective `core.autocrlf`/`core.eol` before anything is staged, and the
 * verification pass re-reads them so a mid-capture change retries like any
 * other torn snapshot.
 */
export async function captureWaveBase(options: WaveCaptureOptions): Promise<WaveCaptureResult> {
  const {
    cwd,
    maxSnapshotBytes,
    waveId: givenWaveId,
    artifactDir,
    maxCaptureAttempts: givenMaxAttempts,
    artifactTtlMs = 30 * 24 * 60 * 60 * 1000,
    deleteNativeSessions = false,
    signal,
    hooks,
    onNativeSessionRefusal,
  } = options;
  if (signal?.aborted) {
    throw new WaveCaptureError("Wave capture cancelled.", "cancelled", givenWaveId, "capturing");
  }

  if (!Number.isSafeInteger(artifactTtlMs) || artifactTtlMs < 0) {
    throw new Error(`Invalid artifactTtlMs: ${artifactTtlMs}. Must be a non-negative safe integer.`);
  }

  // Validate maxSnapshotBytes: must be a non-negative finite integer.
  if (!Number.isFinite(maxSnapshotBytes) || maxSnapshotBytes < 0 || !Number.isInteger(maxSnapshotBytes)) {
    throw new Error(
      `Invalid maxSnapshotBytes: ${maxSnapshotBytes}. Must be a non-negative finite integer.`,
    );
  }

  // Validate maxCaptureAttempts: must be a positive integer.
  const maxAttempts = givenMaxAttempts ?? DEFAULT_MAX_CAPTURE_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(
      `Invalid maxCaptureAttempts: ${givenMaxAttempts}. Must be a positive integer.`,
    );
  }

  // Validate caller-provided waveId: must be a single safe ref/path segment.
  if (givenWaveId !== undefined) {
    validateWaveId(givenWaveId);
  }

  // 3. Determine the effective artifact parent and validate it is outside the source.
  //    (This is done once before the retry loop — artifactDir is caller-controlled.)
  let artifactParent: string;
  if (artifactDir !== undefined) {
    if (typeof artifactDir !== "string" || artifactDir.length === 0) {
      throw new Error(`Invalid artifactDir: must be a non-empty string or undefined.`);
    }
    const resolved = resolve(artifactDir);
    // Resolve symlinks when the path exists; fall back to resolved path otherwise.
    try {
      artifactParent = await fs.realpath(resolved);
    } catch {
      artifactParent = resolved;
    }
  } else {
    artifactParent = await fs.realpath(resolve(tmpdir()));
  }
  throwIfAborted(signal);
  await pruneCompletedWaveRoots(artifactParent, artifactTtlMs, Date.now(), signal, deleteNativeSessions, onNativeSessionRefusal);

  // 4. Retry loop with torn-snapshot detection.
  //    Discovery and path enumeration happen inside the loop so each retry
  //    sees the current source state.
  const waveId = givenWaveId ?? generateWaveId();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(signal);
    // Re-discover the source on each attempt.
    const discovery = await discoverWaveSource(cwd, signal);
    const sourceIdentity = await readSourceRootIdentity(discovery.captureRoot);
    const enumeratedPaths = await enumerateWaveSourcePathSet(discovery, signal);
    // Containment check: reject if artifactParent is inside or equal to sourceRoot.
    const sourceRoot = await fs.realpath(discovery.captureRoot);
    const sourceRelative = relative(sourceRoot, artifactParent);
    const isOutsideSource =
      sourceRelative === ".." ||
      sourceRelative.startsWith(".." + sep) ||
      isAbsolute(sourceRelative);
    if (!isOutsideSource) {
      throw new Error(
        `Invalid artifactDir: "${artifactDir ?? artifactParent}" resolves inside the source capture root "${sourceRoot}".`,
      );
    }

    // Capture and worker checkouts must honor the source's effective Git EOL settings.
    const eolConfig = discovery.isGit
      ? await readCheckoutEolConfig(discovery.captureRoot, signal)
      : undefined;

    let waveRoot: string | undefined;
    try {
      waveRoot = await fs.mkdtemp(join(artifactParent, "wave-"));
      const repoPath = join(waveRoot, "wave-repo.git");
      if (discovery.isGit) {
        // Local clone lets Git reuse immutable object storage through hardlinks
        // instead of repacking the entire reachable history through fetch.
        // The clone is private: refs/index/worktrees are still independent.
        try {
          await gitCmd(
            "clone",
            ["--bare", "--local", "--quiet", discovery.captureRoot, repoPath],
            waveRoot,
            signal,
            120_000,
          );
        } catch (error) {
          if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
          // Hardlinks can be prohibited across filesystems or by a sandbox.
          // Fall back to Git's direct local object copy, which remains much
          // cheaper than fetch/repack and keeps the wave repository standalone.
          await fs.rm(repoPath, { recursive: true, force: true }).catch(() => {});
          await gitCmd(
            "clone",
            ["--bare", "--no-hardlinks", "--quiet", discovery.captureRoot, repoPath],
            waveRoot,
            signal,
            120_000,
          );
        }
      } else {
        await fs.mkdir(repoPath, { recursive: true });
        await gitCmd("init", ["--bare", "--quiet"], repoPath, signal);
      }
      // Stage only after setting the config shared by every wave worktree.
      if (eolConfig) await applyCheckoutEolConfig(repoPath, eolConfig, signal);
      const parentCommit = discovery.sourceType === "git-committed"
        ? discovery.headCommit
        : undefined;

      // Build the current filesystem tree through one private Git index. HEAD
      // entries are reused, while current-different and eligible new paths are
      // handed to one native `git add -A` operation.
      const staged = await buildTreeWithGitIndex(
        repoPath,
        discovery,
        enumeratedPaths,
        maxSnapshotBytes,
        parentCommit,
        signal,
      );

      // ── Test seam: allow injection of mutations between capture and verify ──
      await hooks?.mutateSourceBetweenCaptureAndVerify?.(discovery, staged.entries);
      // ────────────────────────────────────────────────────────────────────────
      throwIfAborted(signal);

      // Verify consistency with a second observation before pinning.
      const verification = await verifyCaptureConsistency(
        cwd,
        discovery,
        enumeratedPaths,
        repoPath,
        maxSnapshotBytes,
        parentCommit,
        staged.treeSha,
        eolConfig,
        hooks?.afterVerificationStaging,
        signal,
      );
      if (!verification.consistent) {
        // Consistency mismatch — clean up and retry.
        throw new Error(`Capture consistency check failed: ${verification.reason}`);
      }
      const verifiedIdentity = await readSourceRootIdentity(discovery.captureRoot);
      if (!sourceIdentitiesEqual(verifiedIdentity, sourceIdentity)) {
        throw new Error("Capture consistency check failed: source root identity changed during capture.");
      }

      // Pin the already-created synthetic commit only after consistency passes.
      const baseCommit = staged.commitSha;
      const baseRef = `refs/pi-review-gate/waves/${waveId}/base`;
      await gitCmd("update-ref", [baseRef, baseCommit], repoPath, signal);
      await fs.rm(staged.indexFile, { force: true }).catch(() => {});

      const capture: WaveCaptureResult = {
        waveId,
        // Record the explicit continuation lineage: a fresh capture is always
        // generation 0 of its own root wave.
        rootWaveId: waveId,
        continuationGeneration: 0,
        repositoryPath: repoPath,
        waveRoot,
        baseCommit,
        baseRef,
        discovery,
        entries: staged.entries,
        totalBytes: staged.totalBytes,
        paths: staged.entries.map((e) => e.path),
        sourceIdentity,
      };
      // Publish the capture record before reporting success: the complete
      // pretty-JSON body is written to an owned same-directory temp file,
      // file-synced, and atomically renamed onto its final name, so a reader
      // observes either the complete record or no record at all. On the
      // legitimate production path the target name is absent because the wave
      // root comes from this invocation's fresh `mkdtemp`; the shared writer is
      // the ordinary rename form, so it replaces a target name when one is
      // present and adds no exclusive-create or hard-link requirement.
      // `useDefaultFileMode` keeps the record's previous file mode (the
      // filesystem default, 0o666 masked by the process umask) inside the 0o700
      // wave root instead of the helper's 0o600 default. Durability limits: the
      // staged file is file-synced before publication and the parent directory
      // sync is explicit best-effort, so this is not a power-loss or multi-file
      // transaction guarantee.
      await atomicWrite(
        join(waveRoot, "capture.json"),
        `${JSON.stringify(capture, null, 2)}\n`,
        { useDefaultFileMode: true },
      );
      return capture;
    } catch (err) {
      // Clean up wave root on any failure after creation, but never beneath a
      // Git child that may still be live: that folder is kept and named.
      const unconfirmed = isWaveChildCloseUnconfirmedError(err) || isCleanupUnconfirmed(err);
      if (waveRoot) {
        if (unconfirmed) discloseLeftover(waveRoot, err);
        else await removeOwnedTempDir(waveRoot);
      }

      // #815: an owned child whose close was never confirmed is a
      // real settlement failure, not a settled cancellation. It is preserved
      // ahead of the abort classification below, which would otherwise rename
      // it to `cancelled` whenever the caller happened to be cancelling too.
      if (unconfirmed) throw err;
      if (signal?.aborted || isAbortError(err)) {
        throw new WaveCaptureError("Wave capture cancelled.", "cancelled", waveId, "capturing");
      }

      // If this was a consistency mismatch and we have retries left, continue.
      if (err instanceof Error && err.message.startsWith("Capture consistency check failed")) {
        if (attempt < maxAttempts) {
          continue;
        }
        // Exhausted retries — return classified error.
        throw new WaveCaptureError(
          `Workspace changed during capture after ${maxAttempts} attempt(s). ` +
          `Source was not stable enough to produce a consistent snapshot.`,
          "workspace_changing_during_capture",
        );
      }

      // Non-consistency errors are immediate failures.
      throw err;
    }
  }

  // Should not be reached, but satisfy TypeScript.
  throw new WaveCaptureError(
    `Workspace changed during capture after ${maxAttempts} attempt(s).`,
    "workspace_changing_during_capture",
  );
}

export async function readWaveCaptureRecord(waveRoot: string): Promise<WaveCaptureResult> {
  const resolvedRoot = await fs.realpath(resolve(waveRoot));
  const parsed = JSON.parse(await fs.readFile(join(resolvedRoot, "capture.json"), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid wave capture record.");
  const record = parsed as Record<string, unknown>;
  if (typeof record.waveId !== "string"
    || typeof record.waveRoot !== "string"
    || typeof record.repositoryPath !== "string"
    || typeof record.baseCommit !== "string"
    || typeof record.baseRef !== "string"
    || !record.discovery
    || !Array.isArray(record.entries)
    || !Array.isArray(record.paths)
    || !isSourceIdentity(record.sourceIdentity)) {
    throw new Error("Invalid wave capture record.");
  }
  if (await fs.realpath(resolve(record.waveRoot)) !== resolvedRoot) {
    throw new Error("Wave capture record root does not match its containing directory.");
  }
  const repositoryPath = await fs.realpath(resolve(record.repositoryPath));
  const relativeRepository = relative(resolvedRoot, repositoryPath);
  if (isAbsolute(relativeRepository) || relativeRepository === ".." || relativeRepository.startsWith(`..${sep}`)) {
    throw new Error("Wave capture repository is outside the wave root.");
  }
  return parsed as WaveCaptureResult;
}

/** Remove only old, terminal wave roots that are not needed for conflict recovery. */
export async function pruneCompletedWaveRoots(
  artifactParent: string,
  ttlMs: number,
  nowMs = Date.now(),
  signal?: AbortSignal,
  /** Opt-in: delete the native Pi sessions a removed root recorded (issue #533). */
  deleteNativeSessions = false,
  /** Discloses a session that stayed behind; see `WaveCaptureOptions`. */
  onNativeSessionRefusal?: (message: string) => void,
): Promise<string[]> {
  if (ttlMs === 0) return [];
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) {
    throw new Error("ttlMs must be a non-negative safe integer");
  }
  const removed: string[] = [];
  // A killed Git child may still be using one of them. The next capture tries again.
  if (!(await killedChildrenClosed(0))) return removed;
  const entries = await fs.readdir(artifactParent, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    throwIfAborted(signal);
    if (!entry.isDirectory() || !entry.name.startsWith("wave-")) continue;
    const root = join(artifactParent, entry.name);
    const stat = await fs.lstat(root).catch(() => undefined);
    if (!stat?.isDirectory() || stat.isSymbolicLink() || nowMs - stat.mtimeMs < ttlMs) continue;
    const manifestPath = join(root, "wave-manifest.json");
    const manifestStat = await fs.lstat(manifestPath).catch(() => undefined);
    if (!manifestStat?.isFile() || manifestStat.size > 1024 * 1024) continue;
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (manifest.version !== 1 || manifest.repositoryPath !== join(root, "wave-repo.git")) continue;
    if (manifest.phase !== "completed" && manifest.phase !== "aborted") continue;
    if (manifest.landingStatus === "recovery_required" || manifest.landingStatus === "conflicted") continue;
    if (manifest.integrationStatus === "conflicted" || manifest.integrationStatus === "error") continue;
    if (await hasProtectedOperation(root, manifest.landingStatus === "landed")) continue;
    // Existing eligibility and timing are unchanged; this only adds the
    // opt-in deletion of the sessions this root itself recorded.
    if (deleteNativeSessions) {
      const cleanup = await deleteRecordedNativeSessions(root);
      if (cleanup.refused.length > 0) {
        onNativeSessionRefusal?.(
          `review gate: ${cleanup.refused.length} spawned Pi session(s) in ${root} were retained, not deleted: ${cleanup.refused.join("; ")}`,
        );
      }
    }
    await fs.rm(root, { recursive: true, force: true });
    removed.push(root);
  }
  return removed;
}

async function hasProtectedOperation(waveRoot: string, waveLanded: boolean): Promise<boolean> {
  const artifacts = join(waveRoot, "artifacts");
  const taskEntries = await fs.readdir(artifacts, { withFileTypes: true }).catch(() => []);
  for (const task of taskEntries) {
    if (!task.isDirectory()) continue;
    const path = join(artifacts, task.name, "operation.json");
    const value = await fs.readFile(path, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>).catch(() => undefined);
    if (!value) continue;
    if (["running", "compacting", "retrying", "reviewing", "paused_recoverable", "failed_critical"].includes(String(value.state))) {
      return true;
    }
    // A verified recovery checkpoint is the only durable copy of unlanded
    // executor work. Never let ordinary TTL pruning remove it.
    // A follow-up can be completed (review settled) but not yet landed.
    // The wave's landing status still describes the preceding turn then.
    const pendingFollowUp = value.state !== "landed" && Array.isArray(value.instructions)
      && value.instructions.some(instruction => instruction?.action === "continue");
    if ((!waveLanded || pendingFollowUp) && value.checkpoint && typeof value.checkpoint === "object") return true;
  }
  return false;
}

// ── internal: consistency verification ───────────────────────────────────────

/**
 * Verify that the captured entries still match the current filesystem state.
 * Re-reads all eligible paths and compares against the first observation.
 * Also re-discovers the source to detect identity drift (e.g., unborn→committed).
 */
async function verifyCaptureConsistency(
  cwd: string,
  discovery: WaveSourceDiscovery,
  enumeration: EnumeratedWavePaths,
  repoPath: string,
  maxSnapshotBytes: number,
  parentCommit: string | undefined,
  capturedTreeSha: string,
  eolConfig: CheckoutEolConfig | undefined,
  onAfterVerificationStaging?: (discovery: WaveSourceDiscovery) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<{ consistent: true } | { consistent: false; reason: string }> {
  throwIfAborted(signal);

  // Re-discover the source to detect identity drift.
  const reDiscovery = await discoverWaveSource(cwd, signal);
  // Compare all identity fields — any difference means the source changed.
  for (const key of [
    "requestedCwd", "captureRoot", "isGit", "gitTopLevel", "gitCommonDir", "gitDir",
    "relativeCwd", "headCommit", "headUnborn", "sourceType",
  ] as const) {
    if (reDiscovery[key] !== discovery[key]) {
      return { consistent: false, reason: `${key} changed: ${discovery[key]} -> ${reDiscovery[key]}` };
    }
  }

  // Re-enumerate paths from the second discovery to detect path-set drift.
  const reEnumeration = await enumerateWaveSourcePathSet(reDiscovery, signal);
  const reEnumeratedPaths = reEnumeration.paths;
  if (reEnumeratedPaths.length !== enumeration.paths.length) {
    return { consistent: false, reason: "path count changed" };
  }
  for (let i = 0; i < enumeration.paths.length; i += 1) {
    if (reEnumeratedPaths[i] !== enumeration.paths[i]) {
      return { consistent: false, reason: `path at index ${i} changed: ${enumeration.paths[i]} -> ${reEnumeratedPaths[i]}` };
    }
  }
  if (reEnumeration.untrackedPaths.size !== enumeration.untrackedPaths.size) {
    return { consistent: false, reason: "untracked path count changed" };
  }
  for (const path of enumeration.untrackedPaths) {
    if (!reEnumeration.untrackedPaths.has(path)) {
      return { consistent: false, reason: `untracked path classification changed: ${path}` };
    }
  }

  try {
    await validateEligiblePaths(
      reDiscovery.captureRoot,
      reEnumeration.paths,
      reEnumeration.untrackedPaths,
      maxSnapshotBytes,
      signal,
    );
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    return { consistent: false, reason: error instanceof Error ? error.message : String(error) };
  }

  const verificationIndex = join(repoPath, ".wave-verify-index.tmp");
  let verifiedTreeSha: string;
  try {
    verifiedTreeSha = await stageFilesystemTree(
      repoPath,
      reDiscovery,
      reEnumeration,
      parentCommit,
      verificationIndex,
      signal,
    );
  } catch (error) {
    // A Git child that may still be live keeps its index.
    if (!isCleanupUnconfirmed(error)) await fs.rm(verificationIndex, { force: true }).catch(() => {});
    throw error;
  }
  await fs.rm(verificationIndex, { force: true }).catch(() => {});
  if (verifiedTreeSha !== capturedTreeSha) {
    return { consistent: false, reason: "captured filesystem contents changed" };
  }

  // ── Test seam: allow a source mutation after the verification staging pass ──
  await onAfterVerificationStaging?.(reDiscovery);
  throwIfAborted(signal);

  // A matching verification tree uses the previously pinned EOL settings;
  // recheck the source here to catch configuration drift during staging.
  if (eolConfig) {
    let currentEolConfig: CheckoutEolConfig;
    try {
      currentEolConfig = await readCheckoutEolConfig(reDiscovery.captureRoot, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
      return {
        consistent: false,
        reason: `source end-of-line configuration became unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (currentEolConfig.autocrlf !== eolConfig.autocrlf || currentEolConfig.eol !== eolConfig.eol) {
      return {
        consistent: false,
        reason: `source end-of-line configuration changed: core.autocrlf=${eolConfig.autocrlf} core.eol=${eolConfig.eol}`
          + ` -> core.autocrlf=${currentEolConfig.autocrlf} core.eol=${currentEolConfig.eol}`,
      };
    }
  }

  return { consistent: true };
}

const DEFAULT_MAX_CAPTURE_ATTEMPTS = 3;

// ── internal: tree construction ──────────────────────────────────────────────

/**
 * Reject paths whose ancestor directories are symlinks or non-directories.
 * This prevents following symlinked ancestors that could resolve outside
 * the capture root. Called before reading any file bytes.
 */
async function assertNoSymlinkedAncestors(
  captureRoot: string,
  relPath: string,
  ancestorCache: Map<string, Stats | null>,
  signal?: AbortSignal,
): Promise<void> {
  const segments = relPath.split("/");
  const ancestorCount = segments.length - 1;
  for (let i = 0; i < ancestorCount; i++) {
    throwIfAborted(signal);
    const ancestor = segments[i];
    if (!ancestor) continue;
    const ancestorPath = join(captureRoot, ...segments.slice(0, i + 1));
    let st = ancestorCache.get(ancestorPath);
    if (st === undefined) {
      try {
        st = await fs.lstat(ancestorPath);
        ancestorCache.set(ancestorPath, st);
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
          ancestorCache.set(ancestorPath, null);
          return;
        }
        throw err;
      }
    }
    if (st === null) return;
    if (st.isSymbolicLink()) {
      throw new Error(
        `Ancestor "${ancestor}" is a symbolic link; refusing to follow symlinks outside capture root.`,
      );
    }
    if (!st.isDirectory()) {
      throw new Error(
        `Ancestor "${ancestor}" is not a directory on the source filesystem.`,
      );
    }
  }
}

/**
 * Validate eligible filesystem entries without reading regular-file contents.
 * This protects the capture boundary and enforces only the untracked budget;
 * Git performs the actual content reads in one bulk staging operation.
 */
async function validateEligiblePaths(
  captureRoot: string,
  paths: string[],
  untrackedPaths: Set<string>,
  maxSnapshotBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  let untrackedBytes = 0;
  const ancestorCache = new Map<string, Stats | null>();
  // Git can report the capture root with forward slashes on Windows while
  // resolve() returns backslashes, so containment compares one spelling. This
  // normalized root is used only for the equality and prefix checks below.
  const containmentRoot =
    process.platform === "win32" ? captureRoot.replaceAll("/", sep) : captureRoot;

  for (const relPath of paths) {
    throwIfAborted(signal);
    const fullPath = join(captureRoot, relPath);

    await assertNoSymlinkedAncestors(captureRoot, relPath, ancestorCache, signal);

    // Check existence — omit paths absent from the filesystem (tracked deletions).
    let lstat: Stats;
    try {
      lstat = await fs.lstat(fullPath);
    } catch (err) {
      // Only omit ENOENT (missing file); rethrow other errors.
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr?.code === "ENOENT" || nodeErr?.code === "ENOTDIR") {
        continue;
      }
      throw err;
    }

    // Reject unsupported entry types.
    if (!lstat.isFile() && !lstat.isSymbolicLink()) {
      throw entryRejection(
        `Unsupported entry type at "${relPath}": ${lstat.isDirectory() ? "directory" : "special"}. ` +
        `Only regular files and symlinks are supported.`,
        "unsupported_entry_type",
        relPath,
        captureRoot,
      );
    }

    let size: number;

    if (lstat.isSymbolicLink()) {
      // Symlink: read target as raw bytes to avoid UTF-8 round trip.
      const targetBuffer = (await readlinkBuffer(fullPath, { encoding: null })) as unknown as Buffer;
      const symlinkTarget = targetBuffer.toString("utf8");
      // Reject symlinks that escape the capture root.
      if (isAbsolute(symlinkTarget)) {
        throw entryRejection(
          `Symlink target is absolute and rejected: "${relPath}" -> ${symlinkTarget}`,
          "symlink_target_absolute",
          relPath,
          captureRoot,
        );
      }
      const linkDir = fullPath.substring(0, fullPath.lastIndexOf(sep));
      const resolved = resolve(linkDir, symlinkTarget);
      if (!resolved.startsWith(containmentRoot + sep) && resolved !== containmentRoot) {
        throw entryRejection(
          `Symlink target escapes capture root and is rejected: "${relPath}" -> ${symlinkTarget} (resolves to ${resolved})`,
          "symlink_target_escapes_root",
          relPath,
          captureRoot,
        );
      }
      size = targetBuffer.length;

    } else {
      size = lstat.size;
    }

    if (untrackedPaths.has(relPath)) {
      untrackedBytes += size;
      if (untrackedBytes > maxSnapshotBytes) {
        throw entryRejection(
          `Snapshot size limit exceeded for untracked files: ${untrackedBytes} bytes exceeds ` +
          `maxSnapshotBytes of ${maxSnapshotBytes}. The untracked file "${relPath}" ` +
          `(${size} bytes) pushed the untracked total over the limit.`,
          "untracked_size_limit",
          relPath,
          captureRoot,
        );
      }
    }
  }
}

interface StagedWaveTree {
  indexFile: string;
  treeSha: string;
  commitSha: string;
  entries: WaveEntry[];
  totalBytes: number;
}

/**
 * Build the synthetic tree with Git-native bulk operations. A committed source
 * starts from HEAD, so unchanged tracked blobs are reused without being read.
 */
async function buildTreeWithGitIndex(
  repoPath: string,
  discovery: WaveSourceDiscovery,
  enumeration: EnumeratedWavePaths,
  maxSnapshotBytes: number,
  parentCommit: string | undefined,
  signal?: AbortSignal,
): Promise<StagedWaveTree> {
  await validateEligiblePaths(
    discovery.captureRoot,
    enumeration.paths,
    enumeration.untrackedPaths,
    maxSnapshotBytes,
    signal,
  );

  const indexFile = join(repoPath, ".wave-index.tmp");
  const treeSha = await stageFilesystemTree(
    repoPath,
    discovery,
    enumeration,
    parentCommit,
    indexFile,
    signal,
  );
  const commitSha = await createCommitFromTree(repoPath, indexFile, treeSha, parentCommit, signal);
  const entries = await readTreeEntries(repoPath, commitSha, signal);
  return {
    indexFile,
    treeSha,
    commitSha,
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
  };
}

/** Write only to the owned wave config, never to the source or host config. */
async function applyCheckoutEolConfig(
  repoPath: string,
  eolConfig: CheckoutEolConfig,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const configFile = join(repoPath, "config");
  for (const [key, value] of [
    ["core.autocrlf", eolConfig.autocrlf],
    ["core.eol", eolConfig.eol],
  ] as const) {
    await gitCmd("config", ["--file", configFile, "--replace-all", key, value], repoPath, signal);
  }
}

async function stageFilesystemTree(
  repoPath: string,
  discovery: WaveSourceDiscovery,
  enumeration: EnumeratedWavePaths,
  parentCommit: string | undefined,
  indexFile: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  await fs.rm(indexFile, { force: true }).catch(() => {});
  const env = captureIndexEnv(repoPath, indexFile, discovery.captureRoot);

  if (parentCommit) {
    await gitSpawn(["read-tree", parentCommit], repoPath, env, "", 30_000, signal);
  } else {
    await gitSpawn(["read-tree", "--empty"], repoPath, env, "", 30_000, signal);
  }

  const overlayPaths = await determineOverlayPaths(discovery, enumeration, signal);
  if (overlayPaths.length > 0) {
    const pathspec = Buffer.from(`${overlayPaths.join("\0")}\0`, "utf8");
    await gitSpawn(
      [
        "--literal-pathspecs",
        "-c", coreFilemodeOverrideFor(process.platform),
        "add", "-A", "-f",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      repoPath,
      env,
      pathspec,
      120_000,
      signal,
    );
    if (process.platform === "win32" && discovery.gitTopLevel) {
      // Windows worktree stat cannot reliably supply executable bits. The
      // private index starts from HEAD, so core.filemode=false avoids spurious
      // worktree-only modes but would otherwise lose staged index chmods.
      // Restore only regular-file modes from the source index *after* git add:
      // the private index still owns the actual current worktree blob bytes.
      const sourceModes = await readRegularIndexModes(
        discovery.gitTopLevel,
        { ...process.env, ...GIT_ENV },
        signal,
      );
      const capturedModes = await readRegularIndexModes(repoPath, env, signal);
      const executable: string[] = [];
      const nonExecutable: string[] = [];
      for (const path of overlayPaths) {
        const sourceMode = sourceModes.get(path);
        const capturedMode = capturedModes.get(path);
        // Deletions, symlinks, gitlinks and unmerged source entries have no
        // regular stage-0 mode to copy. Never invent one from worktree stat.
        if (!sourceMode || !capturedMode || sourceMode === capturedMode) continue;
        (sourceMode === "100755" ? executable : nonExecutable).push(path);
      }
      for (const [mode, paths] of [["+x", executable], ["-x", nonExecutable]] as const) {
        if (paths.length === 0) continue;
        await gitSpawn(
          ["update-index", `--chmod=${mode}`, "-z", "--stdin"],
          repoPath,
          env,
          Buffer.from(`${paths.join("\0")}\0`, "utf8"),
          30_000,
          signal,
        );
      }
    }
  }

  return gitSpawn(["write-tree"], repoPath, env, "", 30_000, signal);
}

async function determineOverlayPaths(
  discovery: WaveSourceDiscovery,
  enumeration: EnumeratedWavePaths,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!discovery.headCommit || !discovery.gitTopLevel) {
    return enumeration.paths;
  }

  const changed = await gitNulOutput(
    [
      "-c", coreFilemodeOverrideFor(process.platform),
      "diff", "--no-ext-diff", "--ignore-submodules=none",
      "--name-only", "-z", "HEAD", "--",
    ],
    discovery.gitTopLevel,
    { ...process.env, ...GIT_ENV },
    signal,
  );
  const overlay = new Set(changed);

  // New indexed and nonignored untracked files cannot appear in `git diff
  // HEAD` until they are represented by HEAD, so include them explicitly.
  for (const path of enumeration.paths) {
    if (!enumeration.headPaths.has(path)) overlay.add(path);
  }

  // Git intentionally hides assume-unchanged/skip-worktree content from normal
  // diff discovery. Capture current filesystem bytes for those paths anyway.
  const flagged = await gitNulOutput(
    ["ls-files", "-v", "-z"],
    discovery.gitTopLevel,
    { ...process.env, ...GIT_ENV },
    signal,
  );
  for (const record of flagged) {
    if (record.length < 3 || record[1] !== " ") continue;
    const tag = record[0];
    if (tag === "S" || tag === tag.toLowerCase()) {
      overlay.add(record.slice(2));
    }
  }

  return filterAndSort([...overlay]);
}

async function readRegularIndexModes(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Map<string, "100644" | "100755">> {
  const { stdout } = await settleReadOnlyChild(execFileAsync("git", ["ls-files", "--stage", "-z"], {
    cwd,
    env,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    signal,
  }));
  const modes = new Map<string, "100644" | "100755">();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const header = tab < 0 ? "" : entry.slice(0, tab);
    const parsed = /^(100644|100755|120000|160000) [0-9a-f]{40}(?:[0-9a-f]{24})? ([0-3])$/.exec(header);
    if (!parsed || tab === entry.length - 1) {
      throw new Error("Malformed Git stage entry during Windows wave capture.");
    }
    // Unmerged stages cannot represent a source-index mode for worktree
    // content. Git paths follow the first tab, so embedded tabs remain safe.
    if (parsed[2] !== "0" || (parsed[1] !== "100644" && parsed[1] !== "100755")) continue;
    modes.set(normalizeRelative(entry.slice(tab + 1)), parsed[1]);
  }
  return modes;
}

async function createCommitFromTree(
  repoPath: string,
  indexFile: string,
  treeSha: string,
  parentCommit: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const env = {
    ...captureIndexEnv(repoPath, indexFile),
    GIT_AUTHOR_NAME: "pi-review-gate",
    GIT_AUTHOR_EMAIL: "pi-review-gate@local",
    GIT_COMMITTER_NAME: "pi-review-gate",
    GIT_COMMITTER_EMAIL: "pi-review-gate@local",
  };
  const args = ["commit-tree", treeSha];
  if (parentCommit) args.push("-p", parentCommit);
  return gitSpawn(args, repoPath, env, "Synthetic wave base commit\n", 30_000, signal);
}

async function readTreeEntries(
  repoPath: string,
  treeish: string,
  signal?: AbortSignal,
): Promise<WaveEntry[]> {
  const { stdout } = await settleReadOnlyChild(execFileAsync(
    "git",
    ["ls-tree", "-r", "-l", "-z", treeish],
    {
      cwd: repoPath,
      env: { ...process.env, ...GIT_ENV, GIT_DIR: repoPath },
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      signal,
    },
  ));
  const entries: WaveEntry[] = [];
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const match = /^(\d{6}) (\S+) ([0-9a-f]+)\s+([0-9]+|-)\t([\s\S]*)$/.exec(record);
    if (!match || match[2] !== "blob" || match[4] === "-") {
      throw new Error(`Unsupported Git tree entry in wave capture: ${record}`);
    }
    entries.push({
      mode: match[1],
      blobId: match[3],
      size: Number(match[4]),
      path: normalizeRelative(match[5]),
    });
  }
  return entries;
}

function captureIndexEnv(
  repoPath: string,
  indexFile: string,
  workTree?: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...GIT_ENV,
    GIT_DIR: repoPath,
    GIT_INDEX_FILE: indexFile,
    ...(workTree ? { GIT_WORK_TREE: workTree } : {}),
  };
}

async function gitNulOutput(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string[]> {
  const { stdout } = await settleReadOnlyChild(execFileAsync("git", args, {
    cwd,
    env,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    signal,
  }));
  return stdout.split("\0").filter(Boolean).map(normalizeRelative);
}

// ── internal: git command helper ─────────────────────────────────────────────

async function gitCmd(
  cmd: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeout = 30_000,
): Promise<void> {
  await settleWritingChild(execFileAsync(
    "git",
    [cmd, ...args],
    {
      cwd,
      env: { ...process.env, ...GIT_ENV },
      timeout,
      signal,
    },
  ));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Operation cancelled.");
  error.name = "AbortError";
  throw error;
}

// ── internal: wave ID generation ─────────────────────────────────────────────

function generateWaveId(): string {
  return randomBytes(6).toString("hex");
}

/** Validate that a waveId is a single safe ref/path segment. */
function validateWaveId(waveId: string): void {
  validateSafeId(waveId, "waveId");
}
