/**
 * #233: checkpoint error identity and result mapping (extracted from
 * git-checkpoint.ts). Stable reason classifications, the GitCheckpointError
 * identity every operation throws, and the shared helpers that map thrown
 * values to fail-closed results. Imports only the leaf capture-deadline module.
 */

import type { ChildProcess } from "node:child_process";
import { ReviewCaptureTimeoutError, checkReviewCaptureSignal } from "../review-capture-deadline";

// ── Reasons and results ──────────────────────────────────────────────────────

/**
 * Stable repository/state conditions under which the Git checkpoint strategy
 * cannot be soundly applied. Callers may fall back to the existing
 * filesystem snapshot code for these.
 */
export type GitCheckpointUnsupportedReason =
  | "not_a_git_repository"
  | "not_repository_root"
  | "unborn_head"
  | "diff_program_configured"
  | "filter_or_eol_configured"
  | "text_attribute_in_use"
  | "assume_unchanged_entry"
  | "skip_worktree_entry"
  | "unmerged_index_entry"
  | "submodule_tracked";

/** Operational failures. These never imply a usable partial checkpoint. */
export type GitCheckpointFailureReason =
  | "git_failed"
  | "git_warning"
  | "patch_too_large"
  | "untracked_too_large"
  | "unsafe_window_id"
  | "malformed_record"
  | "pin_ref_missing"
  | "pin_ref_mismatch"
  | "pin_ref_exists"
  | "pin_object_missing"
  | "patch_apply_failed"
  | "restore_path_conflict"
  | "untracked_capture_race"
  | "untracked_unreadable"
  | "unsupported_untracked_entry"
  | "capture_inconsistent"
  | "release_owner_required"
  | "release_owner_stale"
  | "malformed_descriptor"
  | "wrong_repository"
  | "checkpoint_data_missing"
  | "checkpoint_record_unreadable"
  | "checkpoint_digest_mismatch"
  | "pin_generation_mismatch"
  | "descriptor_record_mismatch"
  | "unsafe_advance_path"
  | "aborted"
  /**
   * A cancellation whose required owned cleanup could not be positively
   * confirmed (for example the killed child's close event was never observed,
   * or this arm's own pin/scratch removal was unconfirmed). Distinct from
   * `aborted`: an expected lifecycle cancellation may never hide leaked owned
   * state, so callers must keep reporting this as a genuine failure.
   */
  | "cleanup_unconfirmed";

export type GitCheckpointReason = GitCheckpointUnsupportedReason | GitCheckpointFailureReason;

const UNSUPPORTED_REASONS: ReadonlySet<string> = new Set([
  "not_a_git_repository",
  "not_repository_root",
  "unborn_head",
  "diff_program_configured",
  "filter_or_eol_configured",
  "text_attribute_in_use",
  "assume_unchanged_entry",
  "skip_worktree_entry",
  "unmerged_index_entry",
  "submodule_tracked",
]);

/** Error with a stable machine-readable checkpoint reason. */
export class GitCheckpointError extends Error {
  constructor(
    message: string,
    readonly reason: GitCheckpointReason,
    /** Acquisition only; never an identity/revalidation/publication failure. */
    readonly evidenceCaptureFailure?: true,
  ) {
    super(message);
    this.name = "GitCheckpointError";
  }
}

/**
 * #803: settlement-only provenance for a failed review-evidence capture or
 * frozen comparison. Set by the producing operation only after its own owned
 * cleanup was positively confirmed and never for a cancellation. It never
 * widens `evidenceCaptureFailure` (initial/native capture eligibility): only
 * the shared review settlement reads it, and only for its own operation.
 * - `ignore_policy`: the capture could not evaluate the workspace ignore policy.
 * - `capture_integrity`: capture detected a race or could not represent or verify the state.
 * - `record_publication`: the capture's own record could not be published.
 * - `frozen_comparison`: two verified frozen records could not be compared.
 */
export type ReviewEvidenceUnavailableStage = "ignore_policy" | "capture_integrity" | "record_publication" | "frozen_comparison";

/**
 * A refusal derived from the output of a Git command whose close was observed
 * (`runGit`/`runGitWithInput` resolve only on close). Same reason and message
 * as an ordinary `GitCheckpointError`; it only lets the frozen comparison tell
 * a settled refusal apart from a runner rejection (timeout, cap overflow,
 * spawn or kill), which never proves its child settled (#803).
 */
export class SettledGitRefusal extends GitCheckpointError {}

/** A completed capture command explicitly refused a corrupt index. */
export class SettledGitIndexCorruption extends GitCheckpointError {}

/** Discriminated outcome of every public operation (no silent gaps). */
export type GitCheckpointResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported"; reason: GitCheckpointUnsupportedReason; detail?: string;
      repositoryDiscoveryFailure?: "git_config_invalid"; settledCaptureAuditRefusal?: true }
  | { status: "failed"; reason: GitCheckpointFailureReason; detail?: string; evidenceCaptureFailure?: true; evidenceUnavailableStage?: ReviewEvidenceUnavailableStage };

/** An advance's outcome plus the two facts its caller must never have to infer
 * from diagnostic text: WHICH generation the failing check was verifying (our
 * original owner, or the generation the advance itself composed), and whether
 * the advance's own cleanup left something behind. Both are set by the check
 * that produced them. */
export type CheckpointAdvanceResult<R> = R & {
  verification?: "original-owner" | "composite";
  cleanupUnconfirmed?: string;
};

/** Run an advance's own cleanup around an already-failed result, carrying any
 * refusal or throw in a separate field instead of replacing the original
 * failure (or swallowing it). The caller keeps the original result. */
