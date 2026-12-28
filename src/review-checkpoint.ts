/* Durable parent-review checkpoints. No live second read is used for comparison.
 * Git uses the pinned commit/patch backend; non-Git uses the same raw-entry
 * representation as Git's non-ignored untracked entries for EVERY eligible file.
 * This module does not restore or write a target index.
 *
 * Raw (non-Git) records never live inside an ordinary workspace (#301). Every
 * raw record is stored in the live Pi session's namespace under the Pi-resolved
 * agent-data directory:
 *
 *   <agentDir>/sessions/pi-review-gate/<sessionId>/checkpoints/<workspace-key>/<windowId>-<owner>/record.json
 *
 * for persisted and in-memory (`--no-session`) sessions alike. The location is
 * derived only from the trusted caller scope (live session id + agent dir) and
 * the canonical workspace root, never from a stored descriptor path or the
 * conversation file's directory. When that agent-data directory (or an
 * ancestor such as its `.pi` parent) is itself the selected workspace, capture
 * skips exactly those owned records and nothing else (#461).
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { promisify } from "node:util";
import {
  GitCheckpointError,
  armGitCheckpoint, advanceGitCheckpoint, loadGitCheckpoint, compareGitCheckpoints, releaseGitCheckpointPin,
  gitCheckpointDiscoveryEnv, isSafeWindowId, type GitCheckpointDescriptor, type GitCheckpointOptions,
  type GitCheckpointResult, type GitCheckpointRecord, type GitCheckpointUntrackedEntry,
} from "./git-checkpoint";
import { handleStatExact, isStoredFileId, lstatExact, sameFileId, type ExactFileStat } from "./exact-file-stat";
import { isMalformedRootGitConfigDiagnostic } from "./checkpoint/audit";
import type { ReviewEvidenceUnavailableStage } from "./checkpoint/errors";
import { piAgentDir, type ConfigPathResolution } from "./config-path";
import { UNTRACKED_READ_CHUNK_BYTES } from "./checkpoint/capture";
import { isStrictBase64 } from "./checkpoint/record";
import { isAbortClassified, isCaptureDeadlineExpired, isCleanupUnconfirmed, preserveAdvanceFailure, throwIfAborted, unlessUnconfirmed, withKeptFolder, type CheckpointAdvanceResult } from "./checkpoint/errors";
import { boundKilledChild } from "./capture";
import { ReviewCaptureTimeoutError, withReviewCaptureDeadline } from "./review-capture-deadline";
import { ReviewEvidenceCaptureFailure } from "./review-evidence";

const exec = promisify(execFile);
const FORMAT = "prg-parent-raw/v2";
/** Current raw descriptor format. Earlier raw formats are not accepted. */
export const RAW_REVIEW_CHECKPOINT_FORMAT = FORMAT;
const MAX_BYTES = 512 * 1024 * 1024;
/** Pi's conversation-session directory name inside the agent-data directory. */
const SESSIONS_DIRECTORY = "sessions";
/** This extension's namespace inside `<agentDir>/sessions`. */
const SESSION_NAMESPACE = "pi-review-gate";
const CHECKPOINTS_DIRECTORY = "checkpoints";
/** Detail prefix for owned-record damage (missing/corrupt record data) that a
 * restart may treat as recoverable. Identity, scope, and storage-location
 * failures never carry it. */
export const RAW_CHECKPOINT_DAMAGE_PREFIX = "checkpoint record damaged: ";

/**
 * Trusted live-session storage scope supplied by the caller (never read from a
 * descriptor). `sessionId` is the live Pi session id (present for persisted
 * and in-memory sessions); `agentDir` is Pi's resolved agent-data directory.
 */
export interface ReviewCheckpointScope {
  readonly agentDir: string;
  readonly sessionId: string;
}
export type ReviewCheckpointOptions = GitCheckpointOptions & {
  scope?: ReviewCheckpointScope;
  /** Budget for one whole primary capture (default 5000 ms). Read only by the
   * capture entrypoints; loads, comparisons, advances and releases ignore it. */
  reviewCaptureTimeoutMs?: number;
};

export type ReviewCheckpointDescriptor =
  | { kind: "git"; checkpoint: GitCheckpointDescriptor }
  | { kind: "raw"; format: typeof FORMAT; sessionId: string; root: string; windowId: string; owner: string; digest: string };
export type ReviewCheckpointResult<T> = GitCheckpointResult<T> | { status: "failed"; reason: "raw_checkpoint_failed"; detail: string; evidenceCaptureFailure?: true; evidenceUnavailableStage?: ReviewEvidenceUnavailableStage };
export interface ReviewCheckpointState { kind: "file" | "symlink"; mode: number; bytes?: Buffer; target?: string }
export interface ReviewCheckpointChange { path: string; old?: ReviewCheckpointState; new?: ReviewCheckpointState }
export interface ReviewCheckpointComparison { changes: ReviewCheckpointChange[] }
interface RawRecord { format: typeof FORMAT; sessionId: string; root: string; windowId: string; owner: string; entries: GitCheckpointUntrackedEntry[] }
type RawDescriptor = Extract<ReviewCheckpointDescriptor, { kind: "raw" }>;

/** Owned-record damage: carries the recoverable-damage prefix. */
class RawCheckpointDamage extends Error {
  constructor(detail: string) { super(`${RAW_CHECKPOINT_DAMAGE_PREFIX}${detail}`); }
}
/** A scoped record could not be read; its bytes and ownership are unverified. */
class RawCheckpointRecordUnreadable extends Error {}

type ReviewCheckpointFailure = Extract<ReviewCheckpointResult<never>, { status: "failed" }>;

function fail(detail: string): ReviewCheckpointFailure { return { status: "failed", reason: "raw_checkpoint_failed", detail }; }
function errorOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/**
 * Map a thrown value to a read/capture operation's failed outcome.
 *
 * Only an abort-classified cause carried by this operation's own signal keeps
 * the honest `aborted` reason, so the owning review can treat a deliberate
 * cancellation as a lifecycle outcome. Every other failure — including a
 * cleanup, publication, or integrity failure that merely raced an abort —
 * stays a `raw_checkpoint_failed` the caller must report.
 */
function failureFromError(error: unknown, options: GitCheckpointOptions): ReviewCheckpointFailure {
  if (options.signal?.aborted && isAbortClassified(error)) {
    return { status: "failed", reason: "aborted", detail: errorOf(error) };
  }
  // A killed child whose close was never observed is leaked owned state.
  if (isCleanupUnconfirmed(error)) {
    return { status: "failed", reason: "cleanup_unconfirmed", detail: errorOf(error) };
  }
  return fail(errorOf(error));
}
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function safePath(path: string): boolean {
  return path.length > 0 && !path.includes("\0") && !path.includes("\uFFFD")
    && !path.split("/").some((part) => part === "" || part === "." || part === "..");
}
function selectedPath(path: string, selectors: ReadonlySet<string>): boolean {
  if (selectors.has(path)) return true;
  let slash = path.indexOf("/");
  while (slash >= 0) {
    if (selectors.has(path.slice(0, slash))) return true;
    slash = path.indexOf("/", slash + 1);
  }
  return false;
}
type EntryIdentity = Pick<ExactFileStat, "dev" | "ino" | "mode" | "size" | "mtimeMs" | "ctimeMs">;
function identity(a: EntryIdentity, b: EntryIdentity): boolean {
  return sameFileId(a.dev, b.dev) && sameFileId(a.ino, b.ino) && a.mode === b.mode && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function fileHandleIdentity(pathStat: EntryIdentity, handleStat: EntryIdentity): boolean {
  // NTFS path lstat can omit the volume ID while fstat reports it. Normalize
  // only that cross-API mismatch; path/path checks and every other field stay strict.
  return identity(pathStat, process.platform === "win32" && pathStat.dev === 0
    ? { ...handleStat, dev: 0 } : handleStat);
}
function sha(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
/** Abort-classified cancellation of a raw checkpoint operation, including a
 * capture deadline that passed during synchronous work. */
function checkAbort(options: Pick<GitCheckpointOptions, "signal">): void {
  try { throwIfAborted(options.signal); }
  catch { throw new GitCheckpointError("checkpoint aborted", "aborted"); }
}
/**
 * Await one owned child. An abort kills it, and every kill, including one for a
 * time or output limit, is reported only once the child stopped. If that is not
 * seen in time, this rejects with `cleanup_unconfirmed` instead.
 */
async function settleChild<T>(child: ChildProcess, closed: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  let aborted = false;
  let giveUp!: (error: Error) => void;
  const unconfirmed = new Promise<never>((_, reject) => { giveUp = reject; });
  const bound = boundKilledChild(child, giveUp);
  const onAbort = (): void => {
    aborted = true;
    child.kill("SIGKILL");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const value = await Promise.race([closed, unconfirmed]);
    if (aborted) checkAbort({ signal });
    return value;
  } catch (error) {
    // An error event from a started child (a failed kill) proves no exit.
    if (!isCleanupUnconfirmed(error) && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => { child.once("exit", () => resolveExit()); });
      if (!bound.started()) child.kill("SIGKILL");
      await Promise.race([exited, unconfirmed]);
    }
    if (!aborted || error instanceof RawCaptureCleanupFailure || error instanceof GitCheckpointError) throw error;
    checkAbort({ signal });
    throw error;
  } finally {
    bound.end();
    signal?.removeEventListener("abort", onAbort);
  }
}
async function command(cwd: string, args: string[], env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  checkAbort({ signal });
  try {
    const running = exec("git", args, { cwd, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    const out = await settleChild(running.child, running, signal);
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof e.code === "number") return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    throw error;
  }
}
async function ensureRoot(root: string): Promise<string> {
  const absolute = resolve(root);
  const s = await lstat(absolute);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("root must be a real directory");
  return realpath(absolute);
}

/** Windows reserved device names are invalid as path segments on every host. */
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
/** A live session id usable as one private directory name on every platform. */
export function isSafeCheckpointSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && isSafeWindowId(sessionId) && !WINDOWS_RESERVED_SEGMENT.test(sessionId);
}

/**
 * Resolve the trusted raw-checkpoint scope from a live Pi event context: the
 * session manager's live session id (available for persisted and in-memory
 * sessions; a missing session file is irrelevant) plus Pi's agent-data
 * directory resolved with Pi-native environment/platform semantics. Pi's
 * conversation session-directory override never selects this location.
 */
export function reviewCheckpointScopeFromContext(
  ctx: unknown, env: NodeJS.ProcessEnv = process.env, resolution?: Partial<ConfigPathResolution>,
): ReviewCheckpointScope | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const manager = (ctx as { sessionManager?: unknown }).sessionManager;
  if (!manager || typeof manager !== "object") return undefined;
  const getSessionId = (manager as { getSessionId?: unknown }).getSessionId;
  if (typeof getSessionId !== "function") return undefined;
  const sessionId: unknown = getSessionId.call(manager);
  if (typeof sessionId !== "string" || !sessionId) return undefined;
  return { agentDir: piAgentDir(env, resolution), sessionId };
}

/** Canonical session checkpoint namespace for display/tests: never created here. */
export function reviewCheckpointSessionDirectory(scope: ReviewCheckpointScope): string {
  return join(resolve(scope.agentDir), SESSIONS_DIRECTORY, SESSION_NAMESPACE, scope.sessionId, CHECKPOINTS_DIRECTORY);
}

/** Lexical record location for a raw descriptor under a trusted scope and
 * canonical root (diagnostics/tests). Loading never trusts this from storage:
 * the loader re-derives and verifies the same location from the live scope. */
export function rawReviewCheckpointRecordPath(scope: ReviewCheckpointScope, canonicalRoot: string, descriptor: { windowId: string; owner: string }): string {
  return join(reviewCheckpointSessionDirectory(scope), workspaceKey(canonicalRoot), `${descriptor.windowId}-${descriptor.owner}`, "record.json");
}

function workspaceKey(root: string): string {
  return createHash("sha256").update(`prg-raw-workspace\0${root}`).digest("hex").slice(0, 32);
}
function validateScope(scope: ReviewCheckpointScope | undefined): ReviewCheckpointScope {
  if (!scope) throw new Error("raw checkpoint requires the live Pi session scope; no session id is available");
  if (!isSafeCheckpointSessionId(scope.sessionId)) throw new Error("raw checkpoint session id is not a safe directory name");
  if (typeof scope.agentDir !== "string" || !scope.agentDir || scope.agentDir.includes("\0"))
    throw new Error("raw checkpoint agent directory is invalid");
  return scope;
}
function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
/** The capture root must never be (inside) the extension-owned store. The
 * store may lie inside the root (the agent-data directory or its parent
 * selected as the workspace): capture then skips only the owned raw records
 * themselves (see ownedRawRecordPaths). */
function assertRootOutsideStore(store: string, root: string): void {
  if (within(store, root)) {
    throw new Error(`capture workspace ${root} lies inside the raw checkpoint storage ${store}; refusing to capture extension-owned checkpoint storage`);
  }
}
const OWNER_GENERATION = /^(.+)-([0-9a-f]{32})$/;
/** Root-relative paths of extension-owned raw records stored inside the
 * capture root. Only the exact storage layout
 * `<sessions>/pi-review-gate/<session>/checkpoints/<workspace-key>/<window>-<owner>/record.json`
 * whose extension-owned directories are all real and private, and whose record
 * is a private regular file, qualifies;
 * neighboring and unknown files stay captured. Without this, every capture
 * would copy earlier records (and so itself) into its own record. */
async function ownedRawRecordPaths(base: string, root: string, files: readonly string[], options: GitCheckpointOptions): Promise<Set<string>> {
  const owned = new Set<string>();
  const ownedDirectories = new Map<string, boolean>();
  for (const path of files) {
    checkAbort(options);
    const parts = relative(base, join(root, path)).split(sep);
    if (parts.length !== 6 || parts[0] !== SESSION_NAMESPACE || !isSafeCheckpointSessionId(parts[1])
      || parts[2] !== CHECKPOINTS_DIRECTORY || !/^[0-9a-f]{32}$/.test(parts[3]!) || parts[5] !== "record.json") continue;
    const generation = OWNER_GENERATION.exec(parts[4]!);
    if (!generation || !isSafeWindowId(generation[1]!)) continue;
    // Every extension-owned directory, as sessionStore requires, and the
    // record itself must be real and private; otherwise it stays captured.
    let directory = base, ownedChain = true;
    for (const name of parts.slice(0, 5)) {
      directory = join(directory, name);
      let checked = ownedDirectories.get(directory);
      if (checked === undefined) {
        const s = await lstat(directory);
        checked = s.isDirectory() && !s.isSymbolicLink() && isPrivate(s);
        ownedDirectories.set(directory, checked);
      }
      if (!checked) { ownedChain = false; break; }
    }
    const file = ownedChain ? await lstat(join(root, path)) : undefined;
    if (file?.isFile() && isPrivate(file)) owned.add(path);
  }
  return owned;
}
/** Canonical form of a possibly not-yet-existing path: realpath of the deepest
 * existing ancestor plus the remaining lexical segments. */
