/**
 * #233: checkpoint pin ownership and verification (extracted from
 * git-checkpoint.ts). Zero-OID compare-and-set pin creation, the interprocess
 * per-window lock, generation-proof-gated failed-arm cleanup, and the
 * read-only pin/generation verifications that load/compare/release apply
 * before acting on a record.
 */

import { mkdir, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { GitCheckpointError, fsCodeOf, isCleanupUnconfirmed, resultFromError, throwIfAborted, truncateDetail, type GitCheckpointResult } from "./errors";
import { checkpointRefForWindow, type GitCheckpointRecord } from "./record";
import { DEFAULT_TIMEOUT_MS, runGit, runGitWithInput, type GitRunOutput, type GitRunSpec } from "./run-git";
import type { ResolvedRepo } from "./audit";
import type { GitCheckpointOptions } from "./types";

/** Bounded retries when a pin create loses to a concurrent ref lock. */
const PIN_CREATE_ATTEMPTS = 4;
const PIN_SETTLE_MS = 25;

/** Reflog subject that marks which arm generation owns a pin. */
export function pinGenerationMessage(armId: string): string {
  return `prg-git-checkpoint arm-${armId}`;
}

/**
 * Create the owned pin ref only if it does not exist yet: a compare-and-set
 * against the zero OID for the repository's object format. An existing
 * same-id pin is reported as an explicit `pin_ref_exists` failure — never
 * overwritten. A CAS that loses to a concurrent ref lock (ref still absent)
 * is retried a bounded number of times before failing closed. The update is
 * reflog-annotated with the arm generation nonce: the entry lands in the
 * same atomic unit as the ref write, so "the pin exists at this base" and
 * "this generation owns it" can never disagree.
 */
export async function createPinIfMissing(
  gitPath: string,
  root: string,
  ref: string,
  base: string,
  zeroOid: string,
  armId: string,
  spec: GitRunSpec,
): Promise<GitCheckpointResult<"created">> {
  let lastErrorDetail = "";
  for (let attempt = 0; attempt < PIN_CREATE_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleepMs(PIN_SETTLE_MS);
    let pinOut: GitRunOutput;
    try {
      pinOut = await runGit(gitPath, root, ["update-ref", "--no-deref", "-m", pinGenerationMessage(armId), ref, base, zeroOid], spec);
    } catch (error) {
      return resultFromError(error);
    }
    if (pinOut.code === 0) return { status: "ok", value: "created" };
    // The CAS lost. Probe the ref: if it now names an object, another
    // same-id checkpoint owns the window and this arm must fail without
    // touching anything; if it is still absent, the failure was transient
    // (e.g. a concurrent ref lock) and one more attempt is safe.
    let probeOut: GitRunOutput;
    try {
      probeOut = await runGit(gitPath, root, ["rev-parse", "--verify", "--quiet", ref], spec);
    } catch (error) {
      return resultFromError(error);
    }
    if (probeOut.code === 0) {
      const existing = probeOut.stdout.toString("utf8").trim();
      return {
        status: "failed",
        reason: "pin_ref_exists",
        detail: truncateDetail(`checkpoint pin ${ref} already exists at ${existing}; refusing to overwrite an existing same-id checkpoint`),
      };
    }
    lastErrorDetail = pinOut.stderr || `update-ref exit ${pinOut.code}`;
  }
  return { status: "failed", reason: "git_failed", detail: truncateDetail(lastErrorDetail) };
}

/**
 * Interprocess window mutex. The lock lives OUTSIDE window scratch so a
 * release cannot remove it while held. Never steal an abandoned lock: a
 * timed-out contender fails closed; an operator may remove the lock after
 * establishing that no checkpoint process still holds it.
 */
export async function acquireWindowPinLock(
  gitDir: string, windowId: string, spec: GitRunSpec,
  onContended?: () => void | Promise<void>,
): Promise<() => Promise<void>> {
  const locksDir = join(gitDir, "pi-review-gate", "checkpoint-pin-locks");
  const lockDir = join(locksDir, windowId);
  await mkdir(locksDir, { recursive: true });
  const deadline = Date.now() + spec.timeoutMs;
  while (true) {
    throwIfAborted(spec.signal);
    try {
      await mkdir(lockDir);
      return async () => { await rmdir(lockDir); };
    } catch (error) {
      if (fsCodeOf(error) !== "EEXIST") throw error;
      await onContended?.();
      if (Date.now() >= deadline) {
        throw new GitCheckpointError(`checkpoint pin lock for ${windowId} is held or abandoned; refusing to mutate the pin`, "git_failed");
      }
      await sleepMs(PIN_SETTLE_MS);
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * Remove exactly what THIS arm created after a failure. The pin ref is
 * deleted only while THIS arm's generation still owns it — the base-only CAS
 * alone would also match a NEWER generation that recreated the same pin at
 * the same commit while this arm was in flight (concurrent release + re-arm,
 * or documented operator recovery), and deleting that would strip GC
 * protection from a live checkpoint. When the reflog proof is missing or
 * names another arm, the ref is left in place (bounded manual recovery
 * applies) and only this arm's own scratch subdirectory is removed; the
 * shared window scratch directory goes away only when empty (rmdir), so a
 * concurrent same-id arm's files are never destroyed.
 *
 * Rejects with `cleanup_unconfirmed`, removing nothing more, when one of its own
 * Git children may still be live.
 */
export async function cleanupAfterFailedArm(
  gitPath: string,
  repo: ResolvedRepo,
  windowId: string,
  base: string,
  armId: string,
  armScratchDir: string,
  spec: GitRunSpec,
  // Published composites also require record proof while the pin lock is held.
  verifyPublishedOwner?: () => Promise<boolean>,
): Promise<boolean> {
  // Cleanup must run even when the caller's signal is already aborted,
  // otherwise a canceled arm leaks the owned pin ref (and its objects).
  const cleanupSpec: GitRunSpec = { ...spec, signal: undefined };
  // Generation proof first: the pin's LATEST reflog entry must name THIS
  // arm. The entry was written atomically with this arm's pin create, so a
  // mismatch means someone else now owns the ref — leave it alone.
  // A cleanup racing another release/re-arm must hold the SAME interprocess
  // lock. If the lock cannot be obtained, leave the pin in place: no proof
  // can authorize deleting it later outside this critical section.
  let unlockPin: (() => Promise<void>) | undefined;
  let pinRemoved = false;
  let scratchRemoved = false;
  try {
    unlockPin = await acquireWindowPinLock(repo.gitDir, windowId, cleanupSpec);
    let genOut: GitRunOutput | undefined;
    try {
      genOut = await runGit(gitPath, repo.root, ["log", "-g", "-1", "--format=%gs", checkpointRefForWindow(windowId)], cleanupSpec);
    } catch (error) {
      if (isCleanupUnconfirmed(error)) throw error;
      /* best effort — no proof, so no delete */
    }
    const ownsPin = genOut !== undefined && genOut.code === 0 && genOut.stdout.toString("utf8").trim() === pinGenerationMessage(armId);
    // For a published composite, a refused record proof is as disqualifying as
    // a lost pin: nothing under this arm path gets removed.
    if (verifyPublishedOwner && (!ownsPin || !(await verifyPublishedOwner()))) return false;
    if (ownsPin) {
      try {
        const removed = await runGit(
          gitPath,
          repo.root,
          ["update-ref", "--no-deref", "-m", "prg-git-checkpoint cleanup", "-d", checkpointRefForWindow(windowId), base],
          cleanupSpec,
        );
        pinRemoved = removed.code === 0 && removed.stderr.trim() === "";
      } catch (error) {
        if (isCleanupUnconfirmed(error)) throw error;
        /* best effort */
      }
    }
    // Keep a published record if its pin deletion could not be confirmed.
    if (verifyPublishedOwner && !pinRemoved) return false;

    try {
      await rm(armScratchDir, { recursive: true, force: true });
      scratchRemoved = true;
    } catch { /* best effort, explicitly unconfirmed to evidence consumers */ }
    // Drop the shared window dir only if empty; never delete other arms.
    try { await rmdir(dirname(armScratchDir)); } catch { /* non-empty */ }
  } catch (error) {
    if (isCleanupUnconfirmed(error)) throw error;
    /* no lock/proof: leave the pin for bounded manual recovery */
  }
  finally { await unlockPin?.(); }
  return pinRemoved && scratchRemoved;
}

/**
 * Reconcile a pin whose creating `update-ref` was cancelled.
 *
 * The runner can observe the child's positive close AFTER the ref write has
 * already landed, so "aborted" at pin creation does not prove that no pin was
 * published. Under the same ownership lock (with the caller's signal stripped
 * from cleanup), this confirms one of:
 * - the ref is absent (nothing was published, or a concurrent release removed it);
 * - the ref currently belongs to another base/generation (preserved, never deleted);
 * - this arm's generation-owned ref was deleted by generation-proof CAS and its
 *   absence was re-observed.
 *
 * False means reconciliation could not be confirmed (lock, probe, proof, delete,
 * or post-delete observation uncertainty), so the caller must keep the result
 * visible as `cleanup_unconfirmed`.
 */
export async function reconcileCancelledPin(
  gitPath: string,
  repo: ResolvedRepo,
  windowId: string,
  base: string,
  armId: string,
  spec: GitRunSpec,
): Promise<boolean> {
  const reconcileSpec: GitRunSpec = { ...spec, signal: undefined };
  const ref = checkpointRefForWindow(windowId);
  let unlockPin: (() => Promise<void>) | undefined;
  let confirmed = false;
  try {
    unlockPin = await acquireWindowPinLock(repo.gitDir, windowId, reconcileSpec);
    let refOut: GitRunOutput;
    try {
      refOut = await runGit(gitPath, repo.root, ["rev-parse", "--verify", "--quiet", ref], reconcileSpec);
    } catch { return false; }
    if (refOut.stderr.trim() !== "") return false;
    if (refOut.code !== 0) {
      // Quiet rev-parse reports a missing ref as exit 1 with no stderr; any
      // other nonzero status is probe uncertainty.
      if (refOut.code !== 1) return false;
      confirmed = true;
    } else {
      const pinned = refOut.stdout.toString("utf8").trim();
      if (pinned.length !== base.length) return false;
      if (pinned !== base) {
        // A different checkpoint currently owns this window ref. Never delete
        // another generation; this arm's pin is not present.
        confirmed = true;
      } else {
        let genOut: GitRunOutput;
        try {
          genOut = await runGit(gitPath, repo.root, ["log", "-g", "-1", "--format=%gs", ref], reconcileSpec);
        } catch { return false; }
        if (genOut.code !== 0 || genOut.stderr.trim() !== "") return false;
        const generation = genOut.stdout.toString("utf8").trim();
        if (generation.length === 0) return false;
        if (generation !== pinGenerationMessage(armId)) {
          // A newer generation replaced this arm; preserve it.
          confirmed = true;
        } else {
          let delOut: GitRunOutput;
          try {
            delOut = await runGit(
              gitPath,
              repo.root,
              ["update-ref", "--no-deref", "-m", "prg-git-checkpoint cancellation cleanup", "-d", ref, base],
              reconcileSpec,
            );
          } catch { return false; }
          if (delOut.code !== 0 || delOut.stderr.trim() !== "") return false;
          let verifyOut: GitRunOutput;
          try {
            verifyOut = await runGit(gitPath, repo.root, ["rev-parse", "--verify", "--quiet", ref], reconcileSpec);
          } catch { return false; }
          confirmed = verifyOut.code === 1 && verifyOut.stderr.trim() === "";
        }
      }
    }
  } catch {
    // Lock/probe uncertainty: leave the pin for bounded manual recovery.
    return false;
  } finally {
    try { await unlockPin?.(); } catch { confirmed = false; }
  }
  return confirmed;
}

// ── Pin verification ─────────────────────────────────────────────────────────

/**
 * Verify that the record's owned pin ref still exists, points exactly at the
 * recorded base commit, and that the base object is present. This is the
 * first gate of compare: a missing or moved pin fails closed with a specific
 * reason instead of reconstructing from an unknown state.
 */
export async function verifyGitCheckpointPin(
  root: string,
  record: GitCheckpointRecord,
  options: GitCheckpointOptions = {},
): Promise<GitCheckpointResult<void>> {
  const gitPath = options.gitPath ?? "git";
  const spec: GitRunSpec = { timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBytes: 1024 * 1024, signal: options.signal };
  try {
    throwIfAborted(spec.signal);
    // One process answers both questions, one line each: "<id> commit", or
    // "<name> missing".
    let out: GitRunOutput;
    try {
      out = await runGitWithInput(gitPath, root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        Buffer.from(`${record.ref}^{commit}\n${record.base}^{commit}\n`), spec, {});
    } catch (error) {
      return resultFromError(error);
    }
    const [pinned, base] = (out.code === 0 ? out.stdout.toString("utf8").split(/\r?\n/u) : [])
      .map((line) => /^([0-9a-f]{40}|[0-9a-f]{64}) commit$/u.exec(line)?.[1]);
    if (pinned === undefined) {
      return { status: "failed", reason: "pin_ref_missing", detail: `owned pin ref ${record.ref} is gone; the baseline commit may have been pruned` };
    }
    if (pinned !== record.base) {
      return { status: "failed", reason: "pin_ref_mismatch", detail: `pin ref ${record.ref} points at ${pinned}, not the recorded base ${record.base}` };
    }
    if (base !== record.base) {
      return { status: "failed", reason: "pin_object_missing", detail: `base commit ${record.base} is missing from the object store` };
    }
    return { status: "ok", value: undefined };
  } catch (error) {
    return resultFromError(error);
  }
}

/**
 * Verify that the checkpoint pin's LATEST reflog entry names exactly the
 * given arm generation — the fail-closed proof that the pin is currently
 * owned by this record's arm, not a newer same-base re-arm. Read-only.
 * Returns a failed result when the proof is missing or mismatched (an
 * expired reflog included), or undefined when it holds.
 */
export async function verifyPinGeneration(
  gitPath: string,
  root: string,
  ref: string,
  armId: string,
  spec: GitRunSpec,
): Promise<GitCheckpointResult<never> | undefined> {
  let genOut: GitRunOutput;
  try {
    genOut = await runGit(gitPath, root, ["log", "-g", "-1", "--format=%gs", ref], spec);
  } catch (error) {
    return resultFromError(error);
  }
  if (genOut.code !== 0 || genOut.stdout.toString("utf8").trim() !== pinGenerationMessage(armId)) {
    return {
      status: "failed",
      reason: "pin_generation_mismatch",
      detail: truncateDetail(`pin ref ${ref} is owned by a different checkpoint generation than arm ${armId}; refusing to act on a stale record`),
    };
  }
  return undefined;
}
