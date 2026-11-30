/**
 * #758: read-only classification of a genuine, same-root loss of the Git
 * metadata a Git review checkpoint was armed in.
 *
 * A Git-baselined review window loses its before-state outright when the
 * repository it was armed in disappears: the session workspace root is
 * unchanged and its own `<root>/.git` is simply gone. The normal reload
 * (`loadReviewCheckpoint` → `loadGitCheckpoint` → `resolveRepo`) reports that
 * as `{ status: "unsupported", reason: "not_a_git_repository" }`, and review
 * settlement needs to tell that one case apart from every other use of the same
 * reason. `isLostLocalGitReviewCheckpoint` answers that question and nothing
 * else; every unproven, ambiguous, or cancelled case returns `false` so the
 * caller keeps its existing fail-closed handling.
 *
 * The arm-time binding cannot be recovered from the descriptor: it records only
 * the git dir's real path, which does not prove which workspace was armed (a
 * `--separate-git-dir` or linked worktree can put a git dir at another
 * directory's literal `.git` path), and a pathname cannot tell the armed
 * workspace from a different directory created later at the same path. So the
 * binding is observed once, at the successful unified Git arm, and kept
 * runtime-only in `src/review-checkpoint.ts` — keyed by the exact compact
 * descriptor object, holding only the canonical workspace root and its
 * device/inode. Nothing is persisted, no descriptor or record is copied, and a
 * descriptor reloaded after a restart is simply unknown: the caller then keeps
 * its existing snapshot-failure fallback rather than guessing about the window.
 *
 * What a `true` requires:
 * 1. The caller's actual reload outcome is `{ status: "unsupported",
 *    reason: "not_a_git_repository" }` AND its `detail` is exactly one of Git's
 *    own no-repository reports — the ordinary one, or its exact
 *    filesystem-boundary report, which licenses the strict probe without ever
 *    proving absence by itself. A `failed` outcome, an integrity or identity
 *    reason, an `ok` outcome, or a loss reason whose diagnostic names some other
 *    Git failure is never reinterpreted: the reason tag alone is ambiguous,
 *    because `resolveRepo` reports it for ANY numeric Git failure.
 * 2. No ambient repository/worktree/object-store redirect in this process, and
 *    no cancellation — checked again after the last awaited observation.
 * 3. This exact descriptor object was armed here with a root-local `.git`, and
 *    its recorded git dir is still `join(armedRoot, ".git")`.
 * 4. POSITIVE Git absence at the supplied root, in the strict observation mode
 *    of the capture path's own discovery (no second Git scanner): the probe
 *    exited with Git's no-repository status carrying only Git's no-repository
 *    diagnostic, and no `.git` entry — usable or damaged — exists at the root or
 *    in any ancestor up to the filesystem root, ignoring any configured
 *    discovery ceiling. The reason tag alone is never enough: `resolveRepo`
 *    reports `not_a_git_repository` for ANY numeric Git failure, so an unrelated
 *    Git error, a discoverable repository, a damaged or ambient entry, or an
 *    indeterminate observation (a missing root, unreadable ancestry, a spawn
 *    failure, a timeout or signal, an unexpected status or diagnostic) is
 *    refused.
 * 5. The identical canonical session workspace, and the same directory that was
 *    armed: the discovered canonical root must equal the recorded one, and the
 *    directory now there must have the recorded `dev`/`ino`. A workspace renamed
 *    away and replaced at the same path is a different directory, not a loss.
 * 6. The absence observation is bracketed: the supplied root is re-resolved and
 *    observed no-follow before and after it, the two observations must agree on
 *    canonical path, `dev`/`ino` and the directory's change timestamps, the
 *    direct `.git` entry must still be absent afterwards, and the supplied root
 *    must still resolve to the armed workspace. A `.git` reinstated, a workspace
 *    swapped, or an ancestor symlink retargeted mid-call is refused.
 *
 * Scope guarantees: purely observational. This module reads one directory entry
 * set through the existing discovery path and a few `lstat`s; it never writes,
 * records, publishes, or removes anything, adds no on-disk state and no schema,
 * and never calls the arm/load/restore/compare/release paths. It does not
 * reconstruct or rebuild a record and never bypasses a loader, a review gate,
 * or recovery. `true` means only "this descriptor's root-local Git before-state
 * is gone at this root": the loss is surfaced with the existing evidence notes
 * and UI, and verified file-based capture applies to *subsequent* work only —
 * never as a substitute for the lost interval.
 */

import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { GitCheckpointDescriptor } from "./git-checkpoint";
import { isGitNoRepositoryDiagnostic, locallyArmedGitWorkspace, reviewCheckpointGitAbsence } from "./review-checkpoint";

/** The reload outcome this classification is defined for. `detail` is the
 * loader's own diagnostic, which must be Git's no-repository report. */
