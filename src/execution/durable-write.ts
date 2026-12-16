import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import { link, lstat, open, mkdir, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { syncDirectoryBestEffort } from "../file-publication";

/**
 * Durable atomic write policy for recovery-critical execution records.
 *
 * Guarantees, in order:
 *   1. Write the full body to a same-directory exclusive temp file (mode 0o600).
 *   2. fsync the temp file so its content survives power loss.
 *   3. Close the temp file.
 *   4. Atomically rename the temp file over the target.
 *   5. Best-effort fsync of the parent directory so the rename itself survives
 *      power loss (some filesystems refuse directory fsync; the rename still
 *      protects readers from partially written content).
 *
 * Temp files are removed on any failure before the rename completes (and only
 * when this invocation created them), so a failed write never litters the
 * directory and never damages the previous target contents. Callers keep
 * ownership of serialization and write ordering; this helper only strengthens
 * the durability of each individual write.
 *
 * Staged files are created mode 0o600. A caller whose record already published
 * with the filesystem's default mode opts in to `useDefaultFileMode` to keep
 * publishing exactly that mode; callers that do not opt in are unaffected.
 *
 * `atomicWriteExclusive` provides the same durability for exclusive-create
 * publication (atomic hard-link of fsynced staged content onto the final
 * target, e.g. lease acquisition).
 *
 * Both facades run one shared internal owned-temp publication lifecycle
 * (`publishStaged`); the commit primitive is their only mechanical difference.
 * The best-effort parent-directory sync is shared with the other publication
 * consumers in `src/file-publication.ts`. Per-writer policy — staged naming,
 * staged mode, mkdir, cleanup ownership, error precedence, serialization —
 * stays in this module and at its call sites.
 *
 * A replace publication may additionally arm one Windows-only recovery seam
 * for verified rename contention (`WindowsContendedReplacePolicy`). Callers
 * that do not arm it, the exclusive facade, and every POSIX write keep
 * exactly the behavior described above.
 */

/** Stages at which a fault may be injected for deterministic testing. */
export type DurableWriteStage =
  | "after_temp_write"
  | "after_file_sync"
  | "before_rename"
  | "after_rename"
  | "before_dir_sync";

export interface DurableWriteHooks {
  afterTempWrite?: () => void | Promise<void>;
  afterFileSync?: () => void | Promise<void>;
  beforeRename?: () => void | Promise<void>;
  afterRename?: () => void | Promise<void>;
  beforeDirSync?: () => void | Promise<void>;
}

export interface DurableWriteOptions {
  /** Per-call fault-injection hooks; run after the global test hook at the same stage. */
  hooks?: DurableWriteHooks;
  /**
   * Test-only override for the temp-file suffix (replaces the random UUID).
   * Lets deterministic tests pre-create the exact temp path to prove that a
   * collision never deletes a file this invocation does not own.
   */
  tempSuffixForTesting?: string;
  /**
   * Opt in to the filesystem's default file mode — `0o666` masked by the
   * process umask, exactly what a plain `fs.writeFile` produces — instead of
   * this helper's owner-only `0o600`. This exists only so a caller can keep
   * publishing a record with the mode it already used; omitting it (every
   * other caller) keeps the restrictive `0o600` default. The mode applies to
   * the staged file, so the published target carries the same mode either way.
   */
  useDefaultFileMode?: boolean;
  /**
   * Windows-only recovery for a replace commit whose bounded rename retries
   * all failed with a contention code (see `WindowsContendedReplacePolicy`).
   * Callers that do not supply it keep today's rename-retry behavior exactly,
   * and the exclusive facade never consults it.
   */
  windowsContendedReplace?: WindowsContendedReplacePolicy;
}

/**
 * A dev/ino pair captured through a descriptor this call created or opened.
 * Such a pair identifies one object and is only ever compared against a
 * handle-based re-verification of that same object, never across two
 * different objects on this side of the seam.
 */
export interface WindowsDurableArtifactIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * The receipts a caller proved for one replace commit, captured before the
 * first commit attempt. durable-write forwards them to the commit unchanged
 * and never interprets them.
 */
export interface WindowsContendedReplaceReceipt {
  readonly directoryIdentity: WindowsDurableArtifactIdentity;
  readonly destinationIdentity: WindowsDurableArtifactIdentity;
}

/** The staged file exactly as proven from its exclusive creation handle:
 * identity, exact byte length, and the exact body the recovery must re-prove
 * through an open handle immediately before its commit attempt (and, for the
 * destination, immediately after a committed one). */
export interface WindowsContendedReplaceStagedFacts {
  readonly path: string;
  readonly identity: WindowsDurableArtifactIdentity;
  readonly sizeBytes: number;
  readonly body: string;
}

/**
 * One Windows-only recovery seam for a replace commit whose bounded rename
 * contention retries exhausted while an ordinary reader still held the
 * destination open. Both hooks run only for replace publications on win32
 * when the caller supplies the seam; every other durable write is untouched.
 *
 * The contract is deliberately narrow. `captureContendedReplace` runs once,
 * before the first rename attempt, and returns receipts or declines; a throw
 * counts as a decline, so capture can never fail the write itself.
 * `commitContendedReplace` runs at most once, only after every bounded rename
 * attempt failed with a contention code; it issues at most one stronger
 * replacement and returns true only for a fully verified post-publication
 * state. durable-write never renames again once commit has run, in either
 * outcome, and a `false` (or a throwing commit) reproduces today's error
 * reporting exactly: the original rename error surfaces, and a replacement
 * refused before its native call leaves the old destination bytes in place.
 * Once the native call may have happened the on-disk result is genuinely
 * uncertain — the new bytes may already be visible — and is reported as
 * failure, never as success. After an attempted-but-unverified commit the
 * staged pathname is unlinked only while a fresh open handle still proves it
 * is this call's staged object; a substituted or reused name is left alone.
 */
export interface WindowsContendedReplacePolicy {
  captureContendedReplace(): Promise<WindowsContendedReplaceReceipt | undefined>;
  commitContendedReplace(
    receipt: WindowsContendedReplaceReceipt,
    staged: WindowsContendedReplaceStagedFacts,
  ): Promise<boolean>;
}

/** Owner-only staged-file mode unless a caller opts in to the default mode. */
const DEFAULT_FILE_MODE = 0o600;

/**
 * Mode handed to the exclusive temp-file open. `undefined` makes the platform
 * apply `0o666` masked by the process umask, matching a plain `fs.writeFile`.
 */
function stagedFileMode(options: DurableWriteOptions): number | undefined {
  return options.useDefaultFileMode ? undefined : DEFAULT_FILE_MODE;
}

type GlobalFaultInjection = (stage: DurableWriteStage, path: string) => void | Promise<void>;

let globalFaultInjectionForTesting: GlobalFaultInjection | undefined;

/**
 * Test-only global fault injection applied to every durable write.
 * Pass undefined to clear. Never call from production code.
 */
export function setDurableWriteFaultInjectionForTesting(injection: GlobalFaultInjection | undefined): void {
  globalFaultInjectionForTesting = injection;
}

async function runStage(
  stage: DurableWriteStage,
  path: string,
  hooks: DurableWriteHooks | undefined,
  key: keyof DurableWriteHooks,
): Promise<void> {
  const injected = globalFaultInjectionForTesting;
  if (injected) await injected(stage, path);
  const hook = hooks?.[key];
  if (hook) await hook();
}

/**
 * Which commit primitive publishes the staged file. The facade a caller chooses
 * is the only place this decision is made — never a runtime feature flag.
 */
type StagedPublication = "replace" | "exclusive";

interface ContendedReplaceRecovery {
  readonly policy: WindowsContendedReplacePolicy;
  readonly receipt: WindowsContendedReplaceReceipt;
  readonly staged: WindowsContendedReplaceStagedFacts;
  /** Set immediately before the one commit attempt, so a failed write can
   * distinguish ordinary owned-temp cleanup from post-attempt cleanup that
   * must be fenced by a re-proven staged identity. */
  attempted: boolean;
}

/** Match the launcher's renameIntoPlaceWithContentionRetry without blocking
 * the event loop. Retry only the commit of this already synced, closed temp.
 * When the retries exhaust on a win32 contention code and the caller armed
 * the recovery seam, the armed verified replacement is the last commit
 * attempt: never a rename after it, in either outcome. */
async function replaceStaged(temporary: string, path: string, recovery?: ContendedReplaceRecovery): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (process.platform !== "win32"
        || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      if (attempt >= 5) {
        if (await attemptContendedReplace(recovery)) return;
        throw error;
      }
      if ((await stat(path).catch(() => undefined))?.isDirectory()) throw error;
      await delay(50);
    }
  }
}