async function canonicalProspective(path: string): Promise<string> {
  const rest: string[] = [];
  let current = path;
  while (true) {
    try { return join(await realpath(current), ...rest.reverse()); }
    catch (error) { if (!isMissing(error)) throw error; }
    const parent = dirname(current);
    if (parent === current) throw new Error("raw checkpoint storage has no existing ancestor");
    rest.push(basename(current));
    current = parent;
  }
}
/** Private-directory/file check for checkpoint-owned storage (POSIX only:
 * Windows modes are not ACLs and process.getuid is unavailable there). */
function isPrivate(s: Stats): boolean {
  if (process.platform === "win32") return true;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return (s.mode & 0o077) === 0 && (uid === undefined || s.uid === uid);
}
function assertPrivate(s: Stats, what: string): void {
  if (!isPrivate(s)) throw new Error(`${what} is not private to the current user`);
}

interface SessionStore {
  /** Canonical workspace store directory. */
  store: string;
  /** Canonical `<agentDir>/sessions` directory: the top of the owned chain. */
  base: string;
  /** Canonical Pi agent-data directory. */
  agentDir: string;
}
/**
 * Resolve (and on capture, create) the workspace store inside the live
 * session namespace. The agent directory and its `sessions` directory are
 * Pi-owned and may be symlinked; everything this extension owns below them
 * must be a real private directory. Nothing is created when the prospective
 * location overlaps the capture root. Creation is bounded: at most the agent
 * directory itself (when its parent exists) and `sessions` are created above
 * the extension namespace, so every directory entry this extension can ever
 * create is inside the chain that each publication re-flushes.
 */
async function sessionStore(scopeInput: ReviewCheckpointScope | undefined, root: string, create: boolean): Promise<SessionStore> {
  const scope = validateScope(scopeInput);
  const lexicalAgentDir = resolve(scope.agentDir);
  const owned = [SESSION_NAMESPACE, scope.sessionId, CHECKPOINTS_DIRECTORY, workspaceKey(root)];
  assertRootOutsideStore(join(await canonicalProspective(join(lexicalAgentDir, SESSIONS_DIRECTORY)), ...owned), root);
  const missing = (what: string): Error => create ? new Error(`raw checkpoint storage missing: ${what}`) : new RawCheckpointDamage(`missing ${what}`);
  const createDirectory = async (path: string): Promise<void> => {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  };
  if (create) {
    try { await lstat(lexicalAgentDir); }
    catch (error) {
      if (!isMissing(error)) throw error;
      try { await lstat(dirname(lexicalAgentDir)); }
      catch (parentError) {
        if (isMissing(parentError)) throw new Error("raw checkpoint storage missing: the Pi agent-data directory and its parent do not exist");
        throw parentError;
      }
      await createDirectory(lexicalAgentDir);
    }
  }
  let agentDir: string;
  try { agentDir = await realpath(lexicalAgentDir); }
  catch (error) { if (isMissing(error)) throw missing("agent-data directory"); throw error; }
  if (!(await lstat(agentDir)).isDirectory()) throw new Error("raw checkpoint agent-data directory is not a directory");
  const sessions = join(agentDir, SESSIONS_DIRECTORY);
  if (create) {
    try { await lstat(sessions); }
    catch (error) { if (!isMissing(error)) throw error; await createDirectory(sessions); }
  }
  let base: string;
  try { base = await realpath(sessions); }
  catch (error) { if (isMissing(error)) throw missing("session storage"); throw error; }
  const baseStat = await lstat(base);
  if (!baseStat.isDirectory()) throw new Error("raw checkpoint session storage is not a directory");
  let store = base;
  for (const name of owned) {
    store = join(store, name);
    let s: Stats;
    try { s = await lstat(store); }
    catch (error) {
      if (!isMissing(error)) throw error;
      if (!create) throw missing("checkpoint namespace");
      await createDirectory(store);
      s = await lstat(store);
    }
    if (!s.isDirectory() || s.isSymbolicLink()) throw new Error(`unsafe raw checkpoint directory ${store}`);
    assertPrivate(s, "raw checkpoint directory");
  }
  // The final location is canonical by construction (canonical base plus
  // verified non-symlink components); recheck it against the root.
  assertRootOutsideStore(store, root);
  return { store, base, agentDir };
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    try { await handle.sync(); }
    catch (error) {
      // Windows rejects directory fsync; only that observed unsupported flush
      // is best-effort. Opening directories and flushing files remain strict.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  } finally { await closeCaptureHandle(handle); }
}

/** Persist every directory entry the raw record depends on before any
 * descriptor is published, on EVERY publication regardless of which
 * invocation created the entry (a failed earlier attempt or a concurrent
 * first capture may have left it unflushed): each directory from the owned
 * generation's parent up to the canonical sessions directory, then the
 * directories holding the `sessions` entry and the agent-data directory
 * entry. These are the only entries this extension ever creates. */
async function syncChain(store: SessionStore, owned: string): Promise<void> {
  const seen = new Set<string>();
  const sync = async (dir: string): Promise<void> => {
    if (seen.has(dir)) return;
    seen.add(dir);
    await syncDirectory(dir);
  };
  for (let dir = dirname(owned); ; dir = dirname(dir)) {
    await sync(dir);
    if (dir === store.base) break;
    if (dirname(dir) === dir) throw new Error("checkpoint directory escaped its session storage");
  }
  await sync(dirname(store.base));
  await sync(store.agentDir);
  await sync(dirname(store.agentDir));
}

/** Durable atomic publication of one private record inside its owned directory. */
async function publishRecord(owned: string, payload: Buffer, beforeRename?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  const tmp = join(owned, "record.tmp");
  const handle = await open(tmp, "wx", 0o600);
  try { await handle.writeFile(payload, { signal }); await handle.sync(); }
  finally {
    try { await closeCaptureHandle(handle); }
    catch (error) { throw new RawRecordWriterUnsettled(errorOf(error)); }
  }
  if (beforeRename !== undefined) await beforeRename();
  checkAbort({ signal });
  await rename(tmp, join(owned, "record.json"));
  await syncDirectory(owned);
}

/** Ambient Git settings that can redirect repository discovery or object access
 * for a process. The checkpoint probes run under a sanitized Git environment, so
 * a proof made under them says nothing about what a caller that INHERITS these
 * settings — wave capture, for instance — will actually read. Anything that
 * certifies a workspace for later inherited-environment work must refuse it. */
export function hasAmbientGitCheckpointRedirect(): boolean {
  return [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_INDEX_FILE",
  ].some((key) => (process.env[key] ?? "") !== "");
}

type GitRoot =
  | { kind: "git"; root: string }
  | { kind: "raw" }
  | { kind: "broken"; localMetadataDamage?: boolean };
async function gitRoot(root: string, strict = false, signal?: AbortSignal): Promise<GitRoot> {
  const env = gitCheckpointDiscoveryEnv();
  if (strict) {
    // Strict observation must not have Git metadata hidden from it: the caller's
    // ceiling can sit above a repository — including a BARE one, whose metadata
    // lives directly in the ancestor and so has no `.git` entry to find — and a
    // repository may live across a filesystem boundary.
    delete env.GIT_CEILING_DIRECTORIES;
    env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
  }
  const out = await command(root, ["rev-parse", "--show-toplevel"], env, signal);
  if (out.code === 0) {
    const top = out.stdout.endsWith("\r\n") ? out.stdout.slice(0, -2)
      : out.stdout.endsWith("\n") ? out.stdout.slice(0, -1)
        : out.stdout;
    if (!top) return { kind: "broken" };
    const canonicalTop = await realpath(resolve(top));
    const withinRepository = relative(canonicalTop, root);
    // A misleading discovery result must never redirect a parent checkpoint
    // to a different checkout and silently report local edits as unchanged.
    if (withinRepository === ".." || withinRepository.startsWith(`..${sep}`) || isAbsolute(withinRepository))
      return { kind: "broken" };
    return { kind: "git", root: canonicalTop };
  }
  if (process.env.GIT_DIR) return { kind: "broken" };
  // Strict observation accepts ONLY Git's own no-repository report as evidence
  // of absence; any other numeric failure (or an unexpected status/diagnostic)
  // is an unrelated failure and stays indeterminate.
  if (strict && (out.code !== 128 || out.stdout !== "" || !isGitNoRepositoryDiagnostic(out.stderr))) return { kind: "broken" };
  // A failed rev-parse is not evidence of a non-Git root: broken or
  // unreadable metadata may be in an ancestor, not only at this root.
  // Respect Git's explicit discovery ceilings (also used by isolated tests).
  const ceilings = new Set(strict ? [] : (process.env.GIT_CEILING_DIRECTORIES ?? "").split(":").map((part) => resolve(part)));
  let dir = root;
  while (true) {
    try {
      await lstat(join(dir, ".git"));
      const diagnostic = out.stderr.replace(/\r?\n$/u, "");
      const malformedLocalConfig = isMalformedRootGitConfigDiagnostic(dir, diagnostic);
      // Git can name the gitfile itself for a missing or empty destination.
      const invalidGitfile = /^fatal: (?:gitfile does not point to a valid repository|no path in gitfile): ([^\r\n]+)$/u.exec(diagnostic);
      const invalidLocalGitfile = invalidGitfile !== null && resolve(dir, invalidGitfile[1]!) === join(dir, ".git");
      // A present local entry and Git's own refusal establish damaged
      // metadata, not an absent repo or permission to change capture roots.
      const localMetadataDamage = dir === root && out.code === 128 && out.stdout === ""
        && (isGitNoRepositoryDiagnostic(diagnostic)
          || /^fatal: (?:invalid gitfile format: |not a git repository: )[^\r\n]+$/u.test(diagnostic)
          || malformedLocalConfig || invalidLocalGitfile);
      return { kind: "broken", localMetadataDamage };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(dir);
    if (parent === dir || ceilings.has(parent)) break;
    dir = parent;
  }
  return { kind: "raw" };
}
async function gitCheckpointRoot(root: string): Promise<string> {
  const dir = await ensureRoot(root);
  const repository = await gitRoot(dir);
  return repository.kind === "git" ? repository.root : dir;
}

const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
async function gitMetadataPath(dir: string, name: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const out = await command(dir, ["rev-parse", "--git-path", name], env, signal);
  const path = out.stdout.replace(/\r?\n$/, "");
  if (out.code !== 0 || out.stderr.trim() !== "" || !path)
    throw new Error(`cannot locate Git metadata for ${name}`);
  return resolve(dir, path);
}

async function isDefinitelyMissingRef(dir: string, ref: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<boolean> {
  const exists = await command(dir, ["show-ref", "--exists", ref], env, signal);
  if (exists.code !== 129) {
    const detail = exists.stderr.trim();
    return exists.code === 2 && exists.stdout === ""
      && (detail === "" || detail === "error: reference does not exist");
  }
  // Older Git lacks --exists. A loose file or symlink is not absence, even
  // when the legacy ref reader cannot resolve it. A directory can hold child refs.
  const path = await gitMetadataPath(dir, ref, env, signal);
  try { if (!(await lstat(path)).isDirectory()) return false; }
  catch (error) { if (!isMissing(error)) throw error; }
  const packed = await command(dir, ["show-ref", "--verify", "--quiet", ref], env, signal);
  return packed.code === 1 && packed.stderr.trim() === "" && packed.stdout === "";
}

/** Read-only integrity proof for Git metadata at the exact raw-after root.
 * Discovery alone is insufficient: a detached HEAD may name a missing commit,
 * and a present but malformed index is still an unusable repository state. */
/** The effective HEAD of a same-root repository, as #870's Git integrity proof
 * reads it: a resolved commit object id, or a symbolic HEAD whose direct target
 * is verified absent (unborn). */
export type SameRootGitHead =
  | { readonly kind: "commit"; readonly commit: string }
  | { readonly kind: "unborn"; readonly ref: string };
const sameSameRootGitHead = (a: SameRootGitHead, b: SameRootGitHead): boolean =>
  a.kind === b.kind
  && (a.kind === "commit" ? b.kind === "commit" && a.commit === b.commit : b.kind === "unborn" && a.ref === b.ref);

/** The verified-unborn form of HEAD: a valid symbolic ref whose direct target is
 * absent, or `undefined` when HEAD is not that. */
async function verifiedUnbornHeadRef(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | undefined> {
  const symbolic = await command(dir, ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"], env, signal);
  const text = symbolic.stdout;
  const headRef = text.endsWith("\n") ? text.slice(0, -1) : text;
  const wellFormed = symbolic.code === 0 && symbolic.stderr.trim() === ""
    && headRef.startsWith("refs/") && !headRef.includes("\n") && text === `${headRef}\n`;
  if (!wellFormed) return undefined;
  const refFormat = await command(dir, ["check-ref-format", headRef], env, signal);
  if (refFormat.code !== 0 || refFormat.stderr.trim() !== "") return undefined;
  return await isDefinitelyMissingRef(dir, headRef, env, signal) ? headRef : undefined;
}

/** Resolve the effective HEAD the way the integrity proof does, WITHOUT its tree
 * and index probes: this is how the proof re-observes HEAD afterwards. A branch
 * target can move while the file itself, the index, and every directory identity
 * stay untouched, so the stamps alone cannot notice. */
async function resolveSameRootGitHead(dir: string, env: NodeJS.ProcessEnv): Promise<SameRootGitHead | undefined> {
  const head = await command(dir, ["rev-parse", "--verify", "HEAD^{commit}"], env);
  if (head.code === 0) {
    const commit = head.stdout.trim();
    if (head.stderr.trim() !== "" || !GIT_OBJECT_ID.test(commit)) return undefined;
    return { kind: "commit", commit };
  }
  const ref = await verifiedUnbornHeadRef(dir, env);
  return ref === undefined ? undefined : { kind: "unborn", ref };
}

/** Whether fresh admission can certify the object view wave capture will see.
 * Capture computes source overlays against the live workspace's effective HEAD,
 * but seeds its private index from a bare clone, which does not carry
 * `refs/replace/*`. A replacement ref therefore changes the paths and contents
 * the source considers part of HEAD — while `HEAD^{commit}` keeps printing the
 * original object ID — in a way the private base cannot reproduce, so a readable
 * replacement tree is not enough: this path refuses the view entirely. The ref
 * store is asked through Git itself, which covers loose AND packed refs, and the
 * integrity probe never enables object replacement to do it. */
async function hasVerifiableWaveObjectView(dir: string): Promise<boolean> {
  if (process.env.GIT_NO_REPLACE_OBJECTS === "1") return true;
  if (process.env.GIT_REPLACE_REF_BASE !== undefined) return false;
  const refs = await command(dir, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace"],
    { ...gitCheckpointDiscoveryEnv(), GIT_ALLOW_PROTOCOL: "" }).catch(unlessUnconfirmed(undefined));
  return refs?.code === 0 && refs.stdout === "" && refs.stderr === "";
}

async function assertSameRootGitEligibility(dir: string, options: ReviewCheckpointOptions): Promise<SameRootGitHead> {
  checkAbort(options);
  const env = { ...gitCheckpointDiscoveryEnv(), GIT_ALLOW_PROTOCOL: "" };
  let head: SameRootGitHead;
  const resolved = await command(dir, ["rev-parse", "--verify", "HEAD^{commit}"], env, options.signal);
  if (resolved.code === 0) {
    const commit = resolved.stdout.trim();
    if (resolved.stderr.trim() !== "" || !GIT_OBJECT_ID.test(commit))
      throw new RawEvidenceUnavailable("Git HEAD does not name a valid commit; refusing incompatible after-capture", "capture_integrity");
    await assertGitProbe(dir, ["ls-tree", "-r", "-z", `${commit}^{tree}`], env,
      "Git HEAD tree is missing or unreadable; refusing incompatible after-capture", options.signal);
    head = { kind: "commit", commit };
  } else {
    // Only a valid symbolic HEAD whose direct target is absent is unborn.
    const headRef = await verifiedUnbornHeadRef(dir, env, options.signal);
    if (headRef === undefined)
      throw new RawEvidenceUnavailable("Git HEAD is neither a valid commit nor a verified unborn symbolic ref; refusing incompatible after-capture", "capture_integrity");
    head = { kind: "unborn", ref: headRef };
  }
  await assertRawAfterIndex(dir, env, options);
  checkAbort(options);
  return head;
}

async function assertRawAfterIndex(dir: string, env: NodeJS.ProcessEnv, options: ReviewCheckpointOptions): Promise<void> {
  const indexPath = await gitMetadataPath(dir, "index", env, options.signal);
  try {
    if (!(await lstat(indexPath)).isFile())
      throw new RawEvidenceUnavailable("Git index is unreadable or malformed; refusing incompatible after-capture", "capture_integrity");
  } catch (error) { if (isMissing(error)) return; throw error; }

  const objectFormat = await command(dir, ["rev-parse", "--show-object-format"], env, options.signal);
  const format = objectFormat.stdout.trim();
  if (objectFormat.code !== 0 || objectFormat.stderr.trim() !== "" || (format !== "sha1" && format !== "sha256"))
    throw new Error("cannot determine Git index object format");
  const objects = await gitMetadataPath(dir, "objects", env, options.signal);
  const scratch = await mkdtemp(join(tmpdir(), "pi-review-gate-index-"));
  let keepScratch = false;
  try {
    const init = await command(scratch, ["init", "--bare", "-q", "--template=", `--object-format=${format}`], env, options.signal);
    if (init.code !== 0 || init.stderr.trim() !== "") throw new Error("cannot initialize Git index probe");
    const copyProbeIndex = async (source: string, destination: string): Promise<void> => {
      try { await copyFile(source, destination); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EACCES" && code !== "EPERM") throw error;
        throw new RawEvidenceUnavailable("Git index could not be copied for verification; refusing incompatible after-capture", "capture_integrity");
      }
    };
    await copyProbeIndex(indexPath, join(scratch, "index"));
    const indexEntries = await readdir(dirname(indexPath), { withFileTypes: true }).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      throw new RawEvidenceUnavailable("Git index directory could not be listed for verification; refusing incompatible after-capture", "capture_integrity");
    });
    for (const entry of indexEntries) {
      checkAbort(options);
      if (entry.isFile() && /^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.name)) {
        await copyProbeIndex(join(dirname(indexPath), entry.name), join(scratch, entry.name));
      }
    }
    checkAbort(options);
    await assertGitProbe(scratch, ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "submodule.recurse=false", "ls-files", "--stage", "-z"],
      { ...env, GIT_DIR: scratch, GIT_OBJECT_DIRECTORY: objects },
      "Git index is unreadable or malformed; refusing incompatible after-capture", options.signal);
  } catch (error) {
    if (!isCleanupUnconfirmed(error)) throw error;
    keepScratch = true;
    throw withKeptFolder(error, scratch);
  } finally { if (!keepScratch) await rm(scratch, { recursive: true, force: true }); }
}

/** Check a Git metadata listing without retaining its potentially large stdout. */
async function assertGitProbe(dir: string, args: string[], env: NodeJS.ProcessEnv, failure: string, signal?: AbortSignal): Promise<void> {
  checkAbort({ signal });
  const child = spawn("git", args, {
    cwd: dir, env, stdio: ["ignore", "ignore", "pipe"],
  });
  const probe = await settleChild(child, new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolveProbe, rejectProbe) => {
    let stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 60_000);
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(0, 2048); });
    child.on("error", (error) => { clearTimeout(timer); rejectProbe(error); });
    child.on("close", (code) => { clearTimeout(timer); resolveProbe({ code, stderr, timedOut }); });
  }), signal);
  // A refusal after close means the read-only probe settled. A rejected spawn
  // never reaches this branch, and index scratch cleanup can still override it.
  if (probe.timedOut || probe.code !== 0 || probe.stderr.trim() !== "") {
    throw new RawEvidenceUnavailable(failure, "capture_integrity");
  }
}

