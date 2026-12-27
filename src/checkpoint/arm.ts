/**
 * #233: checkpoint arm orchestration (extracted from git-checkpoint.ts).
 * Arms the durable baseline: window-id gate, pin CAS before capture, the
 * read-only capture-consistency window, untracked capture, dual audit, and
 * durable publication of the record plus compact descriptor.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { GitCheckpointError, SettledGitIndexCorruption, isCaptureDeadlineExpired, isCleanupUnconfirmed, messageOf, resultFromError, throwIfAborted, truncateDetail, type GitCheckpointResult } from "./errors";
import { GIT_CHECKPOINT_DESCRIPTOR_FORMAT, GIT_CHECKPOINT_RECORD_FORMAT, OID_RE_40, OID_RE_64, SCRATCH_SUBDIR, checkpointRefForWindow, encodeGitCheckpointRecord, isSafeWindowId, type GitCheckpointArmStats, type GitCheckpointDescriptor, type GitCheckpointObjectFormat, type GitCheckpointRecord, type GitCheckpointUntrackedEntry } from "./record";
import { DEFAULT_MAX_PATCH_BYTES, DEFAULT_MAX_UNTRACKED_BYTES, DEFAULT_TIMEOUT_MS, ZERO_OID_SHA1, ZERO_OID_SHA256, runGit, runGitWithInput, type GitRunOutput, type GitRunSpec } from "./run-git";
import { assertAuditProofStable, auditRepository, resolveRepo, runAfterInitialAuditHook, type ResolvedRepo } from "./audit";
import { acquireWindowPinLock, cleanupAfterFailedArm, createPinIfMissing, reconcileCancelledPin } from "./pin";
import { UnrepresentableGitUntrackedPath, captureDiff, captureUntrackedEntry, listUntrackedPaths, snapshotIndexTree } from "./capture";
import { publishRecordDurable, syncAncestorChain, syncLooseGitObject } from "./durability";
import type { GitCheckpointOptions } from "./types";

// ── Arm ──────────────────────────────────────────────────────────────────────

const SYNTHETIC_BASE_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "pi-review-gate",
  GIT_AUTHOR_EMAIL: "checkpoint@pi-review-gate.invalid",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_NAME: "pi-review-gate",
  GIT_COMMITTER_EMAIL: "checkpoint@pi-review-gate.invalid",
  GIT_COMMITTER_DATE: "@0 +0000",
};
const DURABLE_OBJECT_CONFIG = ["-c", "core.fsync=loose-object", "-c", "core.fsyncMethod=fsync"] as const;

/** Windows cannot fsync a read-only object handle, so object writes must be flushed by Git. */
async function assertWindowsGitObjectFsync(gitPath: string, root: string, spec: GitRunSpec): Promise<void> {
  if (process.platform !== "win32") return;
  const versionOut = await runGit(gitPath, root, ["version"], spec);
  const versionText = versionOut.stdout.toString("utf8").trim();
  const match = /^git version (\d+)\.(\d+)\.(\d+)(?:\D.*)?$/.exec(versionText);
  if (versionOut.code !== 0 || versionOut.stderr.trim() !== "" || !match) {
    throw new GitCheckpointError(`cannot verify Git loose-object fsync support: ${versionOut.stderr || versionText || `exit ${versionOut.code}`}`, "git_failed");
  }
  const [, majorText, minorText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major < 2 || (major === 2 && minor < 36)) {
    throw new GitCheckpointError("Git 2.36.0 or newer is required to durably create synthetic checkpoint objects on Windows", "git_failed");
  }
}

/** Only a valid symbolic HEAD whose valid target ref is definitely absent is unborn. */
async function isVerifiedUnbornHead(gitPath: string, root: string, spec: GitRunSpec): Promise<boolean> {
  const symbolic = await runGit(gitPath, root, ["symbolic-ref", "--quiet", "HEAD"], spec);
  if (symbolic.code !== 0 || symbolic.stderr.trim() !== "") return false;
  const symbolicText = symbolic.stdout.toString("utf8");
  const headRef = symbolicText.endsWith("\n") ? symbolicText.slice(0, -1) : symbolicText;
  if (!headRef || headRef.includes("\n") || symbolicText !== `${headRef}\n`) return false;

  const validRef = await runGit(gitPath, root, ["check-ref-format", headRef], spec);
  if (validRef.code !== 0 || validRef.stderr.trim() !== "") return false;

  const target = await runGit(gitPath, root, ["show-ref", "--verify", "--quiet", headRef], spec);
  return target.code === 1 && target.stderr.trim() === "";
}