/** One commit attempt at most; every non-verified result reports false so the
 * caller reproduces today's failure path and never a claimed success. */
async function attemptContendedReplace(recovery: ContendedReplaceRecovery | undefined): Promise<boolean> {
  if (recovery === undefined) return false;
  recovery.attempted = true;
  try {
    return await recovery.policy.commitContendedReplace(recovery.receipt, recovery.staged);
  } catch {
    // A throwing commit is indistinguishable from an unverified one: it can
    // never be a reported success, and the caller sees the rename error.
    return false;
  }
}

/** Staged-file facts proven from the still-open exclusive creation handle.
 * Any failed proof declines recovery; it never fails the write itself. */
function contendedStagedFacts(
  file: FileHandle,
  temporary: string,
  body: string,
): WindowsContendedReplaceStagedFacts | undefined {
  try {
    const stats = fstatSync(file.fd, { bigint: true });
    const sizeBytes = Buffer.byteLength(body);
    if (!stats.isFile() || stats.nlink !== 1n || stats.size !== BigInt(sizeBytes)) return undefined;
    return { path: temporary, identity: { dev: stats.dev, ino: stats.ino }, sizeBytes, body };
  } catch {
    return undefined;
  }
}

/** Unlink a staged pathname only while an open handle still proves it is the
 * staged object this call created — identity compared handle-to-handle, never
 * through a path stat's dev. A reparse point, foreign substitute, reused
 * name, or otherwise unprovable path is left exactly where it is. */