/** Recheck the raw-after Git transition immediately before publication. Initial
 * capture keeps its existing single check; only the after-capture path asks for
 * this proof twice so a repository that appears during enumeration cannot be
 * published as an ordinary raw record. */
async function assertRawAfterGitEligibility(dir: string, options: ReviewCheckpointOptions): Promise<void> {
  checkAbort(options);
  const strategy = await gitRoot(dir, false, options.signal);
  if (strategy.kind === "broken") {
    const detail = "broken Git metadata; refusing raw fallback";
    if (strategy.localMetadataDamage) throw new RawEvidenceUnavailable(detail, "capture_integrity");
    throw new Error(detail);
  }
  if (strategy.kind === "git") {
    if (strategy.root !== dir)
      throw new Error("raw checkpoint root was enclosed by a different Git repository; refusing incompatible after-capture");
    await assertSameRootGitEligibility(dir, options);
    // The metadata probes rediscover the repository independently, so a root
    // that moved during them must be refused before this record can publish.
    const verified = await gitRoot(dir, false, options.signal);
    if (verified.kind !== "git" || verified.root !== dir)
      throw new Error("Git repository changed during raw-after eligibility verification");
  }
  checkAbort(options);
}

/**
 * #758: arm-time identity of a Git checkpoint armed in THIS process whose
 * metadata was the workspace's own direct `.git`. Runtime-only and bounded: the
 * WeakMap is keyed by the exact compact descriptor object the arm returned and
 * holds the canonical workspace root plus its device and inode. Fresh dispatch
 * also binds the arm-time descriptor fields in memory. Nothing is written.
 *
 * A descriptor reloaded from storage after a restart is a different object, so
 * it has no entry: the loss classifier then reports "unknown" and the caller
 * keeps its existing snapshot-failure fallback instead of guessing.
 */
export interface LocallyArmedGitWorkspace {
  /** Canonical workspace root the arm used. */
  readonly root: string;
  readonly dev: bigint;
  readonly ino: bigint;
}
/** The arm-time record: the workspace identity plus the descriptor's own field
 * values as they were when this process armed them. #875: a caller that has to
 * accept a loss it cannot reverify (the durable record lived inside the vanished
 * `.git`) can at least require that this exact object still carries the field
 * values it was armed with. */
interface GitArmProvenance {
  readonly workspace: LocallyArmedGitWorkspace;
  readonly fields: GitCheckpointDescriptor;
}
const locallyArmedGitCheckpoints = new WeakMap<GitCheckpointDescriptor, GitArmProvenance>();
// A composed owner may inherit identity for fresh dispatch, not for Primary's
// live-arm-only lost-window settlement.
const advancedGitDispatchCheckpoints = new WeakMap<GitCheckpointDescriptor, GitArmProvenance>();

function gitDispatchProvenance(descriptor: GitCheckpointDescriptor): GitArmProvenance | undefined {
  return locallyArmedGitCheckpoints.get(descriptor) ?? advancedGitDispatchCheckpoints.get(descriptor);
}

export function freshGitCheckpointWorkspace(descriptor: GitCheckpointDescriptor): LocallyArmedGitWorkspace | undefined {
  return gitDispatchProvenance(descriptor)?.workspace;
}

/** The workspace this exact descriptor object was armed in, or `undefined` when
 * it was not armed here with a root-local `.git`. */
export function locallyArmedGitWorkspace(descriptor: GitCheckpointDescriptor): LocallyArmedGitWorkspace | undefined {
  return locallyArmedGitCheckpoints.get(descriptor)?.workspace;
}

/** #875: the descriptor field values recorded for this exact live arm or
 * verified dispatch successor, or `undefined` when this process has no provenance for
 * it. This is a comparison of in-memory values only: it says nothing about the
 * bytes of a checkpoint whose durable record is gone, and it never revalidates
 * a pin, a patch, or a digest against a repository that no longer exists. */
export function armedGitCheckpointFields(descriptor: GitCheckpointDescriptor): GitCheckpointDescriptor | undefined {
  return gitDispatchProvenance(descriptor)?.fields;
}

/**
 * Whether a workspace path is still the SAME directory this exact descriptor
 * was armed in: canonical path plus the arm-time device and inode, observed
 * without following links. A descriptor's recorded root is only a pathname, so
 * a path that now leads to a different directory — a recreated workspace —
 * never inherits that arm's identity.
 */
export function matchesLocallyArmedGitWorkspace(root: string, descriptor: GitCheckpointDescriptor): boolean {
  const armed = locallyArmedGitWorkspace(descriptor);
  if (!armed) return false;
  try {
    if (!lstatSync(resolve(root)).isDirectory() || realpathSync(resolve(root)) !== armed.root) return false;
    const stat = lstatSync(armed.root, { bigint: true });
    return stat.isDirectory() && stat.dev === armed.dev && stat.ino === armed.ino;
  } catch {
    return false;
  }
}

/** No-follow identity of a workspace and its direct `.git` entry, or `undefined`
 * when either cannot be observed. Used only to bracket the arm: the two
 * observations must agree before any descriptor is recorded. */
interface WorkspaceIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly gitDirDev: bigint;
  readonly gitDirIno: bigint;
}
async function observeWorkspaceIdentity(root: string): Promise<WorkspaceIdentity | undefined> {
  try {
    const dir = await lstat(root, { bigint: true });
    if (!dir.isDirectory() || dir.ino === 0n) return undefined;
    const gitDir = await lstat(join(root, ".git"), { bigint: true });
    if (gitDir.ino === 0n) return undefined;
    return { dev: dir.dev, ino: dir.ino, gitDirDev: gitDir.dev, gitDirIno: gitDir.ino };
  } catch {
    return undefined;
  }
}

/** Advance normally. Only a successful, verified successor can inherit the
 * original local workspace identity, bracketed across the entire advance. */
export async function advanceParentGitReviewCheckpoint(
  root: string, descriptor: GitCheckpointDescriptor, paths: readonly string[], checkpointId: string,
  options: ReviewCheckpointOptions = {},
): ReturnType<typeof advanceGitCheckpoint> {
  const armed = gitDispatchProvenance(descriptor)?.workspace;
  const before = armed?.root === root ? await observeWorkspaceIdentity(root) : undefined;
  const result = await advanceGitCheckpoint(root, descriptor, paths, checkpointId, gitOptions(options));
  if (result.status === "ok" && armed && before && before.dev === armed.dev && before.ino === armed.ino
    && result.value.descriptor.gitDir === join(root, ".git")) {
    const after = await observeWorkspaceIdentity(root);
    if (after && after.dev === before.dev && after.ino === before.ino
      && after.gitDirDev === before.gitDirDev && after.gitDirIno === before.gitDirIno) {
      const successor = result.value.descriptor;
      advancedGitDispatchCheckpoints.set(successor, { workspace: armed, fields: { ...successor } });
    }
  }
  return result;
}

/**
 * #758 strict observation: POSITIVE proof that no Git repository is
 * discoverable at or above one canonical directory. Ordinary capture keeps the
 * lenient discovery above; this stricter mode exists only for the read-only loss
 * classifier, because the lenient path maps any numeric Git failure to `raw`
 * when its walk finds nothing, and `resolveRepo` maps it to
 * `not_a_git_repository` — an unrelated Git failure is not evidence of absence.
 *
 * `absent` therefore requires all of: the discovery subprocess exited with Git's
 * no-repository status (128) and empty stdout carrying ONLY Git's C-locale
 * no-repository diagnostic; and no `.git` entry — usable or damaged — at the
 * root or in ANY ancestor up to the filesystem root. Both the subprocess and the
 * walk ignore `GIT_CEILING_DIRECTORIES` (and cross filesystem boundaries), so a
 * repository, a bare repository, or a damaged entry sitting above a configured
 * ceiling cannot read as absence. Anything else — a discoverable repository, a
 * present entry, an unreadable ancestor, a spawn failure, a timeout or signal, a
 * different status, or any other diagnostic — is `present` or `indeterminate`.
 */
export type ReviewCheckpointGitAbsence = { readonly kind: "absent" | "present" | "indeterminate"; readonly root: string };

/** Git's C-locale "no repository here or above" diagnostics, whole stderr. */
const NO_REPOSITORY_DIAGNOSTICS = [
  "fatal: not a git repository (or any of the parent directories): .git",
  "fatal: not a git repository (or any of the parent directories or submodules): .git",
];

/** Whether one Git diagnostic (a subprocess stderr or a loader `detail`) is
 * exactly Git's own report that no repository exists here or above. */
export function isGitNoRepositoryDiagnostic(detail: string | undefined): boolean {
  return detail !== undefined && NO_REPOSITORY_DIAGNOSTICS.includes(detail.replace(/\r?\n$/u, ""));
}

export async function reviewCheckpointGitAbsence(root: string, signal?: AbortSignal): Promise<ReviewCheckpointGitAbsence> {
  const dir = await ensureRoot(root);
  try {
    const { kind } = await gitRoot(dir, true, signal);
    return { root: dir, kind: kind === "raw" ? "absent" : kind === "git" ? "present" : "indeterminate" };
  } catch (error) {
    // Stopping the caller's own probe is not an observation about the root.
    if (error instanceof GitCheckpointError) throw error;
    return { root: dir, kind: "indeterminate" };
  }
}

/** Long enough for a slow filesystem, short enough that a stalled subprocess can
 * never hold a settlement's commit boundary open. */
const GIT_ABSENCE_PROBE_TIMEOUT_MS = 10_000;

/**
 * #758: the SYNCHRONOUS form of {@linkcode reviewCheckpointGitAbsence}, for the
 * one place a settlement must re-prove Git absence with no await between the
 * check and its commitment. The rules are identical: `GIT_CEILING_DIRECTORIES`
 * is cleared and discovery crosses filesystem boundaries, so neither a ceiling
 * nor a mount can hide a repository — including a BARE one, whose metadata lives
 * directly in an ancestor and so has no `.git` entry to find — and Git's exact
 * C-locale no-repository report (status 128, empty stdout, that diagnostic and
 * nothing else) is the ONLY proof of absence. A discovered repository, a `.git`
 * entry at the root or in any ancestor, a spawn failure, a timeout or signal, an
 * unexpected status, empty stdout, or an unreadable ancestor is `present` or
 * `indeterminate`: never absence.
 *
 * #1363: this call stays synchronous, so nothing can limit its wait for a child
 * that survives `SIGKILL`; it would block the whole process. An async probe would
 * let other work run between this check and the commitment it protects. The child
 * only reads, is killed at the deadline, and runs only when a `HEAD` entry sits at
 * or above a workspace whose Git metadata was lost.
 */