/**
 * Make a parentless empty-tree commit without touching HEAD, branch refs, or
 * the live index. Its fixed reserved identity prevents user identity/config
 * from entering the object; the per-arm message makes the commit unique so
 * its loose object can be synced before the checkpoint pin is published.
 */
async function createSyntheticEmptyBaseline(
  gitPath: string,
  repo: ResolvedRepo,
  armId: string,
  spec: GitRunSpec,
): Promise<{ base: string; objectFormat: GitCheckpointObjectFormat }> {
  await assertWindowsGitObjectFsync(gitPath, repo.root, spec);
  const fileSyncByGit = process.platform === "win32";
  const objectsPathOut = await runGit(gitPath, repo.root, ["rev-parse", "--git-path", "objects"], spec);
  if (objectsPathOut.code !== 0 || objectsPathOut.stderr.trim() !== "") {
    throw new GitCheckpointError(`cannot locate Git object storage: ${objectsPathOut.stderr || `exit ${objectsPathOut.code}`}`, "git_failed");
  }
  const objectsPathText = objectsPathOut.stdout.toString("utf8").trim();
  if (!objectsPathText || objectsPathText.includes("\n")) throw new GitCheckpointError("Git returned an invalid object directory", "git_failed");
  const objectsDir = await realpath(resolve(repo.root, objectsPathText));

  const treeOut = await runGitWithInput(
    gitPath,
    repo.root,
    [...DURABLE_OBJECT_CONFIG, "hash-object", "-w", "-t", "tree", "--stdin"],
    Buffer.alloc(0),
    spec,
    {},
  );
  if (treeOut.code !== 0 || treeOut.stderr.trim() !== "") {
    throw new GitCheckpointError(`cannot create the empty baseline tree: ${treeOut.stderr || `exit ${treeOut.code}`}`, "git_failed");
  }
  const emptyTree = treeOut.stdout.toString("ascii").trim();
  const objectFormat: GitCheckpointObjectFormat = emptyTree.length === 40 ? "sha1" : emptyTree.length === 64 ? "sha256" : (() => {
    throw new GitCheckpointError(`unexpected empty-tree object id length: ${emptyTree.length}`, "git_failed");
  })();
  if (!(objectFormat === "sha1" ? OID_RE_40 : OID_RE_64).test(emptyTree)) {
    throw new GitCheckpointError("Git returned an invalid empty-tree object id", "git_failed");
  }
  await syncLooseGitObject(objectsDir, emptyTree, false, fileSyncByGit);
  const treeCheck = await runGit(gitPath, repo.root, ["cat-file", "-e", `${emptyTree}^{tree}`], spec);
  if (treeCheck.code !== 0 || treeCheck.stderr.trim() !== "") {
    throw new GitCheckpointError(`empty baseline tree is unavailable: ${treeCheck.stderr || `exit ${treeCheck.code}`}`, "git_failed");
  }

  const commitOut = await runGit(gitPath, repo.root, [
    ...DURABLE_OBJECT_CONFIG,
    "commit-tree", emptyTree, "-m", `pi-review-gate empty baseline ${armId}`,
  ], {
    ...spec,
    extraEnv: { ...spec.extraEnv, ...SYNTHETIC_BASE_ENV },
  });
  if (commitOut.code !== 0 || commitOut.stderr.trim() !== "") {
    throw new GitCheckpointError(`cannot create the synthetic empty baseline commit: ${commitOut.stderr || `exit ${commitOut.code}`}`, "git_failed");
  }
  const base = commitOut.stdout.toString("ascii").trim();
  if (!(objectFormat === "sha1" ? OID_RE_40 : OID_RE_64).test(base)) {
    throw new GitCheckpointError("Git returned an invalid synthetic baseline commit id", "git_failed");
  }
  await syncLooseGitObject(objectsDir, base, true, fileSyncByGit);
  return { base, objectFormat };
}

function isCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && !isCaptureDeadlineExpired(signal);
}