async function unlinkStagedIfStillOurs(
  temporary: string,
  identity: WindowsDurableArtifactIdentity,
): Promise<void> {
  const named = await lstat(temporary, { bigint: true }).catch(() => undefined);
  if (named === undefined || named.isSymbolicLink() || !named.isFile()) return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, "r");
    const stats = fstatSync(handle.fd, { bigint: true });
    if (!stats.isFile() || stats.dev !== identity.dev || stats.ino !== identity.ino) return;
  } catch {
    return;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
  await unlink(temporary).catch(() => undefined);
}

async function captureContendedReceipt(policy: WindowsContendedReplacePolicy): Promise<WindowsContendedReplaceReceipt | undefined> {
  try {
    return await policy.captureContendedReplace();
  } catch {
    return undefined;
  }
}

/**
 * Atomically replace `path` with `body`, durably.
 * See the module documentation for the exact durability guarantees.
 */
export async function atomicWrite(path: string, body: string, options: DurableWriteOptions = {}): Promise<void> {
  await publishStaged(path, body, options, "replace");
}

/**
 * Durably publish `path` exclusively. The complete body is staged and fsynced
 * in an owned same-directory temp file before an atomic hard-link creates the
 * final name; `link` supplies EEXIST semantics (fails when the target exists)
 * without ever exposing partial final-file contents to readers or leaving an
 * invalid final record behind on abrupt termination. The temp file is removed
 * after publication on a best-effort basis, and the parent directory is
 * best-effort fsynced.
 *
 * Failure semantics: before publication, failures clean only the owned temp
 * file and leave the final path absent; a pre-existing target is someone
 * else's claim and must be left untouched (EEXIST). `link()` requires
 * hard-link support on the target filesystem (available on local
 * worktree/tmp filesystems; may fail with EPERM/ENOTSUP on exFAT or some
 * network mounts).
 * After `link` succeeds the write is committed: later temp-name cleanup never
 * fails the call, so callers never see "acquisition failed" while a published
 * claim naming their own identity already exists.
 */
export async function atomicWriteExclusive(path: string, body: string, options: DurableWriteOptions = {}): Promise<void> {
  await publishStaged(path, body, options, "exclusive");
}