export function reviewCheckpointGitAbsenceSync(root: string): ReviewCheckpointGitAbsence {
  let dir: string;
  try {
    const absolute = resolve(root);
    const stats = lstatSync(absolute);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return { root: absolute, kind: "indeterminate" };
    dir = realpathSync(absolute);
  } catch {
    return { root: resolve(root), kind: "indeterminate" };
  }
  const indeterminate = (): ReviewCheckpointGitAbsence => ({ root: dir, kind: "indeterminate" });
  const env = { ...gitCheckpointDiscoveryEnv() };
  delete env.GIT_CEILING_DIRECTORIES;
  env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
  let out: { readonly error?: Error; readonly status: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string };
  try {
    out = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir, env, encoding: "utf8", timeout: GIT_ABSENCE_PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
      // This runs synchronously on the settlement's commit path, so the deadline
      // has to be a deadline: `spawnSync` waits for the child to EXIT after the
      // timeout, and a Git executable or wrapper that ignores SIGTERM would block
      // the settlement and the Node event loop indefinitely. A read-only discovery
      // probe has nothing to shut down gracefully, so the kill is immediate.
      killSignal: "SIGKILL",
    });
  } catch {
    return indeterminate();
  }
  // A spawn failure, a timeout, or a signal death is never proof of absence.
  if (out.error !== undefined || out.signal !== null || typeof out.status !== "number") return indeterminate();
  if (out.status === 0) {
    const top = out.stdout.endsWith("\r\n") ? out.stdout.slice(0, -2)
      : out.stdout.endsWith("\n") ? out.stdout.slice(0, -1)
        : out.stdout;
    if (!top) return indeterminate();
    let canonicalTop: string;
    try { canonicalTop = realpathSync(resolve(top)); } catch { return indeterminate(); }
    const within = relative(canonicalTop, dir);
    if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) return indeterminate();
    return { root: dir, kind: "present" };
  }
  if (process.env.GIT_DIR) return indeterminate();
  if (out.status !== 128 || out.stdout !== "" || !isGitNoRepositoryDiagnostic(out.stderr)) return indeterminate();
  let walk = dir;
  for (;;) {
    try {
      lstatSync(join(walk, ".git"));
      return { root: dir, kind: "present" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return indeterminate();
    }
    const parent = dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  return { root: dir, kind: "absent" };
}

/** Resolve the review-tree root without changing the selected Pi/session cwd. */
export async function reviewCheckpointWorkspaceRoot(root: string, descriptor: ReviewCheckpointDescriptor): Promise<string> {
  return descriptor.kind === "git" ? gitCheckpointRoot(root) : ensureRoot(root);
}

class RawReviewAcquisitionError extends Error {}
/** The workspace changed while this capture was reading it. */
class RawCaptureRace extends Error {}

/** A read of an already-observed workspace entry can race with deletion or replacement.
 * Keep root and checkpoint-storage operations outside this boundary. */
async function readObservedRawEntry<T>(path: string, read: () => Promise<T>, typeChangeCodes: readonly string[] = []): Promise<T> {
  try { return await acquireRawEvidence(read); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || (code !== undefined && typeChangeCodes.includes(code)))
      throw new RawCaptureRace(`entry disappeared or changed type during capture: ${path}`);
    throw error;
  }
}

/** The captured value cannot be represented in the checkpoint format. */
class RawCaptureUnrepresentable extends Error {}
/** Capture cleanup or settlement that could not be confirmed: a file or
 * directory handle that failed to close, the ignore matcher's private scratch
 * that could not be removed, or a matcher child whose close was not observed.
 * Never an evidence-unavailability stage. */
class RawCaptureCleanupFailure extends Error {}
/** The unpublished record writer's close was not confirmed: its owned
 * generation (with `record.tmp`) is retained, never cleaned or published. */
class RawRecordWriterUnsettled extends RawCaptureCleanupFailure {}
async function closeCaptureHandle(handle: { close(): Promise<void> }): Promise<void> {
  try { await handle.close(); }
  catch (error) { throw new RawCaptureCleanupFailure(`capture handle close failed: ${errorOf(error)}`); }
}
/** Settlement-only #803 provenance (see {@linkcode ReviewEvidenceUnavailableStage}). */
class RawEvidenceUnavailable extends Error {
  constructor(message: string, readonly stage: ReviewEvidenceUnavailableStage) { super(message); }
}
async function acquireRawEvidence<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (["EACCES", "EPERM", "EIO", "EMFILE", "ENFILE", "EFBIG"].includes(code ?? "")) {
      throw new RawReviewAcquisitionError("raw review-evidence acquisition unavailable");
    }
    throw error;
  }
}