/**
 * Map a failed arm to its fail-closed result.
 *
 * A cancellation is an expected lifecycle outcome ONLY when this arm's own
 * pin and scratch removal were positively confirmed. With unconfirmed owned
 * cleanup the result is reported as `cleanup_unconfirmed`, so a caller can
 * never treat a leaked pin or scratch directory as an ordinary cancel.
 */
function armFailureResult(error: unknown, cleanupConfirmed: boolean, signal: AbortSignal | undefined): GitCheckpointResult<never> {
  const result = resultFromError(error);
  if (result.status !== "failed") return result;
  const { evidenceCaptureFailure, ...blocked } = result;
  if (result.reason === "aborted" && !cleanupConfirmed) {
    return {
      status: "failed",
      reason: "cleanup_unconfirmed",
      detail: `${blocked.detail ?? "arm cancelled"}; owned checkpoint pin or scratch cleanup was not confirmed after the cancellation`,
    };
  }
  if (!cleanupConfirmed) return blocked;
  if (evidenceCaptureFailure || result.reason === "patch_too_large" || result.reason === "untracked_too_large") {
    return { ...blocked, evidenceCaptureFailure: true };
  }
  // #803 settlement-only provenance, never initial-capture eligibility: an
  // race or format refusal detected from settled reads, with this
  // generation's pin and scratch removal positively confirmed. A failure that
  // raced this arm's own cancellation never carries it; one that raced only a
  // capture deadline does. A record publication
  // failure stays unmarked: the shared durable publisher cannot distinguish a
  // write failure from an unconfirmed handle close or temp-file removal.
  if (result.reason === "aborted" || isCancelled(signal)) return blocked;
  if (result.reason === "capture_inconsistent" || result.reason === "untracked_capture_race"
    || result.reason === "unsupported_untracked_entry"
    || error instanceof UnrepresentableGitUntrackedPath
    || error instanceof SettledGitIndexCorruption) {
    return { ...blocked, evidenceUnavailableStage: "capture_integrity" };
  }
  return blocked;
}

export interface GitCheckpointArmOutcome {
  record: GitCheckpointRecord;
  /**
   * Encoded durable record — already published atomically in this arm's
   * owned scratch directory; kept for callers that persist it themselves.
   * compare verifies the pin's generation proof against this record's armId
   * before acting on it, so a persisted record can never be applied
   * over a newer same-base arm; the descriptor remains the compact artifact
   * for fresh-process reloads.
   */
  encoded: string;
  /**
   * Compact descriptor of this arm generation — the only thing a sidecar
   * must store. `loadGitCheckpoint(root, descriptor)` reloads and verifies
   * the full record from it in a fresh process.
   */
  descriptor: GitCheckpointDescriptor;
  stats: GitCheckpointArmStats;
}

/**
 * Arm a durable Git-backed baseline for `root`. See module docs for the
 * record layout and fail-closed contract. The pin ref is created with a
 * compare-and-set expecting it to be missing, so an existing same-id
 * checkpoint is never overwritten: a duplicate arm fails with
 * `pin_ref_exists` before any scratch or capture work begins. Before
 * publishing, the two captured patches are verified read-only to describe one
 * consistent (index, worktree) pair (see module docs); an interleaved index
 * or tracked-worktree change fails with `capture_inconsistent`. On failure
 * only this arm's own pin — conditionally, and only while THIS generation
 * still owns it per the pin reflog — and its own scratch subdirectory are
 * removed, so a failed arm never destroys another same-id checkpoint's state.
 */
