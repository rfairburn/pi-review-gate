/**
 * #682: an optional trusted, per-call lifecycle guard that a host admission
 * (never request data) hands to a specific controller operation. The
 * controller evaluates it synchronously at that operation's existing effect
 * boundaries, immediately before each new effect that follows an await, so a
 * caller revoked across an await never enters it. It does NOT cancel or roll
 * back an effect that was already admitted: once a Start group is attached,
 * an Inspect backfill has updated its task, an Interrupt has recorded and
 * delivered its abort, a ForceMerge has entered the source workspace, or a
 * MarkClean has begun committing, that work settles as Pi would leave it.
 *
 * `isCurrent` must be synchronous and side-effect free, and monotonic (once
 * revoked, never current again). Anything other than a returned `true`
 * (false, a throw, a non-boolean) counts as revoked.
 */
export interface ControllerEffectGuard {
  readonly isCurrent: () => boolean;
  /**
   * Optional cancellation notification for the same caller. An aborted signal
   * counts as revoked at every check, and it additionally ends a cancellable
   * wait before an effect is admitted (ForceMerge's source-lease wait). It is
   * never consulted after an effect was admitted; `isCurrent` stays the
   * authority, since loss of authority is not limited to cancellation.
   */
  readonly signal?: AbortSignal;
}

/** #682: fixed refusal when a guarded SubtasksStart caller was revoked before its group was attached. */
export const EFFECT_GUARD_START_REVOKED =
  "The calling session is no longer current; no execution group or tasks were created.";
/** #682: fixed refusal when a guarded SubtasksAdd caller was revoked before its tasks were attached. */
export const EFFECT_GUARD_ADD_REVOKED =
  "The calling session is no longer current; no tasks were added to the execution group.";
/** #682: fixed refusal when a guarded SubtasksInspect caller was revoked before a checkpoint backfill update. */
export const EFFECT_GUARD_INSPECT_REVOKED =
  "The calling session is no longer current; inspection stopped before any further checkpoint backfill was recorded.";
/** #682: fixed refusal when a guarded SubtasksContinue caller was revoked before its continuation was admitted. */
export const EFFECT_GUARD_CONTINUE_REVOKED =
  "The calling session is no longer current; the continuation was not admitted and the task was not queued.";
/** #682: fixed refusal when a guarded SubtasksSteer caller was revoked before its steering was recorded. */
export const EFFECT_GUARD_STEER_REVOKED =
  "The calling session is no longer current; no steering was recorded or sent.";
/** #682: fixed refusal when a guarded SubtasksInterrupt caller was revoked before its command was recorded. */
export const EFFECT_GUARD_INTERRUPT_REVOKED =
  "The calling session is no longer current; no interrupt was recorded or delivered.";
/**
 * #682: fixed refusal when a guarded interrupt_with_merge caller was revoked
 * after its interrupt settled and before the separate merge was requested.
 */
export const EFFECT_GUARD_INTERRUPT_MERGE_REVOKED =
  "The calling session is no longer current; the interrupt settled, but the separate merge was not requested and nothing was merged.";
/** #682: fixed refusal when a guarded SubtasksForceMerge caller was revoked before the merge entered the source workspace. */
export const EFFECT_GUARD_FORCE_MERGE_REVOKED =
  "The calling session is no longer current; the force-merge stopped before entering the source workspace, so no checkpoint landed and the main workspace is unchanged.";
/** #682: fixed refusal when a guarded SubtasksMarkClean caller was revoked before its validated clearance was committed. */
export const EFFECT_GUARD_MARK_CLEAN_REVOKED =
  "The calling session is no longer current; no conflict gate or task was changed.";

export function effectGuardCurrent(guard: ControllerEffectGuard | undefined): boolean {
  if (guard === undefined) return true;
  try {
    return guard.signal?.aborted !== true && guard.isCurrent() === true;
  } catch {
    return false;
  }
}

export function requireEffectGuard(guard: ControllerEffectGuard | undefined, refusal: string): void {
  if (!effectGuardCurrent(guard)) throw new Error(refusal);
}
