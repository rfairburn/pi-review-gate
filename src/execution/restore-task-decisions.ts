/**
 * What a restore does with one task record it read, decided from that record
 * alone. Nothing here reads a file, runs Git, or changes the task: the
 * controller performs each step, and ./restore-walk accounts for its outcome.
 */
import { isActiveTaskState, isArchivableTaskState, isInPlaceKind, type BackgroundTaskKind, type BackgroundTaskRecord } from "./task-state";

/**
 * #781: the pending instruction an explicit in-place admission carried across a
 * restart, still queued. Such a continuation deliberately has no verified
 * checkpoint — the original admission chose the retained worktree instead — so
 * restore must select the in-place verifier for it, never the strict one.
 */
export function hasQueuedInPlaceContinuation(task: BackgroundTaskRecord): boolean {
  const pending = task.pendingContinuation;
  return pending !== undefined && task.commands.find((command) =>
    command.instructionId === pending.instructionId
    && command.action === "continue" && command.status === "queued")?.inPlace === true;
}

/** How a task's recorded recovery path must be re-authenticated before the task may run. */
export type RestoredTaskCheck =
  /** The record cannot be recovered at all; verifying it would prove nothing. */
  | { readonly action: "refuse"; readonly reason: string }
  | {
    readonly action: "verify";
    /** Use the in-place verifier, with the task's landing gates checked around it. */
    readonly inPlace: boolean;
    readonly requireVerifiedRestartCheckpoint: boolean;
    readonly verifyContinuationAdmission: boolean;
  };

/**
 * #781: a non-settled task that names a durable recovery path must still have
 * that path. A pending continuation is not a fresh task, even if both of its
 * top-level recovery anchors are missing from the record: the dispatcher selects
 * the continuation runner from the pending instruction alone, so a lost anchor
 * must fail closed here instead of letting that runner clear the command.
 * Undefined means the task names nothing to re-authenticate.
 */
export function checkRestoredTask(kind: BackgroundTaskKind, task: BackgroundTaskRecord): RestoredTaskCheck | undefined {
  const recheck = task.restoreRecoveryUnverified === true;
  if ((kind !== "execute" && kind !== "research") || isArchivableTaskState(task.state)) return undefined;
  if (task.waveRoot === undefined && task.bundle === undefined && task.pendingContinuation === undefined && !recheck
    && !(kind === "research" && task.researchResult?.bundle !== undefined)) return undefined;
  // Research has no execute-wave checkpoint policy: its anchors are
  // re-authenticated by the verifier an explicit research continuation runs,
  // because a surviving wave directory alone proves nothing.
  if (kind === "research") {
    return { action: "verify", inPlace: false, requireVerifiedRestartCheckpoint: false, verifyContinuationAdmission: recheck };
  }
  // Canonical recovery refuses a bundle without this ownership anchor, so a task
  // that names one has a failed recovery path, unlike an undispatched task.
  if (task.waveRoot === undefined) return { action: "refuse", reason: "Recovery task has no durable wave ownership anchor." };
  // An admitted in-place continuation has no verified checkpoint, so the strict
  // restart requirement would reject work its own admission approved. A queued
  // one is re-verified in place now; a stopped one is re-verified on restart.
  const admittedInPlace = hasQueuedInPlaceContinuation(task);
  return {
    action: "verify",
    inPlace: admittedInPlace && (task.state === "queued" || recheck),
    requireVerifiedRestartCheckpoint: !admittedInPlace,
    verifyContinuationAdmission: recheck,
  };
}

/**
 * The summary of the pause a refused check requires, or undefined when the task
 * could not be dispatched anyway. Neither a stopped nor a queued task may stay
 * dispatchable on an unverified recovery path; its pending instruction and every
 * reference are preserved.
 */
export function pauseForRefusedCheck(task: BackgroundTaskRecord): string | undefined {
  if (task.state !== "stopped_for_application_exit" && task.state !== "queued") return undefined;
  return "Restart checkpoint verification failed; inspect before any executor is resumed."
    + (task.pendingContinuation !== undefined ? " The pending continuation instruction is preserved." : "");
}

/** What the prior application's exit means for a task, once its recovery path was checked. */
export type RestoredTaskRestart =
  /** An accepted checkpoint has not landed: keep it for a force-merge, without rerunning. */
  | { readonly action: "retain-accepted"; readonly summary: string }
  | {
    readonly action: "continue";
    /**
     * #179: an admitted but undispatched explicit in-place continuation is
     * authoritative. It is tried first, and no system continuation replaces it,
     * whether it is queued again or refused.
     */
    readonly admittedFirst: boolean;
    readonly instructions: string;
    readonly summary: string;
  }
  | { readonly action: "queue"; readonly summary: string }
  | { readonly action: "pause-lost"; readonly summary: string };

const RESUME_IN_WORKSPACE = "Resume after the owning application restarted. Reinspect the selected workspace in place and finish the original task without repeating completed work; writes already performed there were not rolled back.";
const RESUME_IN_WORKTREE = "Resume after the owning application restarted. Reinspect the preserved worktree and finish the original task without repeating completed work.";

/** Undefined leaves the task as it was saved. */
export function restartRestoredTask(kind: BackgroundTaskKind, task: BackgroundTaskRecord): RestoredTaskRestart | undefined {
  if (task.state === "stopped_for_application_exit") {
    if (task.result?.taskResults[0]?.acceptedCommitSha) {
      return { action: "retain-accepted", summary: "Accepted checkpoint retained after restart; inspect and force-merge without rerunning the executor." };
    }
    if (task.bundle) {
      return {
        action: "continue",
        admittedFirst: true,
        instructions: isInPlaceKind(kind) ? RESUME_IN_WORKSPACE : RESUME_IN_WORKTREE,
        summary: "Exact parent conversation restored; durable continuation queued automatically.",
      };
    }
    // #220: a stopped in-place task keeps its executor session and workspace, so
    // its continuation discloses that prior writes were not rolled back.
    if (isInPlaceKind(kind) && task.inplaceResult?.session) {
      return {
        action: "continue",
        admittedFirst: false,
        instructions: RESUME_IN_WORKSPACE,
        summary: "Exact parent conversation restored; in-place continuation queued automatically.",
      };
    }
    if (!task.waveRoot) {
      return { action: "queue", summary: "Exact parent conversation restored; undispatched task queued automatically." };
    }
  }
  if (isActiveTaskState(task.state) && task.state !== "queued") {
    return { action: "pause-lost", summary: "The prior application ended without a verified clean shutdown; inspect writer ownership before continuing." };
  }
  return undefined;
}