export async function preserveAdvanceFailure<R>(
  result: CheckpointAdvanceResult<R>,
  cleanup: () => Promise<string | undefined>,
): Promise<CheckpointAdvanceResult<R>> {
  let detail: string | undefined;
  try { detail = await cleanup(); }
  catch (error) { detail = messageOf(error); }
  return detail === undefined ? result : { ...result, cleanupUnconfirmed: truncateDetail(detail) };
}

/** Also observes a capture deadline that passed during synchronous work; a
 * signal without a deadline behaves exactly like a plain abort check. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal) return;
  try { checkReviewCaptureSignal(signal); }
  catch { throw abortError(signal); }
}

/** How long a killed Git child may take to confirm that it stopped before its
 * cleanup is reported as unconfirmed instead of as the original interruption. */
export const KILLED_CHILD_SETTLE_MS = 60_000;

/** Killed Git children that have not closed, and whether their caller has stopped waiting. */
const killedChildren = new Map<ChildProcess, { gaveUp: boolean }>();

/** Remember a killed child until it closes, however its caller reports it. */
export function trackKilledChild(child: ChildProcess, gaveUp = false): void {
  const known = killedChildren.get(child);
  if (known) known.gaveUp ||= gaveUp;
  // Without a pid nothing started. One that has exited may already have closed.
  else if (child.pid !== undefined && (gaveUp || (child.exitCode === null && child.signalCode === null))) {
    killedChildren.set(child, { gaveUp });
    child.once("close", () => killedChildren.delete(child));
  }
}

/**
 * Whether no killed Git child can still be using a folder that is about to be
 * deleted. Just after a kill its close is awaited for up to `waitMs`.
 */
export async function killedChildrenClosed(waitMs = 5_000): Promise<boolean> {
  if (waitMs > 0 && killedChildren.size > 0 && ![...killedChildren.values()].some(({ gaveUp }) => gaveUp)) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([...killedChildren.keys()].map((child) => new Promise((resolve) => child.once("close", resolve)))),
      new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
    ]);
    clearTimeout(timer);
  }
  return killedChildren.size === 0;
}

/** The outcome of a killed Git child whose expected event never arrived. The
 * message names the reason because worker results carry only the message. */
export function killedChildUnconfirmed(event: "exit" | "close", child?: ChildProcess): GitCheckpointError {
  if (child) trackKilledChild(child, true);
  return new GitCheckpointError(
    `cleanup_unconfirmed: git was killed but its ${event} event was not observed; the owned process may still be live`,
    "cleanup_unconfirmed",
  );
}

/** Never eligible for fallback or retry, and never hidden behind the timeout or
 * cancellation that killed the child. */
export function isCleanupUnconfirmed(error: unknown): error is GitCheckpointError {
  return error instanceof GitCheckpointError && error.reason === "cleanup_unconfirmed";
}

/** For `.catch`: `value` answers an ordinary failure, but never a Git child that may still be live. */
export function unlessUnconfirmed<T>(value: T): (error: unknown) => T {
  return (error) => {
    if (isCleanupUnconfirmed(error)) throw error;
    return value;
  };
}

/** The same outcome, naming a temporary folder kept because the child may still use it. */
export function withKeptFolder(error: GitCheckpointError, folder: string): GitCheckpointError {
  return new GitCheckpointError(`${error.message}; the temporary folder ${folder} was kept`, error.reason);
}

/**
 * `Promise.all` for operations that own Git children: every one settles before
 * a failure is reported, so none is left running behind it. A child that may
 * still be live is reported ahead of any other failure.
 */
export async function settleAll<T extends readonly unknown[] | []>(operations: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  const settled = await Promise.allSettled(operations);
  const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
  if (failures.length > 0) throw failures.find(isCleanupUnconfirmed) ?? failures[0];
  return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as { -readonly [P in keyof T]: Awaited<T[P]> };
}

/** Our own abort error, or the AbortError a signalled file operation rejects with. */
export function isAbortClassified(error: unknown): boolean {
  return error instanceof GitCheckpointError ? error.reason === "aborted"
    : error instanceof Error && error.name === "AbortError";
}

/** Whether a capture deadline, not a caller's cancellation, stopped this signal. */
export function isCaptureDeadlineExpired(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof ReviewCaptureTimeoutError;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  // An expired deadline and an owner's ordinary Error reason (for example a
  // session shutdown) are cancellations too, abort-classified like any killed
  // Git child, so owned cleanup and `cleanup_unconfirmed` apply to them alike.
  // A deadline owner turns its settled outcome into a timeout failure.
  if (reason instanceof Error) return new GitCheckpointError(reason.message, "aborted");
  const error = new Error("Operation cancelled.");
  error.name = "AbortError";
  return error;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Map any thrown value to a failed result, preserving typed reasons. */
export function resultFromError(error: unknown): GitCheckpointResult<never> {
  if (error instanceof Error && error.name === "AbortError") {
    return { status: "failed", reason: "aborted", detail: truncateDetail(error.message) };
  }
  if (error instanceof GitCheckpointError) {
    const detail = truncateDetail(error.message);
    if (UNSUPPORTED_REASONS.has(error.reason)) {
      return { status: "unsupported", reason: error.reason as GitCheckpointUnsupportedReason, detail };
    }
    return { status: "failed", reason: error.reason as GitCheckpointFailureReason, detail,
      ...(error.evidenceCaptureFailure ? { evidenceCaptureFailure: true as const } : {}),
    };
  }
  return { status: "failed", reason: "git_failed", detail: truncateDetail(messageOf(error)) };
}

export function truncateDetail(detail: string): string {
  return detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
}

export function fsCodeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code as string | undefined : undefined;
}