async function walk(root: string, path: string, files: string[], ignores: string[], options: GitCheckpointOptions): Promise<void> {
  checkAbort(options);
  const dir = join(root, path);
  const readDirectory = <T>(read: () => Promise<T>): Promise<T> =>
    path ? readObservedRawEntry(path, read) : read();
  const before = await readDirectory(() => lstatExact(dir));
  if (!before.isDirectory() || before.isSymbolicLink()) throw new RawCaptureRace(`directory changed: ${path}`);
  const names = path ? await readObservedRawEntry(path, () => readdir(dir)) : await acquireRawEvidence(() => readdir(dir));
  checkAbort(options);
  for (const name of names.sort()) {
    checkAbort(options);
    // Ordinary project content named .pi-review-gate stays eligible: owned
    // raw records are recognized only by their exact storage layout (#301).
    if (path === "" && name === ".git") continue;
    const rel = path ? `${path}/${name}` : name;
    if (!safePath(rel.replaceAll("\uFFFD", "_"))) throw new Error("unrepresentable path");
    if (rel.includes("\uFFFD") || Buffer.from(rel).toString("utf8") !== rel)
      throw new RawCaptureUnrepresentable("unrepresentable path");
    const s = await readObservedRawEntry(rel, () => lstat(join(root, rel)));
    if (s.isDirectory()) await walk(root, rel, files, ignores, options);
    else if (s.isFile() || s.isSymbolicLink()) {
      files.push(rel);
      if (name === ".gitignore" && s.isFile()) ignores.push(rel);
    } else throw new RawCaptureUnrepresentable(`unsupported filesystem entry: ${rel}`);
  }
  if (!identity(before, await readDirectory(() => lstatExact(dir)))) throw new RawCaptureRace(`directory changed during enumeration: ${path}`);
}
async function ignoredPaths(root: string, candidates: string[], hasIgnore: boolean, isolateRepository = false, signal?: AbortSignal): Promise<Set<string>> {
  if (!hasIgnore) return new Set();
  // Git's own wildmatch and hierarchy semantics, using an isolated metadata
  // directory, not a .git in the target. The global excludes are enabled only
  // when at least one project .gitignore exists anywhere in the root. The
  // matcher scratch is a private OS temporary directory, never inside the
  // workspace or the checkpoint store, so concurrent captures cannot see it.
  const scratch = await mkdtemp(join(tmpdir(), "pi-review-gate-ignore-"));
  // Set when a started child may still use this scratch: it is retained, and the
  // capture keeps a cleanup diagnostic.
  let keepScratch = false;
  try {
    const repo = join(scratch, "repo.git");
    // Ambient templates can install info/exclude, which is not part of the
    // non-Git root's eligible project/global ignore policy.
    const template = join(scratch, "empty-template");
    await mkdir(template);
    checkAbort({ signal });
    const child = spawn("git", ["init", "--bare", "-q", `--template=${template}`, repo],
      { cwd: root, env: isolateRepository ? gitCheckpointDiscoveryEnv() : process.env, stdio: "ignore" });
    const initCode = await settleChild(child, new Promise<number | null>((done, reject) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      // A failed spawn has no child; an error from a started child (for
      // example a failed kill) does not prove it closed.
      child.on("error", (error) => {
        clearTimeout(timer);
        if (child.pid === undefined) { reject(error); return; }
        keepScratch = true;
        reject(new RawCaptureCleanupFailure(`ignore matcher initialization failed before settlement; scratch retained at ${scratch}: ${errorOf(error)}`));
      });
      child.on("close", (code) => { clearTimeout(timer); done(code); });
    }), signal);
    if (initCode !== 0) throw new Error("cannot initialize ignore matcher");
    const matchEnv = { ...process.env };
    if (isolateRepository) {
      const redirects = new Set(["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
        "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_QUARANTINE_PATH"]);
      for (const key of Object.keys(matchEnv)) {
        const name = process.platform === "win32" ? key.toUpperCase() : key;
        if (redirects.has(name) || name.startsWith("GIT_TRACE")) delete matchEnv[key];
      }
      Object.assign(matchEnv, { GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" });
    }
    const ignored = new Set<string>();
    // Batch bounded NUL-delimited requests. One process per path scales
    // quadratically on large roots and makes capture needlessly slow.
    let batch: string[] = [], length = 0;
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      checkAbort({ signal });
      const child = spawn("git", [`--git-dir=${repo}`, `--work-tree=${root}`, "check-ignore", "--no-index", "-z", "--stdin"],
        { cwd: root, env: matchEnv, stdio: ["pipe", "pipe", "pipe"] });
      const output = await settleChild(child, new Promise<Buffer>((done, reject) => {
        const parts: Buffer[] = [];
        let size = 0, stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) child.kill("SIGKILL");
          else parts.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(0, 2048); });
        // A failed spawn has no child; an error from a started child (for
        // example a failed kill) does not prove it closed.
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(child.pid === undefined ? error
            : new RawCaptureCleanupFailure(`ignore matcher failed before settlement: ${errorOf(error)}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (size > 4 * 1024 * 1024 || (code !== 0 && code !== 1)) reject(new Error(`ignore matching failed: ${stderr || code}`));
          else done(Buffer.concat(parts));
        });
        // A cleanup diagnostic, never an ignore-policy outcome. `settleChild`
        // reports it only once the killed child stopped.
        child.stdin.on("error", (error) => {
          // The abort already killed this child; only its close settles it.
          if (signal?.aborted) return;
          child.kill("SIGKILL");
          reject(new RawCaptureCleanupFailure(`ignore matcher input failed before settlement: ${errorOf(error)}`));
        });
        child.stdin.end(Buffer.from(batch.join("\0") + "\0"));
      }), signal);
      for (const entry of output.toString("utf8").split("\0")) if (entry) {
        checkAbort({ signal });
        if (!batch.includes(entry)) throw new Error("ignore matcher returned unknown path");
        ignored.add(entry);
      }
      batch = []; length = 0;
    };
    for (const path of candidates) {
      checkAbort({ signal });
      if (Buffer.byteLength(path) > 1024 * 1024) throw new Error("path exceeds ignore matcher cap");
      if (length + Buffer.byteLength(path) > 1024 * 1024) await flush();
      batch.push(path); length += Buffer.byteLength(path) + 1;
    }
    await flush();
    return ignored;
  } catch (error) {
    if (!isCleanupUnconfirmed(error)) throw error;
    keepScratch = true;
    throw withKeptFolder(error, scratch);
  } finally {
    // A failed removal is a cleanup failure of this private scratch, never an
    // ignore-policy outcome: it keeps its own diagnostic.
    if (!keepScratch) {
      try { await rm(scratch, { recursive: true, force: true }); }
      catch (error) { throw new RawCaptureCleanupFailure(`ignore matcher scratch cleanup failed: ${errorOf(error)}`); }
    }
  }
}
async function rawEntry(root: string, path: string, options: GitCheckpointOptions): Promise<GitCheckpointUntrackedEntry> {
  checkAbort(options);
  let parent = root;
  const parents: ExactFileStat[] = [];
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const s = await readObservedRawEntry(path, () => lstatExact(parent));
    if (!s.isDirectory() || s.isSymbolicLink()) throw new RawCaptureRace(`parent raced: ${path}`);
    parents.push(s);
  }
  const absolute = join(root, path);
  const pre = await readObservedRawEntry(path, () => lstatExact(absolute));
  if (!pre.isFile() && !pre.isSymbolicLink()) throw new RawCaptureUnrepresentable(`unsupported entry ${path}`);
  if (pre.size > MAX_BYTES) throw new RawReviewAcquisitionError("raw review-evidence entry exceeds capture cap");
  let contentB64: string | undefined;
  let target: string | undefined;
  if (pre.isFile()) {
    // A substituted FIFO must not block the open before the identity check.
    const handle = await readObservedRawEntry(path, () =>
      open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)), ["ELOOP", "ENXIO"]);
    try {
      if (!fileHandleIdentity(pre, await acquireRawEvidence(() => handleStatExact(handle)))) throw new RawCaptureRace(`file raced: ${path}`);
      const bytes = Buffer.alloc(pre.size);
      let offset = 0;
      while (offset < bytes.length) {
        checkAbort(options);
        const length = Math.min(UNTRACKED_READ_CHUNK_BYTES, bytes.length - offset);
        const { bytesRead } = await acquireRawEvidence(() => handle.read(bytes, offset, length, offset));
        if (!bytesRead) throw new RawCaptureRace(`short read: ${path}`);
        offset += bytesRead;
      }
      if (!fileHandleIdentity(pre, await acquireRawEvidence(() => handleStatExact(handle)))) throw new RawCaptureRace(`file raced: ${path}`);
      contentB64 = bytes.toString("base64");
    } finally { await closeCaptureHandle(handle); }
  } else {
    target = await readObservedRawEntry(path, () => readlink(absolute), ["EINVAL"]);
    if (!target || target.includes("\uFFFD") || Buffer.from(target).toString("utf8") !== target)
      throw new RawCaptureUnrepresentable(`unrepresentable symlink: ${path}`);
  }
  const post = await readObservedRawEntry(path, () => lstatExact(absolute));
  if (!identity(pre, post)) throw new RawCaptureRace(`entry raced: ${path}`);
  parent = root;
  let i = 0;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const s = await readObservedRawEntry(path, () => lstatExact(parent));
    if (!s.isDirectory() || s.isSymbolicLink() || s.dev !== parents[i]!.dev || s.ino !== parents[i]!.ino || s.mode !== parents[i]!.mode) throw new RawCaptureRace(`parent raced: ${path}`);
    i++;
  }
  return { path, kind: pre.isFile() ? "file" : "symlink", mode: pre.mode, dev: pre.dev, ino: pre.ino,
    size: pre.size, mtimeMs: pre.mtimeMs, ctimeMs: pre.ctimeMs, ...(contentB64 === undefined ? { target } : { contentB64 }) };
}

/** Every concurrent read settles (its handle closed or its close failure known)
 * before any refusal is chosen, and a cleanup failure wins. */
async function rawIgnoreEntries(root: string, ignores: readonly string[], options: GitCheckpointOptions): Promise<GitCheckpointUntrackedEntry[]> {
  const reads = await Promise.allSettled(ignores.map((path) => rawEntry(root, path, options)));
  for (const read of reads) {
    if (read.status === "rejected" && read.reason instanceof RawCaptureCleanupFailure) throw read.reason;
  }
  return reads.map((read) => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  });
}

function gitOptions(options: ReviewCheckpointOptions): GitCheckpointOptions {
  const { scope: _scope, reviewCaptureTimeoutMs: _timeout, ...git } = options;
  return git;
}
/**
 * #875: arm-time identity of a raw review checkpoint armed in THIS process.
 * Runtime-only and bounded exactly like the Git arm record above: the WeakMap is
 * keyed by the exact descriptor object the arm published and holds only the
 * canonical workspace root plus its device and inode, observed in a bracket
 * around the capture (both observations must agree, or nothing is recorded).
 * Nothing is persisted and no descriptor is copied.
 *
 * It exists for one narrow reason. A raw descriptor binds its owner to a
 * canonical root PATH, and the record's verification proves the generation in
 * the trusted session store, not the identity of the directory now sitting at
 * that path. Where this process did arm the owner, a caller can therefore tell a
 * legitimate same-root workspace apart from one recreated at the same path;
 * where it did not (for example a descriptor reloaded after a restart),
 * no such claim is available and the
 * caller keeps the established raw trust boundary — the digest-verified record
 * bound to the live session and the canonical root.
 */
export interface LocallyArmedRawWorkspace {
  readonly root: string;
  readonly dev: bigint;
  readonly ino: bigint;
}
/** `null` is a DISTINCT outcome from "no entry": local continuity could not be
 * verified. Restored owners have no such observation. Known identity or failure
 * follows their live-armed counterparts through verified selective advances. */
const locallyArmedRawCheckpoints = new WeakMap<RawDescriptor, LocallyArmedRawWorkspace | null>();

/** No-follow identity of one already-canonical workspace directory, or
 * `undefined` when it cannot be observed. Failing to observe never changes
 * capture behavior; it only withholds provenance. */
async function observeRawWorkspaceIdentity(root: string): Promise<{ dev: bigint; ino: bigint } | undefined> {
  try {
    const dir = await lstat(root, { bigint: true });
    if (!dir.isDirectory() || dir.ino === 0n) return undefined;
    return { dev: dir.dev, ino: dir.ino };
  } catch {
    return undefined;
  }
}

/** Whether an already-canonical directory is still the one a live raw arm
 * recorded, for the fresh transition path only. Three outcomes are distinct:
 * no entry (no local lineage, which keeps the established verified-record
 * fallback); `null` (a known failure of continuity and refuses); and a
 * recorded identity, which must still match the directory and path at hand. */
async function matchesArmedRawWorkspace(root: string, descriptor: RawDescriptor): Promise<boolean> {
  const armed = locallyArmedRawCheckpoints.get(descriptor);
  if (armed === undefined) return true;
  if (armed === null || armed.root !== root) return false;
  const now = await observeRawWorkspaceIdentity(root);
  return now !== undefined && now.dev === armed.dev && now.ino === armed.ino;
}

/** No-follow identity of an already-canonical workspace directory AND its
 * direct `.git` entry (of either type), or `undefined` when either cannot be
 * observed. The raw-to-Git proof needs both: a `.git` swapped in between its
 * probes is invisible to a workspace device/inode comparison alone whenever the
 * replacement metadata reports the very same repository top level. */
interface RawTransitionIdentity {
  readonly dir: { readonly dev: bigint; readonly ino: bigint };
  readonly git: { readonly dev: bigint; readonly ino: bigint; readonly ctimeNs: bigint };
  readonly metadata: { readonly path: string; readonly dev: bigint; readonly ino: bigint };
  readonly headPath: string;
  readonly headStamp: string;
  readonly indexPath: string;
  readonly indexStamp: string | null;
  readonly sharedIndexStamps: string;
}
/** A stamp of one effective metadata file: `null` only when it is absent, and a
 * THROWN observation for anything else that cannot be bound (unreadable, or not
 * a regular file). An absent index is ordinary and stays allowed; an absent HEAD
 * is not, and the caller refuses. */
async function observeRawTransitionFile(path: string): Promise<string | null> {
  try {
    const file = await lstat(path, { bigint: true });
    if (!file.isFile() || file.ino === 0n) throw new Error("cannot observe Git metadata file");
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** The backing files a split index stores beside its primary index — exactly the
 * names #870's index probe copies and validates. */
const SHARED_INDEX_FILE = /^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A directory crowded past this many backing files is not something this proof
 * can bind completely, so it refuses rather than sampling. */
const MAX_BOUND_SHARED_INDEX_FILES = 128;

/** Stamp every `sharedindex.*` backing file beside the index, in a fixed order.
 * A split index keeps most of its entries in that file: rewriting it in place
 * leaves the primary index, HEAD, and every directory identity untouched, yet
 * wave capture can no longer read the index. An addition, removal, or vanished
 * entry changes the aggregate too, and an unobservable or overcrowded directory
 * yields `undefined` so the proof refuses. */
async function observeRawSharedIndexStamps(indexDirectory: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = (await readdir(indexDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && SHARED_INDEX_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  if (names.length > MAX_BOUND_SHARED_INDEX_FILES) return undefined;
  const stamps: string[] = [];
  for (const name of names) {
    const stamp = await observeRawTransitionFile(join(indexDirectory, name));
    if (stamp === null) return undefined;
    stamps.push(`${name}=${stamp}`);
  }
  return stamps.join("|");
}
async function observeRawTransitionIdentity(
  root: string, paths?: Pick<RawTransitionIdentity, "headPath" | "indexPath">,
): Promise<RawTransitionIdentity | undefined> {
  try {
    // The metadata directory Git actually uses for this worktree: the direct
    // `.git` entry can be a FILE whose target moves while the file itself, and
    // the reported top level, stay exactly where they are. A recheck of an
    // already-bound proof passes the paths it bound, which keeps that pass
    // stat-only: no new discovery, no eligibility scan.
    const env = gitCheckpointDiscoveryEnv();
    const head = paths?.headPath ?? await gitMetadataPath(root, "HEAD", env);
    // Recognizing the directory is not the same as HEAD still naming the commit
    // the integrity probe checked: HEAD can be rewritten in place to a valid but
    // nonexistent object while every directory identity stays put.
    const headStamp = await observeRawTransitionFile(head);
    if (headStamp === null) return undefined;
    const indexPath = paths?.indexPath ?? await gitMetadataPath(root, "index", env);
    const path = await realpath(dirname(head));
    const metadata = await lstat(path, { bigint: true });
    if (!metadata.isDirectory() || metadata.ino === 0n) return undefined;
    const dir = await lstat(root, { bigint: true });
    if (!dir.isDirectory() || dir.ino === 0n) return undefined;
    const git = await lstat(join(root, ".git"), { bigint: true });
    if (git.ino === 0n) return undefined;
    // The very index the eligibility probe reads is stamped LAST. Overwriting an
    // existing index in place leaves the metadata directory's identity and change
    // time alone, so this observation has to sit nearest the comparison — and it
    // is taken after the awaited HEAD resolution, never before it.
    const indexStamp = await observeRawTransitionFile(indexPath);
    // A split index's backing files belong to that same index: the integrity
    // probe copies and validates them, so the bound identity covers them too.
    const sharedIndexStamps = await observeRawSharedIndexStamps(dirname(indexPath));
    if (sharedIndexStamps === undefined) return undefined;
    return {
      dir: { dev: dir.dev, ino: dir.ino },
      git: { dev: git.dev, ino: git.ino, ctimeNs: git.ctimeNs },
      metadata: { path, dev: metadata.dev, ino: metadata.ino },
      headPath: head,
      headStamp,
      indexPath,
      indexStamp,
      sharedIndexStamps,
    };
  } catch (error) {
    return unlessUnconfirmed(undefined)(error);
  }
}
const sameRawTransitionIdentity = (a: RawTransitionIdentity | undefined, b: RawTransitionIdentity | undefined): boolean =>
  a !== undefined && b !== undefined
  && a.dir.dev === b.dir.dev && a.dir.ino === b.dir.ino
  && a.git.dev === b.git.dev && a.git.ino === b.git.ino && a.git.ctimeNs === b.git.ctimeNs
  && a.metadata.path === b.metadata.path && a.metadata.dev === b.metadata.dev && a.metadata.ino === b.metadata.ino
  && a.headPath === b.headPath && a.headStamp === b.headStamp
  && a.indexPath === b.indexPath && a.indexStamp === b.indexStamp
  && a.sharedIndexStamps === b.sharedIndexStamps;

/** Whether one already-canonical directory still discovers the SAME-ROOT usable
 * repository it was proven in; a refusal detail, or `undefined` when it does. */
async function sameRootGitStillThere(dir: string, detail: string): Promise<string | undefined> {
  const settled = await gitRoot(dir);
  return settled.kind === "git" && settled.root === dir ? undefined : detail;
}

function rawPayload(scope: ReviewCheckpointScope, root: string, windowId: string, owner: string, entries: GitCheckpointUntrackedEntry[]): Buffer {
  return Buffer.from(JSON.stringify({ format: FORMAT, sessionId: scope.sessionId, root, windowId, owner, entries } satisfies RawRecord));
}

/** Persist one durable raw record at an already-resolved canonical root. */
async function captureRawReviewCheckpoint(
  dir: string, windowId: string, options: ReviewCheckpointOptions,
  beforePublish?: () => Promise<void>,
  reportCleanupUnconfirmed = false,
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  let owned: string | undefined;
  let created = false;
  let published = false;
  let writerUnsettled = false;
  try {
    const scope = validateScope(options.scope);
    const armedBefore = await observeRawWorkspaceIdentity(dir);
    checkAbort(options);
    const location = await sessionStore(scope, dir, true);
    checkAbort(options);
    const owner = randomBytes(16).toString("hex");
    owned = join(location.store, `${windowId}-${owner}`);
    await mkdir(owned, { mode: 0o700 });
    created = true;
    // Flush the owned directory entry and every storage directory created
    // for it before publishing a descriptor, as the Git arm syncs its chain.
    await syncChain(location, owned);
    const files: string[] = [], ignores: string[] = [];
    type CaptureStage = "enumeration" | "ignore-policy" | "content" | "integrity" | "publication" | "transition";
    let acquisitionStage: CaptureStage = "enumeration";
    try {
      await walk(dir, "", files, ignores, options);
      const ownedRecords = await ownedRawRecordPaths(location.base, dir, files, options);
      acquisitionStage = "ignore-policy";
      const ignoreEntries = await rawIgnoreEntries(dir, ignores, options);
      const excluded = await ignoredPaths(dir, files, ignores.length > 0, beforePublish !== undefined, options.signal);
      const entries: GitCheckpointUntrackedEntry[] = [];
      let bytes = 0;
      acquisitionStage = "content";
      for (const path of files) {
        if (excluded.has(path) || ownedRecords.has(path)) continue;
        const entry = await rawEntry(dir, path, options);
        bytes += entry.size;
        if (bytes > MAX_BYTES) throw new RawReviewAcquisitionError("raw review-evidence exceeds capture cap");
        entries.push(entry);
      }
      acquisitionStage = "integrity";
      // Fail closed when ignore rules, included entries, or the enumerated
      // path set shifted while the capture was in flight. No second content
      // read is performed at comparison time; these checks are capture-only.
      for (let i = 0; i < ignores.length; i++) {
        const current = await rawEntry(dir, ignores[i]!, options);
        if (JSON.stringify(current) !== JSON.stringify(ignoreEntries[i])) throw new Error("ignore rule changed during capture");
      }
      for (const entry of entries) {
        checkAbort(options);
        if (!identity(await lstatExact(join(dir, entry.path)), entry)) throw new Error(`entry changed during capture: ${entry.path}`);
      }
      const filesAfter: string[] = [], ignoresAfter: string[] = [];
      await walk(dir, "", filesAfter, ignoresAfter, options);
      if (JSON.stringify(filesAfter) !== JSON.stringify(files) || JSON.stringify(ignoresAfter) !== JSON.stringify(ignores)) throw new Error("path enumeration changed during capture");
      checkAbort(options);
      const payload = rawPayload(scope, dir, windowId, owner, entries);
      checkAbort(options);
      acquisitionStage = "publication";
      // The raw-after Git transition proof runs inside publication but is
      // never a publication outcome: it keeps its own refusal.
      await publishRecord(owned, payload, beforePublish && (async () => {
        acquisitionStage = "transition";
        await beforePublish();
        acquisitionStage = "publication";
      }), options.signal);
      published = true;
      const descriptor: RawDescriptor = { kind: "raw", format: FORMAT, sessionId: scope.sessionId, root: dir, windowId, owner, digest: sha(payload) };
      // #875: keep a failed live-arm bracket distinct from a restored owner
      // without local provenance. Neither outcome changes the published raw
      // record: the descriptor still publishes and still verifies.
      const armedAfter = await observeRawWorkspaceIdentity(dir);
      locallyArmedRawCheckpoints.set(descriptor,
        armedBefore && armedAfter && armedBefore.dev === armedAfter.dev && armedBefore.ino === armedAfter.ino
          ? { root: dir, dev: armedBefore.dev, ino: armedBefore.ino }
          : null);
      return { status: "ok", value: descriptor };
    } catch (error) {
      // Only unambiguous acquisition failures qualify for initial-capture
      // eligibility. Race/identity errors, publication, verification and
      // cleanup failures are never that fallback.
      // A real failure that raced only the capture deadline keeps its own
      // classification; one that raced a cancellation carries none.
      if (error instanceof GitCheckpointError || isAbortClassified(error)
        || (options.signal?.aborted && !isCaptureDeadlineExpired(options.signal))) throw error;
      if ((acquisitionStage === "enumeration" || acquisitionStage === "content") && error instanceof RawReviewAcquisitionError) {
        throw new ReviewEvidenceCaptureFailure("raw review-evidence acquisition failed");
      }
      // #803 settlement-only provenance. The owned generation directory is
      // still removed below; a failed removal rejects this capture instead,
      // so an unconfirmed cleanup never carries the stage. Storage/ownership
      // setup, the Git transition proof and scratch cleanup keep their own
      // diagnostic.
      // The publication hook reassigns the stage from a callback.
      const failedStage = acquisitionStage as CaptureStage;
      const stage: ReviewEvidenceUnavailableStage | undefined =
        error instanceof RawCaptureCleanupFailure || failedStage === "transition" ? undefined
          : error instanceof RawCaptureRace || error instanceof RawCaptureUnrepresentable
            || failedStage === "integrity" ? "capture_integrity"
            : failedStage === "ignore-policy" ? "ignore_policy"
              : failedStage === "publication" ? "record_publication" : undefined;
      if (stage !== undefined) throw new RawEvidenceUnavailable(errorOf(error), stage);
      throw error;
    }
  } catch (error) {
    if (error instanceof ReviewEvidenceCaptureFailure) return { ...fail(errorOf(error)), evidenceCaptureFailure: true as const };
    if (error instanceof RawEvidenceUnavailable) return { ...fail(error.message), evidenceUnavailableStage: error.stage };
    if (error instanceof RawRecordWriterUnsettled) {
      // Writer settlement is uncertain: keep the unpublished generation and
      // report the distinguished outcome; no descriptor, cleanup or fallback.
      writerUnsettled = true;
      return { status: "failed", reason: "cleanup_unconfirmed", detail: `${error.message}; unpublished raw checkpoint generation retained` };
    }
    // A caller that distinguishes an unconfirmed capture resource from an
    // ordinary capture failure (the Git-loss replacement path) also learns about
    // a workspace or directory read handle whose close was not observed, and an
    // ignore matcher whose child or scratch settlement is unknown. Those
    // generations ARE removed, so their detail never claims otherwise. Every
    // other caller keeps its existing outcome: the mapping is opt-in.
    if (reportCleanupUnconfirmed && error instanceof RawCaptureCleanupFailure) {
      return { status: "failed", reason: "cleanup_unconfirmed", detail: error.message };
    }
    return failureFromError(error, options);
  } finally {
    // A collision at the exclusive generation mkdir is never adopted or removed.
    if (created && !published && !writerUnsettled && owned !== undefined) await rm(owned, { recursive: true, force: true });
  }
}

/**
 * Capture ONLY a durable raw replacement for an already-classified local Git
 * loss, bound to the workspace that loss was proved at.
 *
 * The generic capturer chooses its backend from live Git discovery, so it can
 * arm a repository that appeared since the classification and only then be
 * refused by the caller. This path never consults that choice: it captures at
 * the armed root itself and re-proves, before capture and again immediately
 * before publishing the record, that the directory is still the arm-time
 * device/inode and that strict Git absence still holds there. A recreated
 * directory, a reinitialized repository, or a raced change therefore yields a
 * refused capture with no published record rather than a foreign baseline.
 *
 * Every unconfirmed cleanup stays distinct here. The generic capturer turns
 * every acquisition, verification and publication failure into a returned
 * result, so this path asks for its cleanup classification: an unpublished
 * record writer whose close was not observed (whose generation is retained), a
 * workspace or directory read handle whose close was not observed, an unsettled
 * ignore matcher, and a rejection from removing the generation itself — the only
 * failure that can escape the capture as a throw — all stay
 * `cleanup_unconfirmed`. None is flattened into an ordinary capture failure a
 * caller could read as "no replacement was possible".
 */
export async function captureRawReviewCheckpointAfterGitLoss(
  root: string, windowId: string, before: GitCheckpointDescriptor, options: ReviewCheckpointOptions = {},
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  return withCaptureDeadline(root, options, (bounded) => captureRawAfterGitLoss(root, windowId, before, bounded));
}

async function captureRawAfterGitLoss(
  root: string, windowId: string, before: GitCheckpointDescriptor, options: ReviewCheckpointOptions,
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  const armed = locallyArmedGitWorkspace(before);
  if (!armed || !isSafeWindowId(windowId)) return fail("unbound Git-loss replacement capture");
  const assertSameRawWorkspace = async (): Promise<void> => {
    checkAbort(options);
    if (!matchesLocallyArmedGitWorkspace(root, before)) throw new Error("Git-loss workspace identity changed");
    const absence = await reviewCheckpointGitAbsence(root, options.signal);
    if (absence.kind !== "absent" || absence.root !== armed.root || !matchesLocallyArmedGitWorkspace(root, before)) {
      throw new Error("Git absence or the armed workspace identity could not be confirmed");
    }
    checkAbort(options);
  };
  try {
    await assertSameRawWorkspace();
  } catch (error) {
    return failureFromError(error, options);
  }
  let captured: ReviewCheckpointResult<ReviewCheckpointDescriptor>;
  try {
    captured = await captureRawReviewCheckpoint(armed.root, windowId, options, assertSameRawWorkspace, true);
  } catch (error) {
    // Nothing inside the capture reaches a caller as a throw: its own handler
    // converts every acquisition, verification and publication failure into a
    // result, and `failureFromError` never throws. A rejection therefore came
    // from removing the generation it created, which by definition is still
    // there, so the honest outcome is an unconfirmed cleanup.
    return { status: "failed", reason: "cleanup_unconfirmed",
      detail: `${errorOf(error)}; unpublished raw checkpoint generation retained` };
  }
  return captured;
}

/** Capture a Git pin/patch record or a durable raw record (never a WorkspaceSnapshot).
 * Raw records require the trusted live session scope and are published only
 * in that session's external checkpoint namespace. */
export async function captureReviewCheckpoint(root: string, windowId: string, options: ReviewCheckpointOptions = {}): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  return withCaptureDeadline(root, options, (bounded) => captureReviewCheckpointForBasis(root, windowId, bounded));
}

/**
 * Run one whole primary capture, from eligibility through publication, inside a
 * single deadline. It resumes its caller only after the capture settled:
 * - an expired deadline whose owned cleanup settled is an eligible acquisition
 *   failure, like any other unreadable evidence;
 * - a caller's cancellation stays `aborted`, also when it lands while an expired
 *   capture is still settling;
 * - a caller's own enclosing capture deadline, shared with the reads that belong
 *   to this checkpoint, is a deadline and not a cancellation;
 * - a genuine refusal or an unconfirmed cleanup that raced either one is
 *   reported as itself, never hidden behind the timeout or the cancellation;
 * - a record published too late is released before this returns.
 */
async function withCaptureDeadline(
  root: string, options: ReviewCheckpointOptions,
  capture: (options: ReviewCheckpointOptions) => Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>>,
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  // The deadline reports only why it stopped, so a settled refusal is kept here.
  let refusal: Exclude<ReviewCheckpointResult<ReviewCheckpointDescriptor>, { status: "ok" }> | undefined;
  try {
    return await withReviewCaptureDeadline<ReviewCheckpointResult<ReviewCheckpointDescriptor>>(
      options.reviewCaptureTimeoutMs, options.signal,
      async (signal) => {
        const bounded = { ...options, signal };
        const result = await capture(bounded).catch((error: unknown) => failureFromError(error, bounded));
        if (result.status !== "ok" && result.reason !== "aborted") refusal = result;
        return result;
      },
      async (late) => {
        if (late.status !== "ok") return;
        const released = await releaseReviewCheckpoint(root, late.value, { ...options, signal: undefined })
          .catch((error: unknown) => fail(errorOf(error)));
        if (released.status === "ok") return;
        refusal = { status: "failed", reason: "cleanup_unconfirmed",
          detail: `late review checkpoint release was not confirmed (${released.reason}): ${released.detail ?? "no detail"}` };
      },
    );
  } catch (error) {
    if (refusal !== undefined) return refusal;
    if (error instanceof ReviewCaptureTimeoutError && (!options.signal?.aborted || isCaptureDeadlineExpired(options.signal))) {
      return { ...fail(error.message), evidenceCaptureFailure: true };
    }
    return { status: "failed", reason: "aborted", detail: "checkpoint aborted" };
  }
}

async function captureReviewCheckpointForBasis(
  root: string, windowId: string, options: ReviewCheckpointOptions, gitBefore?: GitCheckpointDescriptor,
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  try {
    if (!isSafeWindowId(windowId)) return fail("unsafe window id");
    const dir = await ensureRoot(root);
    const strategy = await gitRoot(dir, false, options.signal);
    if (strategy.kind === "broken") {
      const failure = fail("broken Git metadata; refusing raw fallback");
      // This narrower refusal predates any capture allocation or publication.
      return strategy.localMetadataDamage
        ? { ...failure, evidenceUnavailableStage: "capture_integrity" } : failure;
    }
    if (strategy.kind === "git") {
      // #758: only an unchanged, root-local workspace gets transition
      // provenance. Failed observation never changes capture behavior.
      const armed0 = strategy.root === dir ? await observeWorkspaceIdentity(dir) : undefined;
      const armed = await armGitCheckpoint(strategy.root, windowId, gitOptions(options));
      if (armed.status === "ok" && armed0) {
        const settled = await observeWorkspaceIdentity(dir);
        if (
          armed.value.descriptor.gitDir === join(strategy.root, ".git")
          && settled !== undefined
          && settled.dev === armed0.dev && settled.ino === armed0.ino
          && settled.gitDirDev === armed0.gitDirDev && settled.gitDirIno === armed0.gitDirIno
        ) {
          locallyArmedGitCheckpoints.set(armed.value.descriptor, {
            workspace: { root: dir, dev: armed0.dev, ino: armed0.ino },
            fields: { ...armed.value.descriptor },
          });
        }
      }
      return armed.status === "ok" ? { status: "ok", value: { kind: "git", checkpoint: armed.value.descriptor } } : armed;
    }
    if (gitBefore !== undefined) {
      // This after-capture belongs to a Git comparison. Report the original
      // descriptor's read-only outcome instead of publishing incompatible raw bytes.
      const loaded = await loadGitCheckpoint(dir, gitBefore, gitOptions(options));
      return loaded.status === "ok"
        ? fail("Git discovery changed during after-checkpoint capture; retry baseline verification")
        : loaded;
    }
    return await captureRawReviewCheckpoint(dir, windowId, options);
  } catch (error) {
    if (error instanceof ReviewEvidenceCaptureFailure) return { ...fail(errorOf(error)), evidenceCaptureFailure: true as const };
    return failureFromError(error, options);
  }
}

/** Freeze the one after-checkpoint for a VERIFIED baseline. Ordinary Git and
 * raw-to-raw captures keep their existing strategy. A raw baseline whose exact
 * canonical root later gains same-root Git metadata stays on raw inclusion:
 * the after record keeps raw bytes/modes, walk() skips root `.git`, and no Git
 * command may mutate the newly present repository. Git metadata that is broken,
 * or that turns an outer directory into a different-root repository, is refused
 * instead of falling back to raw or moving the baseline to another checkout. */
export async function captureReviewAfterCheckpoint(
  root: string, windowId: string, before: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions = {},
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  return withCaptureDeadline(root, options, (bounded) => captureAfterCheckpoint(root, windowId, before, bounded));
}

async function captureAfterCheckpoint(
  root: string, windowId: string, before: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions,
): Promise<ReviewCheckpointResult<ReviewCheckpointDescriptor>> {
  if (before.kind === "git") return captureReviewCheckpointForBasis(root, windowId, options, before.checkpoint);
  try {
    if (!isSafeWindowId(windowId)) return fail("unsafe window id");
    const dir = await ensureRoot(root);
    // Prove the frozen before record and its canonical root binding before
    // selecting a capture strategy; a descriptor alone never justifies raw.
    const proven = await loadReviewCheckpoint(root, before, options);
    if (proven.status !== "ok") return proven;
    if (proven.value.kind !== "raw") throw new Error("unexpected checkpoint kind");
    if (dir !== before.root) return fail("after-capture root does not match the verified raw checkpoint root");
    // Either the root is still raw, or it legitimately gained same-root Git
    // metadata. Both keep the proven raw inclusion; walk() already skips
    // `.git` at the root for ordinary raw captures.
    await assertRawAfterGitEligibility(dir, options);
    return await captureRawReviewCheckpoint(dir, windowId, options,
      () => assertRawAfterGitEligibility(dir, options));
  } catch (error) {
    if (error instanceof ReviewEvidenceCaptureFailure) return { ...fail(errorOf(error)), evidenceCaptureFailure: true as const };
    if (error instanceof RawEvidenceUnavailable) return { ...fail(error.message), evidenceUnavailableStage: error.stage };
    return failureFromError(error, options);
  }
}

/** Compose verified old raw entries with a frozen capture of selected live paths.
 * The old descriptor remains intact; unrelated live bytes are never read. */
export async function advanceRawReviewCheckpoint(
  root: string, descriptor: RawDescriptor,
  landedPaths: readonly string[], checkpointId: string, options: ReviewCheckpointOptions = {},
): Promise<CheckpointAdvanceResult<ReviewCheckpointResult<RawDescriptor>>> {
  // `owned` is the allocated generation's DESCRIPTOR, so cleanup runs through
  // the same descriptor-verifying release path as every other owned record and
  // is never a recursive delete of a path assigned before `mkdir` succeeded.
  let owned: RawDescriptor | undefined;
  // Our own generation directory while an abort still precedes its record.
  let abortedUnpublished: string | undefined;
  // The association checks (trusted scope, canonical root, storage chain) run
  // against our own owner; their failures are marked where they happen.
  let checkingAssociation = false;
  const verifyOwner = async () => {
    const loaded = await loadReviewCheckpoint(root, descriptor, options);
    if (loaded.status === "failed" && loaded.reason === "raw_checkpoint_failed"
      && !loaded.detail.startsWith(RAW_CHECKPOINT_DAMAGE_PREFIX)) {
      return { ...loaded, verification: "original-owner" as const };
    }
    return loaded;
  };
  // Cleanup never replaces the outcome it follows: any refusal or throw is
  // carried in `cleanupUnconfirmed` alongside the original result.
  const failed = async (
    result: CheckpointAdvanceResult<ReviewCheckpointResult<RawDescriptor>>,
  ): Promise<CheckpointAdvanceResult<ReviewCheckpointResult<RawDescriptor>>> => {
    const generation = owned;
    if (!generation) return result;
    return preserveAdvanceFailure(result, async () => {
      if (abortedUnpublished !== undefined) {
        // No record exists for the release to verify. Remove only the writer's
        // temporary file and the then-empty directory, never anything else.
        await rm(join(abortedUnpublished, "record.tmp"), { force: true });
        await rmdir(abortedUnpublished);
        return undefined;
      }
      const released = await releaseReviewCheckpoint(generation.root, generation, { ...options, signal: undefined });
      return released.status === "ok" ? undefined : `release refused (${released.reason}): ${released.detail ?? "no detail"}`;
    });
  };
  try {
    if (!isSafeWindowId(checkpointId)) throw new Error("unsafe checkpoint id");
    if (!Array.isArray(landedPaths) || landedPaths.some((path) => typeof path !== "string" || !safePath(path)
      || Buffer.from(path).toString("utf8") !== path)) throw new Error("unsafe landed path");
    const selected = new Set(landedPaths);
    const old = await verifyOwner();
    if (old.status !== "ok") return old;
    if (old.value.kind !== "raw") throw new Error("expected raw checkpoint");
    checkingAssociation = true;
    const scope = validateScope(options.scope);
    const dir = await ensureRoot(root);
    if (dir !== descriptor.root) throw new Error("wrong root");
    if ((await gitRoot(dir, false, options.signal)).kind !== "raw") throw new Error("raw root became a Git repository during advancement");
    const armed = locallyArmedRawCheckpoints.get(descriptor);
    const before = armed ? await observeRawWorkspaceIdentity(dir) : undefined;
    const location = await sessionStore(scope, dir, false);
    checkingAssociation = false;
    const files: string[] = [], ignores: string[] = [];
    await walk(dir, "", files, ignores, options);
    const ignoreEntries = await rawIgnoreEntries(dir, ignores, options);
    // Enumerate the entire path set for consistency, but read bytes only for
    // selected eligible entries; unrelated large files never consume the cap.
    const selectedFiles = files.filter((path) => selectedPath(path, selected));
    const excluded = await ignoredPaths(dir, selectedFiles, ignores.length > 0, false, options.signal);
    const liveEntries: GitCheckpointUntrackedEntry[] = [];
    for (const path of selectedFiles) {
      if (!excluded.has(path)) liveEntries.push(await rawEntry(dir, path, options));
    }
    for (let i = 0; i < ignores.length; i++) {
      if (JSON.stringify(await rawEntry(dir, ignores[i]!, options)) !== JSON.stringify(ignoreEntries[i]))
        throw new Error("ignore rule changed during selected capture");
    }
    for (const entry of liveEntries) {
      checkAbort(options);
      if (!identity(await lstatExact(join(dir, entry.path)), entry)) throw new Error(`selected entry changed: ${entry.path}`);
    }
    const filesAfter: string[] = [], ignoresAfter: string[] = [];
    await walk(dir, "", filesAfter, ignoresAfter, options);
    if (JSON.stringify(filesAfter) !== JSON.stringify(files) || JSON.stringify(ignoresAfter) !== JSON.stringify(ignores))
      throw new Error("path enumeration changed during selected capture");
    const entries = [
      ...old.value.entries.filter((entry) => !selectedPath(entry.path, selected)),
      ...liveEntries,
    ].sort((a, b) => a.path.localeCompare(b.path));
    let bytes = 0;
    for (let i = 0; i < entries.length; i++) {
      checkAbort(options);
      const path = entries[i]!.path;
      if (i > 0 && (path === entries[i - 1]!.path || path.startsWith(`${entries[i - 1]!.path}/`)))
        throw new Error(`selected paths conflict with retained baseline: ${path}`);
      bytes += entries[i]!.size;
      if (bytes > MAX_BYTES) throw new Error("advanced raw checkpoint exceeds byte cap");
    }
    // Recheck ownership before publishing a composite of the two sources.
    const verified = await verifyOwner();
    if (verified.status !== "ok") return verified;
    checkAbort(options);
    const owner = randomBytes(16).toString("hex");
    const payload = rawPayload(scope, dir, checkpointId, owner, entries);
    const result: RawDescriptor = { kind: "raw", format: FORMAT, sessionId: scope.sessionId, root: dir, windowId: checkpointId, owner, digest: sha(payload) };
    checkAbort(options);
    const directory = join(location.store, `${checkpointId}-${owner}`);
    await mkdir(directory, { mode: 0o700 });
    owned = result;
    await syncChain(location, directory);
    try { await publishRecord(directory, payload, undefined, options.signal); }
    catch (error) {
      // Publication aborts only before its rename, after its writer closed.
      if (options.signal?.aborted && isAbortClassified(error)) abortedUnpublished = directory;
      throw error;
    }
    const finalOld = await verifyOwner();
    if (finalOld.status !== "ok") return failed(finalOld);
    if (armed !== undefined) {
      const after = armed && before ? await observeRawWorkspaceIdentity(dir) : undefined;
      locallyArmedRawCheckpoints.set(result, armed && armed.root === dir && before && after
        && before.dev === armed.dev && before.ino === armed.ino
        && after.dev === armed.dev && after.ino === armed.ino ? armed : null);
    }
    checkAbort(options);
    return { status: "ok", value: result };
  } catch (error) {
    const failure = failureFromError(error, options);
    return failed(checkingAssociation && failure.reason === "raw_checkpoint_failed"
      && !failure.detail.startsWith(RAW_CHECKPOINT_DAMAGE_PREFIX)
      ? { ...failure, verification: "original-owner" as const } : failure);
  }
}

/** Read-only pre-task guard for raw checkpoints. Metadata drift conservatively
 * counts as a parent change, including unreadable/oversized unselected files;
 * no current content is ever substituted for a parent checkpoint entry. */
export async function changedRawCheckpointPaths(root: string, descriptor: RawDescriptor, options: ReviewCheckpointOptions = {}): Promise<ReviewCheckpointResult<Set<string>>> {
  try {
    const old = await loadReviewCheckpoint(root, descriptor, options);
    if (old.status !== "ok") return old;
    if (old.value.kind !== "raw") throw new Error("expected raw checkpoint");
    const dir = await ensureRoot(root);
    return await rawWorkspaceChangesAgainst(root, dir, descriptor, old.value.entries, options);
  } catch (error) { return failureFromError(error, options); }
}

/** The ordinary raw comparison against an ALREADY VERIFIED owner: one
 * verification path, reused by the pre-task guard and by the fresh-dispatch
 * admission, so a caller that has proved its owner never loads or enumerates it
 * twice. The final owner re-verification still runs against the caller-supplied
 * root, exactly as the pre-task guard always did, so a retargeted ancestor is
 * caught by re-resolving the path the caller actually handed over. */
async function rawWorkspaceChangesAgainst(
  root: string, dir: string, descriptor: RawDescriptor, entries: GitCheckpointUntrackedEntry[], options: ReviewCheckpointOptions,
): Promise<ReviewCheckpointResult<Set<string>>> {
  try {
    if ((await gitRoot(dir)).kind !== "raw") throw new Error("raw root became a Git repository");
    const files: string[] = [], ignores: string[] = [];
    await walk(dir, "", files, ignores, options);
    const excluded = await ignoredPaths(dir, files, ignores.length > 0);
    const current = new Set(files.filter((path) => !excluded.has(path)));
    const changed = new Set<string>();
    const previous = new Map(entries.map((entry) => [entry.path, entry]));
    for (const path of current) {
      const prior = previous.get(path);
      if (!prior) { changed.add(path); continue; }
      if (!identity(await lstatExact(join(dir, path)), prior)) changed.add(path);
    }
    for (const path of previous.keys()) if (!current.has(path)) changed.add(path);
    const filesAfter: string[] = [], ignoresAfter: string[] = [];
    await walk(dir, "", filesAfter, ignoresAfter, options);
    if (JSON.stringify(filesAfter) !== JSON.stringify(files) || JSON.stringify(ignoresAfter) !== JSON.stringify(ignores))
      throw new Error("path enumeration changed during pre-task guard");
    const verified = await loadReviewCheckpoint(root, descriptor, options);
    if (verified.status !== "ok") return verified;
    return { status: "ok", value: changed };
  } catch (error) { return failureFromError(error, options); }
}

/**
 * #875: the raw pre-task guard for a FRESH execute dispatch, in a workspace that
 * may have gained Git since the raw parent owner was armed.
 *
 * {@linkcode changedRawCheckpointPaths} refuses a root that has become a Git
 * repository, which is right for a comparison and wrong as a verdict on the
 * dispatch: a legitimate same-root transition (for example `git clone <repo> .`
 * into the very workspace the review window was armed in) does not make the
 * parent owner corrupt, foreign, or unverified. This is that guard with exactly
 * one added outcome, and it verifies its owner once and compares once:
 *
 * - `compared` — the verified owner's canonical root is still non-Git, so the
 *   ordinary raw comparison ran, unchanged, and its change set is returned.
 * - `same-root-git` — the owner loaded and verified through the trusted live
 *   session scope, its canonical root is still the descriptor's own root, the
 *   directory is still the one this process armed it in wherever that arm is
 *   observable here, and that same directory positively carries usable,
 *   same-root Git metadata: #870's own Git integrity proof
 *   (`assertSameRootGitEligibility`: HEAD or verified-unborn HEAD, and the
 *   index probe) ran against it, and the bracket it ran inside re-discovered the
 *   SAME root and re-observed the same directory identity on both sides. A
 *   repository that appeared or vanished during the proof, or a directory
 *   swapped in at that path, is not accepted.
 * - `refused` — everything else, with the real typed reason and diagnostic kept
 *   rather than flattened: an unverified, damaged, foreign-session or
 *   foreign-root owner; a workspace replaced at the path it was armed in; Git
 *   metadata that is broken or that encloses a different root; an unrelated Git
 *   failure; or a cancelled call. The caller keeps its existing fail-closed
 *   refusal.
 *
 * `same-root-git` licenses nothing about the parent's earlier evidence. The raw
 * before-state stays exactly what it is — Primary settlement keeps its own
 * #870 raw-after handling for it — and this caller's only sound use is to leave
 * that owner and its evidence untouched and to make the new work ineligible for
 * SELECTIVE ADVANCEMENT of that owner. Nothing here writes, publishes, releases,
 * retires, or re-baselines anything.
 */
export type FreshRawCheckpointGuard =
  | { readonly kind: "compared"; readonly changed: Set<string> }
  | {
      readonly kind: "same-root-git";
      readonly head: SameRootGitHead;
      /** The workspace directory identity THIS proof established — not a later
       * sample of the path — for the caller to compare across owner proofs. */
      readonly workspace: RawTransitionIdentity["dir"];
      /** Recheck the object view and metadata after the caller's final discovery.
       * This does not rerun eligibility or lock the later capture. */
      readonly recheckMetadata: () => Promise<boolean>;
    }
  | { readonly kind: "refused"; readonly reason: string; readonly detail: string };

export async function freshRawCheckpointGuard(
  root: string, descriptor: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions = {},
): Promise<FreshRawCheckpointGuard> {
  const refused = (detail: string): FreshRawCheckpointGuard => ({ kind: "refused", reason: "raw_checkpoint_failed", detail });
  try {
    checkAbort(options);
    const dir = await ensureRoot(root);
    validateDescriptor(descriptor);
    // Prove the owner first: the trusted live session, the descriptor's own
    // canonical root, the published digest, and the record's own binding. A
    // descriptor value alone never justifies a transition.
    const old = await loadReviewCheckpoint(dir, descriptor, options);
    if (old.status !== "ok") return { kind: "refused", reason: old.reason, detail: old.detail ?? "no detail" };
    if (old.value.kind !== "raw") return refused("expected raw checkpoint");
    const strategy = await gitRoot(dir);
    if (strategy.kind === "raw") {
      const compared = await rawWorkspaceChangesAgainst(root, dir, descriptor, old.value.entries, options);
      return compared.status === "ok"
        ? { kind: "compared", changed: compared.value }
        : { kind: "refused", reason: compared.reason, detail: compared.detail ?? "no detail" };
    }
    if (strategy.kind !== "git" || strategy.root !== dir) {
      return refused(strategy.kind === "git"
        ? "raw root became a Git repository of a different root"
        : "broken Git metadata; refusing raw root comparison");
    }
    // A raw descriptor binds its owner to a canonical root PATH. Where this
    // process knows its live lineage, the directory must still be the armed one;
    // for a descriptor reloaded after a restart, no stronger claim is available and
    // the established raw trust boundary — the digest-verified generation bound
    // to the live session and this canonical root — governs.
    if (!(await matchesArmedRawWorkspace(dir, descriptor))) {
      return refused("raw root is not the directory this checkpoint was armed in");
    }
    // The Git-specific proof, bracketed around every awaited step. The integrity
    // probes are the ones #870 already requires of a raw capture at a same-root
    // repository, and the raw-or-Git wrapper is never used as a boolean here.
    const probed = await observeRawTransitionIdentity(dir);
    if (!probed) return refused("cannot observe the raw root and its Git metadata");
    const eligibleHead = await assertSameRootGitEligibility(dir, options);
    // The private wave base is a bare clone, which carries no replacement refs.
    // A replacement view is therefore something this proof cannot reproduce,
    // regardless of whether the replaced tree happens to be readable.
    if (!await hasVerifiableWaveObjectView(dir)) {
      return refused("Git replacement refs prevent verifying the wave capture object view");
    }
    const afterProbes = await sameRootGitStillThere(dir, "Git repository at the raw root changed during eligibility verification");
    if (afterProbes) return refused(afterProbes);
    if (!(await matchesArmedRawWorkspace(dir, descriptor))) {
      return refused("raw root is not the directory this checkpoint was armed in");
    }
    // Re-bind the path the caller supplied and re-verify the owner itself: an
    // ancestor retargeted, or the generation deleted or replaced while the proof
    // was awaited, is discovered here and refuses.
    if (await ensureRoot(root) !== dir) return refused("the supplied workspace no longer resolves to the verified raw root");
    const verified = await loadReviewCheckpoint(root, descriptor, options);
    if (verified.status !== "ok") return { kind: "refused", reason: verified.reason, detail: verified.detail ?? "no detail" };
    if (verified.value.kind !== "raw") return refused("expected raw checkpoint");
    // The bracket closes AFTER the last await. The directory must still discover
    // the same-root repository it was probed in; the workspace, its direct `.git`
    // entry, and the metadata directory Git actually resolves through it must
    // still carry the identities observed before the probes; and the path the
    // CALLER supplied must still resolve to that directory. Re-resolving the
    // supplied path LAST matters because the observations above are all made on
    // the canonical directory: an ancestor retargeted during the final Git
    // subprocess would otherwise be invisible while wave capture follows the
    // supplied spelling elsewhere.
    const closed = await sameRootGitStillThere(dir, "Git metadata at the raw root changed during verification");
    if (closed) return refused(closed);
    // Resolve the effective HEAD FIRST, under the same isolated environment the
    // integrity probe used, and only then take the closing metadata stamps: a
    // rewrite during that await must be caught by stamps taken after it. Stamping
    // the HEAD FILE alone is not enough either — a normal clone's symbolic branch
    // can be retargeted while the file, the index, and every directory identity
    // stay untouched, and the wave would capture against a commit nothing verified.
    const settledHead = await resolveSameRootGitHead(dir, { ...gitCheckpointDiscoveryEnv(), GIT_ALLOW_PROTOCOL: "" });
    if (!sameRawTransitionIdentity(probed, await observeRawTransitionIdentity(dir))) {
      return refused("raw root or its Git metadata changed during verification");
    }
    if (settledHead === undefined || !sameSameRootGitHead(eligibleHead, settledHead)) {
      return refused("Git HEAD no longer names the state the integrity probe verified");
    }
    if (!(await matchesArmedRawWorkspace(dir, descriptor))) {
      return refused("raw root is not the directory this checkpoint was armed in");
    }
    if (await ensureRoot(root) !== dir) return refused("the supplied workspace changed during verification");
    checkAbort(options);
    // The probes above ran under a sanitized Git environment; wave capture does
    // not. Ambient redirects or injected config would let the wave read a
    // different repository, worktree, object store, index, or config than the one
    // just certified, so a proven local clone certifies nothing about the capture.
    if (hasAmbientGitCheckpointRedirect()
      || (process.env.GIT_CONFIG_PARAMETERS ?? "") !== ""
      || !["", "0"].includes(process.env.GIT_CONFIG_COUNT ?? "")) {
      return refused("ambient Git settings can redirect wave capture; refusing raw-to-Git admission");
    }
    return {
      kind: "same-root-git",
      head: settledHead,
      workspace: probed.dir,
      recheckMetadata: async (): Promise<boolean> => {
        if (options.signal?.aborted || !await hasVerifiableWaveObjectView(dir)) return false;
        // A symbolic branch target can move while `HEAD` itself, the index, and
        // every bound stamp stay exactly as they were, so the effective commit is
        // resolved again — after the object-view check, before the stamps.
        const head = await resolveSameRootGitHead(dir, {
          ...gitCheckpointDiscoveryEnv(), GIT_ALLOW_PROTOCOL: "",
        }).catch(unlessUnconfirmed(undefined));
        if (!head || !sameSameRootGitHead(settledHead, head)) return false;
        const metadata = await observeRawTransitionIdentity(dir, probed);
        return !options.signal?.aborted && sameRawTransitionIdentity(probed, metadata);
      },
    };
  } catch (error) {
    if (isCleanupUnconfirmed(error)) return { kind: "refused", reason: error.reason, detail: error.message };
    return refused(errorOf(error));
  }
}

const DESCRIPTOR_KEYS = ["digest", "format", "kind", "owner", "root", "sessionId", "windowId"].join(",");
const RECORD_KEYS = ["entries", "format", "owner", "root", "sessionId", "windowId"].join(",");
function validateDescriptor(value: ReviewCheckpointDescriptor): asserts value is RawDescriptor {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== DESCRIPTOR_KEYS
    || value.kind !== "raw" || value.format !== FORMAT || !isSafeWindowId(value.windowId)
    || !isSafeCheckpointSessionId(value.sessionId)
    || typeof value.owner !== "string" || !/^[0-9a-f]{32}$/.test(value.owner)
    || typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)
    || typeof value.root !== "string" || !isAbsolute(value.root)) throw new Error("malformed raw descriptor");
}
/** Locate a raw descriptor's owned generation from the trusted scope and the
 * caller's canonical root only; the descriptor never supplies a path. */
async function ownedRawLocation(root: string, descriptor: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions): Promise<{ owned: string; store: string; descriptor: RawDescriptor }> {
  validateDescriptor(descriptor);
  const scope = validateScope(options.scope);
  if (descriptor.sessionId !== scope.sessionId) throw new Error("wrong session");
  checkAbort(options);
  const dir = await ensureRoot(root);
  if (dir !== descriptor.root) throw new Error("wrong root");
  const { store } = await sessionStore(scope, dir, false);
  const owned = join(store, `${descriptor.windowId}-${descriptor.owner}`);
  if (dirname(owned) !== store) throw new Error("unsafe owner path");
  return { owned, store, descriptor };
}
/** Verify session/workspace binding, owner, stored digest, record schema and
 * each raw entry before use. */
export async function loadReviewCheckpoint(root: string, descriptor: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions = {}): Promise<ReviewCheckpointResult<{ kind: "git"; record: GitCheckpointRecord } | { kind: "raw"; entries: GitCheckpointUntrackedEntry[] }>> {
  if (descriptor?.kind === "git") {
    let dir: string;
    try { dir = await ensureRoot(root); }
    catch { dir = resolve(root); }
    // The loader itself proves which repository it reads and that this is its top
    // level, so discovery is needed only when the caller named a folder inside it.
    let result = await loadGitCheckpoint(dir, descriptor.checkpoint, gitOptions(options));
    if (result.status === "unsupported" && result.reason === "not_repository_root") {
      let discovered = dir;
      try { discovered = await gitCheckpointRoot(root); }
      catch (error) { if (isCleanupUnconfirmed(error)) return failureFromError(error, options); }
      if (discovered !== dir) result = await loadGitCheckpoint(discovered, descriptor.checkpoint, gitOptions(options));
    }
    return result.status === "ok" ? { status: "ok", value: { kind: "git", record: result.value.record } } : result;
  }
  try {
    const location = await ownedRawLocation(root, descriptor, options);
    const raw = location.descriptor;
    let os: Stats;
    try { os = await lstat(location.owned); }
    catch (error) { if (isMissing(error)) throw new RawCheckpointDamage("owner record missing"); throw error; }
    if (!os.isDirectory() || os.isSymbolicLink()) throw new Error("unsafe owner directory");
    assertPrivate(os, "raw checkpoint owner directory");
    const path = join(location.owned, "record.json");
    // The verified owner's record disappearing is the same recoverable damage
    // wherever it is noticed — the initial stat, the open, or the final
    // identity stat — so every read of THIS path maps ENOENT to damage. Scope,
    // directory privacy, and record-binding refusals still fail closed.
    const readRecord = <T>(operation: Promise<T>): Promise<T> => operation.catch((error: unknown) => {
      if (isMissing(error)) throw new RawCheckpointDamage("record missing");
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // A path-binding refusal is not an I/O outage of the scoped record.
      if (typeof code === "string" && /^E[A-Z][A-Z0-9]*$/.test(code) && code !== "ELOOP" && code !== "ENOTDIR") {
        throw new RawCheckpointRecordUnreadable(errorOf(error));
      }
      throw error;
    });
    const s = await readRecord(lstat(path));
    if (!s.isFile() || s.isSymbolicLink() || s.size > MAX_BYTES * 2 + 1024 * 1024) throw new RawCheckpointDamage("unsafe record");
    assertPrivate(s, "raw checkpoint record");
    // Recheck the opened inode before reading, without waiting on a raced FIFO.
    const handle = await readRecord(open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)));
    let bytes: Buffer;
    try {
      if (!fileHandleIdentity(s, await readRecord(handle.stat()))) throw new RawCheckpointDamage("record raced");
      bytes = await readRecord(handle.readFile({ signal: options.signal }));
      checkAbort(options);
      if (!fileHandleIdentity(s, await readRecord(handle.stat())) || bytes.length !== s.size) throw new RawCheckpointDamage("record raced");
    } finally { await handle.close(); }
    if (!identity(s, await readRecord(lstat(path))) || sha(bytes) !== raw.digest) throw new RawCheckpointDamage("record digest/identity mismatch");
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new RawCheckpointDamage("record is not valid UTF-8");
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new RawCheckpointDamage("invalid record"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RawCheckpointDamage("invalid record");
    const record = parsed as RawRecord;
    // The digest already binds these bytes to the descriptor. A record whose
    // own session/workspace/window/owner binding disagrees is an identity
    // mismatch, never recoverable damage.
    if (Object.keys(record).sort().join(",") !== RECORD_KEYS || record.format !== FORMAT
      || record.sessionId !== raw.sessionId || record.root !== raw.root || record.windowId !== raw.windowId
      || record.owner !== raw.owner || !Array.isArray(record.entries)) throw new Error("record binding mismatch");
    const paths = new Set<string>();
    let size = 0;
    for (const entry of record.entries) {
      checkAbort(options);
      if (!entry || typeof entry.path !== "string" || !safePath(entry.path) || Buffer.from(entry.path).toString("utf8") !== entry.path
        || paths.has(entry.path)
        || typeof entry.mode !== "number" || !Number.isInteger(entry.mode) || !Number.isFinite(entry.size) || entry.size < 0
        || !isStoredFileId(entry.dev) || !isStoredFileId(entry.ino)
        || ![entry.mtimeMs, entry.ctimeMs].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) throw new RawCheckpointDamage("invalid raw entry");
      paths.add(entry.path);
      if (entry.kind === "file") {
        if ((entry.mode & 0o170000) !== 0o100000 || typeof entry.contentB64 !== "string" || !isStrictBase64(entry.contentB64)
          || Buffer.byteLength(entry.contentB64, "base64") !== entry.size) throw new RawCheckpointDamage("invalid file content");
      } else if (entry.kind === "symlink") {
        if ((entry.mode & 0o170000) !== 0o120000 || typeof entry.target !== "string" || !entry.target.length
          || entry.target.includes("\uFFFD") || Buffer.from(entry.target).toString("utf8") !== entry.target
          || Buffer.byteLength(entry.target) !== entry.size) throw new RawCheckpointDamage("invalid symlink target");
      } else throw new RawCheckpointDamage("invalid entry kind");
      size += entry.size;
      if (size > MAX_BYTES) throw new RawCheckpointDamage("raw byte cap exceeded");
    }
    return { status: "ok", value: { kind: "raw", entries: record.entries } };
  } catch (error) {
    if (error instanceof RawCheckpointRecordUnreadable) {
      return { status: "failed", reason: "checkpoint_record_unreadable", detail: error.message };
    }
    return failureFromError(error, options);
  }
}
function state(entry: GitCheckpointUntrackedEntry): ReviewCheckpointState {
  return entry.kind === "file" ? { kind: "file", mode: entry.mode, bytes: Buffer.from(entry.contentB64!, "base64") }
    : { kind: "symlink", mode: entry.mode, target: entry.target };
}
/**
 * #1045: equality ACROSS a tracking transition only, where one side is a raw
 * untracked `lstat` snapshot and the other Git's normalized tracked entry. It
 * compares modes the way Git records them: a regular file by its
 * owner-executable bit (100644 vs 100755), a symlink by target alone.
 * Otherwise an untracked 0664 file (umask 0002) later committed as 100644
 * would show as a phantom change. Entries that stay on one side keep the
 * underlying comparison's exact modes.
 */
function sameAcrossTrackingBoundary(old: ReviewCheckpointState | undefined, next: ReviewCheckpointState | undefined): boolean {
  if (!old || !next || old.kind !== next.kind) return false;
  if (old.kind === "file" && (old.mode & 0o100) !== (next.mode & 0o100)) return false;
  if (old.kind === "file") return Buffer.isBuffer(old.bytes) && Buffer.isBuffer(next.bytes) && old.bytes.equals(next.bytes);
  return typeof old.target === "string" && old.target === next.target;
}
/** Compare two independently verified frozen records, never the current worktree. */
export async function compareReviewCheckpoints(root: string, before: ReviewCheckpointDescriptor, after: ReviewCheckpointDescriptor, options: ReviewCheckpointOptions = {}): Promise<ReviewCheckpointResult<ReviewCheckpointComparison>> {
  if (before.kind === "git" && after.kind === "git") {
    let checkpointRoot: string;
    try { checkpointRoot = await gitCheckpointRoot(root); }
    catch (error) { return failureFromError(error, options); }
    const compared = await compareGitCheckpoints(checkpointRoot, before.checkpoint, after.checkpoint, gitOptions(options), true);
    if (compared.status !== "ok") return compared;
    // Tracked symlinks are Git blobs, not necessarily UTF-8 text. Refuse a
    // lossy decode before equality can collapse distinct targets to U+FFFD.
    for (const item of compared.value.trackedChanges) {
      for (const [kind, bytes] of [[item.oldKind, item.oldBytes], [item.newKind, item.newBytes]] as const) {
        if (kind === "symlink" && (!bytes || !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)))
          return fail(`tracked symlink target is not valid UTF-8: ${item.path}`);
      }
    }
    const changes: ReviewCheckpointChange[] = compared.value.trackedChanges.map((item) => ({ path: item.path,
      old: item.oldKind ? { kind: item.oldKind, mode: item.oldKind === "file" ? 0o100000 | (item.oldMode ?? 0) : 0o120777, ...(item.oldKind === "file" ? { bytes: item.oldBytes } : { target: item.oldBytes?.toString("utf8") }) } : undefined,
      new: item.newKind ? { kind: item.newKind, mode: item.newKind === "file" ? 0o100000 | (item.newMode ?? 0) : 0o120777, ...(item.newKind === "file" ? { bytes: item.newBytes } : { target: item.newBytes?.toString("utf8") }) } : undefined }));
    const merged = new Map(changes.map((change) => [change.path, change]));
    for (const item of compared.value.untrackedChanges) {
      const existing = merged.get(item.path);
      const old = item.old && { kind: item.old.kind, mode: item.old.mode, bytes: item.old.content, target: item.old.target };
      const next = item.new && { kind: item.new.kind, mode: item.new.mode, bytes: item.new.content, target: item.new.target };
      const combined = { path: item.path, old: old ?? existing?.old, new: next ?? existing?.new };
      const crossesTrackingBoundary = (old !== undefined && existing?.new !== undefined)
        || (next !== undefined && existing?.old !== undefined);
      if (crossesTrackingBoundary && sameAcrossTrackingBoundary(combined.old, combined.new)) merged.delete(item.path);
      else merged.set(item.path, combined);
    }
    return { status: "ok", value: { changes: [...merged.values()].sort((a, b) => a.path.localeCompare(b.path)) } };
  }
  if (before.kind !== "raw" || after.kind !== "raw") return fail("mixed Git/raw checkpoints cannot be compared");
  const a = await loadReviewCheckpoint(root, before, options);
  if (a.status !== "ok") return a;
  const b = await loadReviewCheckpoint(root, after, options);
  if (b.status !== "ok") return b;
  if (a.value.kind !== "raw" || b.value.kind !== "raw") return fail("unexpected checkpoint kind");
  const old = new Map(a.value.entries.map((entry) => [entry.path, entry]));
  const next = new Map(b.value.entries.map((entry) => [entry.path, entry]));
  const changes: ReviewCheckpointChange[] = [];
  for (const path of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const left = old.get(path), right = next.get(path);
    if (left && right && left.kind === right.kind && left.mode === right.mode
      && (left.kind === "file" ? left.contentB64 === right.contentB64 : left.target === right.target)) continue;
    changes.push({ path, old: left && state(left), new: right && state(right) });
  }
  return { status: "ok", value: { changes } };
}
/** Release only the descriptor's verified owner. A failed verification deletes
 * nothing; the session namespace, workspace store and unrelated content are
 * never removed. */
export async function releaseReviewCheckpoint(
  root: string,
  descriptor: ReviewCheckpointDescriptor,
  options: ReviewCheckpointOptions = {},
): Promise<ReviewCheckpointResult<void>> {
  if (descriptor.kind === "git") {
    const loaded = await loadReviewCheckpoint(root, descriptor, options);
    if (loaded.status !== "ok") return loaded;
    let checkpointRoot: string;
    try { checkpointRoot = await gitCheckpointRoot(root); }
    catch (error) { return failureFromError(error, options); }
    const checkpoint = descriptor.checkpoint;
    const git = gitOptions(options);
    const released = await releaseGitCheckpointPin(checkpointRoot, checkpoint.windowId, {
      ...git,
      expectedBase: checkpoint.base,
      armId: checkpoint.armId,
      confirmScratchRemoval: true,
      // Pin ownership does not prove the published record still matches.
      verifyPublishedOwner: (lockedRoot) => loadGitCheckpoint(lockedRoot, checkpoint, git),
    });
    return released.status === "ok" ? { status: "ok", value: undefined } : released;
  }
  const loaded = await loadReviewCheckpoint(root, descriptor, options);
  if (loaded.status !== "ok") return loaded;
  try {
    // Re-derive the location from the trusted scope (never a stored path) and
    // re-verify the owned generation immediately before removal.
    const { owned } = await ownedRawLocation(root, descriptor, options);
    const s = await lstat(owned);
    if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("unsafe owner directory");
    assertPrivate(s, "raw checkpoint owner directory");
    // Remove only the verified record, then the owner directory only when it
    // is empty: unknown entries (ordinary content when the store lies inside
    // the workspace) are never deleted. No parent is ever removed.
    await rm(join(owned, "record.json"));
    try { await rmdir(owned); }
    catch (error) { if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    return { status: "ok", value: undefined };
  } catch (error) { return fail(errorOf(error)); }
}