export async function armGitCheckpoint(
  root: string,
  windowId: string,
  options: GitCheckpointOptions = {},
): Promise<GitCheckpointResult<GitCheckpointArmOutcome>> {
  try {
    if (!isSafeWindowId(windowId)) {
      throw new GitCheckpointError(`unsafe checkpoint window id ${JSON.stringify(windowId)}`, "unsafe_window_id");
    }
    const gitPath = options.gitPath ?? "git";
    const spec: GitRunSpec = {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBytes: 1024 * 1024,
      signal: options.signal,
    };

    const resolved = await resolveRepo(gitPath, root, spec);
    if (resolved.status !== "ok") return resolved;
    const repo = resolved.value;
    throwIfAborted(spec.signal);

    // Canonical repository identity for the descriptor (real path: tmp dirs
    // may sit behind symlinks). Fail closed before any pin/scratch work.
    let gitDirReal: string;
    try {
      gitDirReal = await realpath(repo.gitDir);
    } catch (error) {
      return resultFromError(error);
    }

    const audit = await auditRepository(gitPath, repo.root, spec);
    // The initial audit runs before allocating a pin or scratch record.
    if (audit.status === "unsupported") return { ...audit, settledCaptureAuditRefusal: true };
    if (audit.status !== "ok") return audit;
    const initialAuditProof = audit.value;
    // Freeze the probed EOL semantics for every capture command below.
    spec.frozenAutocrlf = audit.value.effectiveAutocrlf;
    await runAfterInitialAuditHook(options);
    throwIfAborted(spec.signal);

    let headOut: GitRunOutput;
    try {
      headOut = await runGit(gitPath, repo.root, ["rev-parse", "--verify", "HEAD^{commit}"], spec);
    } catch (error) {
      return resultFromError(error);
    }
    const armId = randomBytes(8).toString("hex");
    let base: string;
    let objectFormat: GitCheckpointObjectFormat;
    if (headOut.code === 0) {
      base = headOut.stdout.toString("utf8").trim();
      const detectedFormat = base.length === 40 ? "sha1" : base.length === 64 ? "sha256" : undefined;
      if (detectedFormat === undefined || !(detectedFormat === "sha1" ? OID_RE_40 : OID_RE_64).test(base)) {
        return { status: "failed", reason: "git_failed", detail: `unexpected commit id for HEAD: ${truncateDetail(base)}` };
      }
      objectFormat = detectedFormat;
    } else {
      let isUnborn = false;
      try {
        isUnborn = await isVerifiedUnbornHead(gitPath, repo.root, spec);
      } catch (error) {
        return resultFromError(error);
      }
      if (!isUnborn) {
        return {
          status: "failed",
          reason: "git_failed",
          detail: truncateDetail(headOut.stderr || "HEAD does not name a commit and is not a verified unborn symbolic ref"),
        };
      }
      try {
        const synthetic = await createSyntheticEmptyBaseline(gitPath, repo, armId, spec);
        base = synthetic.base;
        objectFormat = synthetic.objectFormat;
      } catch (error) {
        return resultFromError(error);
      }
    }

    // Pin the base commit in an owned ref BEFORE capturing anything, so the
    // baseline is GC-safe from this point on. The create is a compare-and-set
    // expecting the ref to be MISSING (zero OID for the repository's object
    // format): an existing same-id checkpoint is never overwritten, and the
    // refusal happens before any scratch or capture work begins. The update
    // is reflog-annotated with this arm's generation nonce so release can
    // later prove which generation owns the pin (see release docs).
    const ref = checkpointRefForWindow(windowId);
    const zeroOid = objectFormat === "sha1" ? ZERO_OID_SHA1 : ZERO_OID_SHA256;
    // Serialize ref creation against release's generation proof, deletion,
    // and scratch cleanup. Git's base-only CAS cannot distinguish same-base
    // generations once the old ref has been deleted.
    const unlockPin = await acquireWindowPinLock(repo.gitDir, windowId, spec, options.faultHooks?.onPinLockContended);
    let pinCreated: GitCheckpointResult<"created">;
    try {
      pinCreated = await createPinIfMissing(gitPath, repo.root, ref, base, zeroOid, armId, spec);
    } finally {
      await unlockPin();
    }
    if (pinCreated.status !== "ok") {
      // A cancelled update-ref can have published this generation's pin before
      // the runner observed close. Reconcile after releasing the creation lock:
      // confirm the ref is absent, remove only our generation-proofed pin, or
      // preserve another generation. Unconfirmed reconciliation is a real
      // cleanup failure, never an expected cancellation.
      if (pinCreated.status === "failed" && pinCreated.reason === "aborted") {
        const reconciled = await reconcileCancelledPin(gitPath, repo, windowId, base, armId, spec);
        if (!reconciled) {
          return {
            status: "failed",
            reason: "cleanup_unconfirmed",
            detail: `${pinCreated.detail ?? "checkpoint pin creation was aborted"}; owned checkpoint pin absence or removal was not confirmed after the cancellation`,
          };
        }
      }
      return pinCreated;
    }

    // Owned scratch for this arm: a per-arm subdirectory inside the shared
    // window dir, so a failed arm removes exactly what it created and can
    // never destroy another same-id arm's files. Created before any capture
    // so partial work is always inside the owned dir. The nonce names the
    // directory and doubles as the arm's generation identity (descriptor
    // `armId`, pin reflog entry).
    const scratchDir = join(repo.gitDir, SCRATCH_SUBDIR, windowId, `arm-${armId}`);
    // #1320: a Git child that may still be live can be using this arm's scratch,
    // so its pin and scratch are kept and the result says so.
    const settleFailedArm = async (error: unknown): Promise<{ result: GitCheckpointResult<never>; cleanupConfirmed: boolean }> => {
      const kept = (detail: string): { result: GitCheckpointResult<never>; cleanupConfirmed: boolean } => ({
        result: { status: "failed", reason: "cleanup_unconfirmed", detail: truncateDetail(`${detail}; checkpoint pin and scratch were left untouched`) },
        cleanupConfirmed: false,
      });
      if (isCleanupUnconfirmed(error)) return kept(error.message);
      try {
        const cleanupConfirmed = await cleanupAfterFailedArm(gitPath, repo, windowId, base, armId, scratchDir, spec);
        return { result: armFailureResult(error, cleanupConfirmed, spec.signal), cleanupConfirmed };
      } catch (cleanupError) {
        if (!isCleanupUnconfirmed(cleanupError)) throw cleanupError;
        return kept(`${cleanupError.message}; it was cleaning up after: ${messageOf(error)}`);
      }
    };
    try {
      await mkdir(scratchDir, { recursive: true });
      // Make the newly created directory entries durable in their parents
      // (window dir, checkpoints dir, git dir) so a power loss cannot leave
      // the record path half-materialized; publishRecordDurable then fsyncs
      // the arm dir itself around the rename.
      await syncAncestorChain(scratchDir, repo.gitDir);
    } catch (error) {
      return (await settleFailedArm(error)).result;
    }

    const maxPatchBytes = options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
    let stagedPatch: Buffer;
    let unstagedPatch: Buffer;
    try {
      // Consistency verification (read-only, fail-closed). The two patches
      // must describe ONE consistent (index, worktree) pair. Without this
      // check a `git add` or tracked edit landing between the two diffs can
      // yield two empty patches that replay as a clean base although an old
      // edit existed throughout. Exact checks:
      //   1. Index stability — the tree id of a snapshot copy of the live
      //      index (`git write-tree` against an alternate index file in this
      //      arm's scratch; the live index is never written) is identical
      //      before and after both patch captures. The tree id is a content
      //      hash of every index entry, so equality proves the entries were
      //      equal.
      //   2. Tracked-worktree stability — a full binary `git diff` (index →
      //      worktree) taken BEFORE the staged capture must be byte-identical
      //      to the captured unstaged patch; with check 1 holding, any
      //      tracked worktree change in the window changes that output.
      // Residual limit (documented): a change that lands and fully reverts
      // inside the capture window is undetectable by sampling, like any
      // snapshot. Changes landing after the unstaged capture are outside the
      // verified window; untracked entries carry their own pre/post stat
      // identity checks below.
      const indexTreeBefore = await snapshotIndexTree(gitPath, repo, join(scratchDir, "index-pre"), spec);
      const preUnstagedDiff = await captureDiff(gitPath, repo.root, [], spec, maxPatchBytes, {
        repo,
        copyPath: join(scratchDir, "index-pre-diff"),
      });
      stagedPatch = await captureDiff(gitPath, repo.root, ["--cached", base], spec, maxPatchBytes, {
        repo,
        copyPath: join(scratchDir, "index-staged-diff"),
      });
      throwIfAborted(spec.signal);
      // Deterministic fault seam between the two patch captures (tests only).
      try {
        await options.faultHooks?.betweenPatchCaptures?.();
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          throw new GitCheckpointError(`capture consistency hook failed: ${messageOf(error)}`, "git_failed");
        }
        throw error;
      }
      unstagedPatch = await captureDiff(gitPath, repo.root, [], spec, maxPatchBytes, {
        repo,
        copyPath: join(scratchDir, "index-unstaged-diff"),
      });
      const indexTreeAfter = await snapshotIndexTree(gitPath, repo, join(scratchDir, "index-post"), spec);
      if (indexTreeBefore !== indexTreeAfter) {
        throw new GitCheckpointError(
          `live index changed during checkpoint capture (tree ${indexTreeBefore} → ${indexTreeAfter}); the staged and unstaged patches would describe different indexes`,
          "capture_inconsistent",
        );
      }
      if (!preUnstagedDiff.equals(unstagedPatch)) {
        throw new GitCheckpointError(
          "tracked worktree changed during checkpoint capture; the captured patches would not describe one consistent state",
          "capture_inconsistent",
        );
      }
    } catch (error) {
      return (await settleFailedArm(error)).result;
    }

    let untracked: GitCheckpointUntrackedEntry[];
    try {
      const paths = await listUntrackedPaths(gitPath, repo.root, spec);
      await options.faultHooks?.afterUntrackedList?.();
      untracked = [];
      const maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
      let totalBytes = 0;
      for (const path of paths) {
        throwIfAborted(spec.signal);
        // #462: pass the remaining aggregate budget so an entry that cannot
        // fit is refused as untracked_too_large from its opened size, before
        // its buffer is allocated or any of its bytes are read.
        const entry = await captureUntrackedEntry(
          repo.root,
          path,
          options.faultHooks?.beforeUntrackedRead,
          maxUntrackedBytes - totalBytes,
          spec.signal,
        );
        if (entry.kind === "file" && entry.contentB64 !== undefined) {
          totalBytes += Buffer.byteLength(entry.contentB64, "base64");
          if (totalBytes > maxUntrackedBytes) {
            throw new GitCheckpointError("captured untracked bytes exceeded the cap", "untracked_too_large");
          }
        }
        untracked.push(entry);
        throwIfAborted(spec.signal);
      }
    } catch (error) {
      return (await settleFailedArm(error)).result;
    }

    let finalAudit: Awaited<ReturnType<typeof auditRepository>> | undefined;
    try {
      finalAudit = await auditRepository(gitPath, repo.root, spec);
      assertAuditProofStable(initialAuditProof, finalAudit);
    } catch (error) {
      const { result, cleanupConfirmed } = await settleFailedArm(error);
      if (cleanupConfirmed && !isCancelled(spec.signal)) {
        if (finalAudit?.status === "unsupported" && result.status === "unsupported") {
          return { ...result, settledCaptureAuditRefusal: true };
        }
        if (finalAudit?.status === "failed" && finalAudit.evidenceUnavailableStage === "capture_integrity"
          && result.status === "failed") return { ...result, evidenceUnavailableStage: "capture_integrity" };
      }
      return result;
    }

    const record: GitCheckpointRecord = {
      format: GIT_CHECKPOINT_RECORD_FORMAT,
      armId,
      base,
      ref,
      objectFormat,
      stagedPatchB64: stagedPatch.toString("base64"),
      unstagedPatchB64: unstagedPatch.toString("base64"),
      untracked,
    };
    const encoded = encodeGitCheckpointRecord(record);
    try {
      throwIfAborted(spec.signal);
      // Atomic durable publication: temp file in this arm's owned scratch
      // dir, file fsync, rename over record.json, directory fsync. A crash
      // at any point leaves either no record or the complete one — never a
      // torn file that load could trust.
      await publishRecordDurable(scratchDir, encoded, spec.signal);
    } catch (error) {
      return (await settleFailedArm(error)).result;
    }

    // Compact descriptor: identity + integrity only, never record content.
    // This is the only thing a sidecar must persist; loadGitCheckpoint
    // reloads the full record from the owned scratch and verifies it.
    const descriptor: GitCheckpointDescriptor = {
      format: GIT_CHECKPOINT_DESCRIPTOR_FORMAT,
      windowId,
      armId,
      gitDir: gitDirReal,
      base,
      ref,
      objectFormat,
      digest: createHash("sha256").update(encoded, "utf8").digest("hex"),
    };

    const stats: GitCheckpointArmStats = {
      baseCommit: base,
      stagedPatchBytes: stagedPatch.length,
      unstagedPatchBytes: unstagedPatch.length,
      untrackedFileCount: untracked.length,
      untrackedRawBytes: untracked.reduce((sum, e) => sum + (e.kind === "file" ? e.size : 0), 0),
      recordBytes: Buffer.byteLength(encoded, "utf8"),
    };
    return { status: "ok", value: { record, encoded, descriptor, stats } };
  } catch (error) {
    return resultFromError(error);
  }
}