/**
 * The single owned-temp publication lifecycle behind both facades: create the
 * staged file exclusively in the target's own directory (mode 0o600, or the
 * platform default for the `useDefaultFileMode` opt-in), write, fsync and close
 * it, run the caller's hooks in their established positions, commit with the
 * facade's primitive, then best-effort fsync the parent directory.
 *
 * The `publication` parameter is the only difference between the facades:
 *   - `replace` commits with `rename` and then reports an `afterRename` hook
 *     failure. The rename consumes the staged name, so cleanup never runs.
 *   - `exclusive` commits with `link`. Once the link succeeds the write is
 *     committed, so a post-commit hook failure is swallowed and the staged-name
 *     cleanup is best-effort: neither may turn a published claim into a reported
 *     acquisition failure.
 *
 * Both keep the same ownership rule and error precedence: only a staged file
 * this invocation created (ownership begins when the exclusive create succeeds)
 * is ever unlinked, a failing close can never replace the publication error, and
 * the previous target bytes stay untouched until the commit.
 */
async function publishStaged(
  path: string,
  body: string,
  options: DurableWriteOptions,
  publication: StagedPublication,
): Promise<void> {
  const hooks = options.hooks;
  const contendedReplace = publication === "replace" && process.platform === "win32"
    ? options.windowsContendedReplace
    : undefined;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = options.tempSuffixForTesting !== undefined
    ? `${path}.tmp.${options.tempSuffixForTesting}`
    : `${path}.tmp.${randomUUID()}`;
  let file: FileHandle | undefined;
  // Only unlink a temp file this invocation actually created; a pre-existing
  // collision at the temp path belongs to someone else and must be preserved.
  let ownsTemp = false;
  let recovery: ContendedReplaceRecovery | undefined;
  try {
    file = await open(temporary, "wx", stagedFileMode(options));
    ownsTemp = true;
    await file.writeFile(body, "utf8");
    await runStage("after_temp_write", path, hooks, "afterTempWrite");
    await file.sync();
    await runStage("after_file_sync", path, hooks, "afterFileSync");
    // Recovery receipts are taken while the original handles are open and the
    // destination is still uncontented: never re-sampled after a failure.
    const stagedFacts = contendedReplace === undefined ? undefined : contendedStagedFacts(file, temporary, body);
    await file.close();
    file = undefined;
    await runStage("before_rename", path, hooks, "beforeRename");
    const contendedReceipt = contendedReplace === undefined || stagedFacts === undefined
      ? undefined
      : await captureContendedReceipt(contendedReplace);
    if (contendedReplace !== undefined && stagedFacts !== undefined && contendedReceipt !== undefined) {
      recovery = { policy: contendedReplace, receipt: contendedReceipt, staged: stagedFacts, attempted: false };
    }
    if (publication === "exclusive") {
      // Atomic exclusive publication: the fully fsynced staged content becomes
      // visible at the final path in one step, or not at all.
      await link(temporary, path);
      // link() is the commit point. Do not report failure after the final claim
      // exists, and always continue to the directory fsync.
      await runStage("after_rename", path, hooks, "afterRename").catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      ownsTemp = false;
    } else {
      await replaceStaged(temporary, path, recovery);
      ownsTemp = false;
      await runStage("after_rename", path, hooks, "afterRename");
    }
  } catch (error) {
    if (file) await file.close().catch(() => undefined);
    // The temp file must never outlive a failed write; the previous target
    // contents are untouched because the commit has not happened yet (or, for
    // the replace writer, the hook fired after an already-completed rename, in
    // which case the temp path no longer exists). After an attempted but
    // unverified recovery this call's staged name may already have been
    // consumed and reused: it is then unlinked only while a fresh open handle
    // still proves the creation-handle identity, and a substituted path is
    // left in place.
    if (ownsTemp) {
      if (recovery !== undefined && recovery.attempted) {
        await unlinkStagedIfStillOurs(temporary, recovery.staged.identity);
      } else {
        await unlink(temporary).catch(() => undefined);
      }
    }
    throw error;
  }
  await syncDirectoryBestEffort(dirname(path), {
    beforeSync: () => runStage("before_dir_sync", path, hooks, "beforeDirSync"),
  });
}