export interface ReviewCheckpointTransitionFailure {
  readonly status: string;
  readonly reason?: string;
  readonly detail?: string;
}

/** Whether a reload diagnostic is one Git produced because there is no
 * repository here or above: either the ordinary report, or the exact
 * filesystem-boundary report the loader produces when discovery stops at a
 * mount point. The boundary report is only a REASON TO PROBE: it is never
 * treated as proof of absence, because the strict probe below crosses
 * filesystems and must independently find nothing. */
function isReloadNoRepositoryDiagnostic(detail: string | undefined): boolean {
  if (isGitNoRepositoryDiagnostic(detail)) return true;
  if (detail === undefined) return false;
  // The loader stops at mount boundaries; the strict probe below does not.
  const boundary = /^fatal: not a git repository \(or any parent up to mount point ([^\r\n]+)\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.(?:\r?\n)?$/u.exec(detail);
  return boundary !== null && isAbsolute(boundary[1]!);
}

/** Ambient Git environment that could redirect discovery or object access. */
const AMBIENT_GIT_REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_INDEX_FILE",
] as const;

/** No-follow observation of one supplied workspace path, canonicalized. */
interface WorkspaceObservation {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

async function observeWorkspace(cwd: string): Promise<WorkspaceObservation | undefined> {
  try {
    const absolute = resolve(cwd);
    const link = await lstat(absolute, { bigint: true });
    if (!link.isDirectory()) return undefined;
    // Re-resolving every time is what makes a retargeted ancestor symlink, a
    // renamed-away workspace, or a replacement visible inside one call.
    const path = await realpath(absolute);
    const now = await lstat(path, { bigint: true });
    if (!now.isDirectory() || now.ino === 0n) return undefined;
    return { path, dev: now.dev, ino: now.ino, mtimeNs: now.mtimeNs, ctimeNs: now.ctimeNs };
  } catch {
    return undefined;
  }
}

/** `true` unless the direct `.git` entry is positively absent: present, or
 * unreadable for any other reason, both refuse the classification. */
async function directGitPresent(root: string): Promise<boolean> {
  try { await lstat(join(root, ".git"), { bigint: true }); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/**
 * Classify a Git review checkpoint whose reload reported
 * `not_a_git_repository` as a genuine loss of that workspace's own Git
 * metadata. `true` authorizes no comparison, re-baseline, release, or recovery,
 * and must never be used to substitute current bytes for the lost before-state.
 *
 * @param cwd the session workspace root the reload was called with
 * @param descriptor the exact descriptor object the failed reload used
 * @param failure that reload's own outcome, including its diagnostic
 * @param signal the caller's cancellation, if any
 */
export async function isLostLocalGitReviewCheckpoint(
  cwd: string,
  descriptor: GitCheckpointDescriptor,
  failure: ReviewCheckpointTransitionFailure,
  signal?: AbortSignal,
): Promise<boolean> {
  // Gate 1: an actual not-a-repository reload outcome, with Git's own
  // no-repository or filesystem-boundary diagnostic — never the ambiguous reason
  // tag alone. A boundary diagnostic only licenses the strict probe below.
  if (failure?.status !== "unsupported" || failure.reason !== "not_a_git_repository"
    || !isReloadNoRepositoryDiagnostic(failure.detail)) return false;
  // Gate 2: a cancellation or an ambient redirect proves nothing.
  if (signal?.aborted) return false;
  for (const key of AMBIENT_GIT_REDIRECTS) {
    if ((process.env[key] ?? "") !== "") return false;
  }
  // Gate 3: this exact object must have been armed here, at a root-local `.git`.
  const armed = locallyArmedGitWorkspace(descriptor);
  if (!armed || descriptor.gitDir !== join(armed.root, ".git")) return false;
  // Gate 4/5: open the bracket on the supplied workspace, then require positive
  // Git absence at that same canonical directory.
  const before = await observeWorkspace(cwd);
  if (!before || before.path !== armed.root) return false;
  let absence: Awaited<ReturnType<typeof reviewCheckpointGitAbsence>>;
  try {
    absence = await reviewCheckpointGitAbsence(cwd);
  } catch {
    return false;
  }
  if (signal?.aborted) return false;
  if (absence.kind !== "absent" || absence.root !== armed.root) return false;
  // Gate 6: close the bracket — the direct `.git` must still be absent, and the
  // supplied workspace must still be the same canonical directory observed
  // before the probe, and still the one that was armed.
  if (await directGitPresent(armed.root)) return false;
  const after = await observeWorkspace(cwd);
  if (!after || after.path !== armed.root || after.path !== before.path) return false;
  if (after.dev !== before.dev || after.ino !== before.ino) return false;
  if (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return false;
  if (after.dev !== armed.dev || after.ino !== armed.ino) return false;
  // The cancellation check belongs after the last awaited observation.
  return !signal?.aborted;
}
