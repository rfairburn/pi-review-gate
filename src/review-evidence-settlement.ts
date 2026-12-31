import { randomUUID } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import { BINARY_SAMPLE_BYTES, looksBinary, compareSnapshots, createPathSnapshot, type ChangedFile, type FileSnapshot, type SnapshotOmission, type WorkspaceSnapshot } from "./capture";
import {
  RAW_CHECKPOINT_DAMAGE_PREFIX,
  captureReviewAfterCheckpoint,
  compareReviewCheckpoints,
  loadReviewCheckpoint,
  locallyArmedGitWorkspace,
  releaseReviewCheckpoint,
  reviewCheckpointWorkspaceRoot,
  type ReviewCheckpointDescriptor,
  type ReviewCheckpointChange,
  type ReviewCheckpointScope,
  type ReviewCheckpointState,
} from "./review-checkpoint";
import { buildUnifiedPatch, type PatchBuildResult } from "./diff";
import { collectEvidenceChanges, compareToolPathSnapshots, redactOutsideSnapshot, type EvidenceState } from "./evidence";
import { isCleanupUnconfirmed } from "./checkpoint/errors";
import { GitCheckpointError, compareGitCheckpoints, loadGitCheckpoint, type GitCheckpointDescriptor } from "./git-checkpoint";
import { buildGitReviewDelta } from "./git-review-delta";
import type { ReviewGateConfig } from "./config";
import { isReviewBaseline, type GitCheckpointBaseline, type UnifiedReviewBaseline, type ReviewBaseline, type ReviewExchangeContext, type ReviewWindow } from "./state";
import { CAPTURE_TIMEOUT_REASON, describeReviewCheckpointFailure, reviewCaptureTimeoutDetail } from "./review-checkpoint-failure";
import { startReviewCaptureDeadline } from "./review-capture-deadline";
import { relativeByFullName } from "./short-names";
import { isLostLocalGitReviewCheckpoint } from "./review-checkpoint-transition";
import { acquireReviewWorkspaceSnapshot, ephemeralCheckpointReleaseWarning, isEligibleReviewCaptureFailure, TOOL_ONLY_HISTORY_NOTICE, type ReviewEvidenceMethod } from "./review-evidence";
import { describeCapture, describeComparison, observeReviewPhase, type ReviewObservation } from "./review-observation";
import type { ExactChangeInput, ExactChangeOnly, ReviewRunInput } from "./review";

/** #803: a review-evidence operation whose typed method failure settles through
 * the shared fallback/unreviewed disposition instead of an extension error.
 */
export type ReviewEvidenceOperation =
  | "baseline_verification" | "settlement_capture" | "settlement_retry"
  | "window_comparison" | "exchange_comparison" | "evidence_acquisition"
  /** A Primary window's queued earlier checkpoint evidence failure. */
  | "checkpoint_capture" | "parent_checkpoint_advance";
/** Bounded operation and reason token only; never a raw detail, path, or stack. */
export interface ReviewEvidenceFailure { operation: ReviewEvidenceOperation; reason: string }

/** Fallback-Off settlement outcome (#803): no reviewer, no pass, no recorded change state. */
export interface UnavailableEvidence {
  evidenceUnavailable: ReviewEvidenceFailure;
  evidenceCoverageNotice: string;
  queuedFailureHandled?: true;
  /** A Git-loss settlement that deferred adoption reports its own reason. */
  noReviewReason?: "git_loss_adoption_deferred";
}

export interface SettledBaseline {
  evidenceMethod: ReviewEvidenceMethod;
  /** #803: this settlement handled the owner's queued capture failure. */
  queuedFailureHandled?: true;
  evidenceCoverageNotice?: string;
  /** #1286: the exact patch alone established the changes; no snapshots were compared. */
  exactChangeOnly?: true;
  /** The exchange view is unknown, not empty; `exchangePatch` says so (#1286). */
  exchangeUnmeasured?: true;
  /** Replaces the run's request when settlement changed which evidence it describes. */
  request?: string;
  /** Root used by the checkpoint and its repository-relative change paths. */
  evidenceRoot?: string;
  /** Every accepted root spelling for evidence classification; see `evidenceRoot`. */
  evidenceRoots?: readonly string[];
  /** Candidate values captured once before arming the frozen after-checkpoint. */
  frozenCandidateAfter?: Map<string, FileSnapshot>;
  /** Changes against the review's own `before` baseline (window view). */
  workspaceChanges: ChangedFile[];
  /** Changes against the active exchange baseline, or the window view when there is no distinct exchange baseline. */
  exchangeWorkspaceChanges: ChangedFile[];
  /** Changed-only patch for the window view, under the configured limits. */
  windowPatch?: PatchBuildResult;
  /** Changed-only patch for the exchange view (present only when the exchange baseline is distinct). */
  exchangePatch?: PatchBuildResult;
  snapshotOmissions: SnapshotOmission[];
  snapshotOmissionsTruncated: boolean;
  /** True once a completed pass owns the after-baseline (ownership transferred to the window state). */
  ownershipTransferred: boolean;
  /** Response comparison basis; tool-only may retain a historical basis, not a newly reviewed snapshot. */
  reviewedBaseline?: ReviewBaseline;
  /** Releases this run's ephemeral after-checkpoint. Cleanup only: a failure
   * warns on the run's own notice channel as an unconfirmed release, so it never
   * replaces a verdict, an original failure, or a proven cancellation. Ownership
   * proofs and release ordering are unchanged. */
  releaseOrphan?: () => Promise<void>;
  /** Staged recovery only: one-way publication of the recovered basis at the
   * pre-invocation commitment boundary. */
  promoteBaseline?: () => void;
  /** Verify the staged Git-loss settlement still owns the exchange it will complete. */
  checkGapExchangeBeforeCompletion?: () => void;
  /** Record the exact completed exchange this run's completion produced, so only
   * that record — never another matching its sequence or position — may be
   * promoted against or rolled back. */
  recordGapExchangeCompletion?: (completed: ReviewExchangeContext) => void;
  /** #758: original candidates for the gap bundle, not the promoted basis. */
  gapBundleCandidates?: EvidenceState["candidates"];
  /** Staged recovery only: restore the pre-recovery bases and release before
   * commitment. Resolves false after commitment (or a completed rollback). */
  cancelSettlement?: () => Promise<boolean>;
  /** Tool-method notice sent only once an actual review proceeds (#465). */
  reviewMethodNotice?: string;
  /** Primary tool-method review requires reviewable change evidence (#465). */
  primaryToolChangeGate?: true;
  /** Typed evidence failure that selected this fallback (#803). */
  evidenceFailure?: ReviewEvidenceFailure;
}

/**
 * Fail-closed settle error for a read/capture/compare outcome, except for a
 * cancellation this run proved: that is reported as the typed cancellation the
 * owning run turns into its aborted result. Release and cleanup outcomes never
 * route through here — they always stay failures.
 */
export type EvidenceOutcome = { status?: string; reason?: string; detail?: string; evidenceCaptureFailure?: unknown;
  evidenceUnavailableStage?: unknown; repositoryDiscoveryFailure?: unknown; settledCaptureAuditRefusal?: unknown };

/** Later-exchange patch placeholder when only the cumulative exact patch exists (#1286). */
const EXCHANGE_DELTA_NOT_MEASURED = "(this response's own workspace delta was not measured; the review's submitted patch starts at the base commit)";

/** Unified Git comparison's explicit refusal of a tracked symlink target that is not UTF-8. */
const GIT_SYMLINK_TARGET_REFUSAL_PREFIX = "tracked symlink target is not valid UTF-8: ";
const GIT_SYMLINK_TARGET_UNREPRESENTABLE = "tracked_symlink_target_unrepresentable";

/**
 * #803: a typed non-ok outcome of one review-evidence operation. Constructed
 * only from a checkpoint/snapshot method result, never from a thrown error;
 * its message is the original fail-closed diagnostic, so a failure that
 * raced this run's abort is rethrown unchanged.
 */
export class ReviewEvidenceUnavailable extends Error {
  /** Local-warning cause only: `<operation> failed (<reason>)`, plus the
   * loader's fixed, path-free raw damage text when that is the detail, or the
   * fixed capture-deadline text when the configured deadline expired. Any
   * other detail (Git refs, paths, command output) stays in the diagnostic. */
  readonly localCause: string;
  constructor(readonly failure: ReviewEvidenceFailure, diagnostic: Error, context: string, outcome: EvidenceOutcome) {
    super(diagnostic.message);
    this.name = "ReviewEvidenceUnavailable";
    this.localCause = failure.reason === CAPTURE_TIMEOUT_REASON || outcome.detail?.startsWith(RAW_CHECKPOINT_DAMAGE_PREFIX)
      ? describeReviewCheckpointFailure(context, outcome)
      : `${context} failed (${failure.reason})`;
  }
}

/**
 * #758: the exact Git metadata a live-armed Git before-state was captured in is
 * positively lost at this same canonical workspace root.
 *
 * Only the shared read-only classifier raises this, and only for the exact
 * descriptor object this process armed in a root-local `.git` whose reload
 * reported Git's own no-repository outcome and whose absence the classifier
 * proved. It is deliberately NOT a {@linkcode ReviewEvidenceUnavailable}: the
 * before-state is not damaged, it is gone, and that distinction is what the
 * settlement below discloses and records. Every unproven, ambiguous, damaged,
 * mismatched or cancelled case keeps its existing fail-closed diagnostic.
 */
export class ReviewGitBaselineLost extends Error {
  constructor(
    readonly failure: ReviewEvidenceFailure,
    readonly detail: string,
    /** The exact descriptor objects proven lost. Only a baseline carrying one
     * of these objects may move to a replacement basis. */
    readonly lostDescriptors: readonly ReviewCheckpointDescriptor[],
    /** The reload outcome the loss was proved from. */
    readonly outcome: EvidenceOutcome,
  ) {
    super(`review gate: ${detail}`);
    this.name = "ReviewGitBaselineLost";
  }
}

/**
 * Internal marker for a cancellation this run proved while settling evidence.
 * `runReview` converts it into the existing aborted run output, so a deliberate
 * cancel never escapes as an extension failure; genuine failures keep their own
 * error and never become this.
 */
export class ReviewRunCancelled extends Error {
  constructor() {
    super("review gate: the review was cancelled while capturing review evidence");
    this.name = "ReviewRunCancelled";
  }
}

/** Mark a kept snapshot basis that predates work already reviewed (#1286, #1348). The original object is not changed. */
export function withUnmeasuredExchange(basis: ReviewBaseline): ReviewBaseline {
  return basis.kind === "snapshot" ? { ...basis, exchangeUnmeasured: true } : basis;
}

/** Settle on the exact patch alone; `basis` stays the comparison basis for later rounds (#1286). */
export function settleExactChangeOnly(
  { changes, notice }: ExactChangeOnly, { patch, truncated, omitted }: ExactChangeInput,
  window: ReviewWindow | undefined, basis: ReviewBaseline,
): SettledBaseline {
  // The patch starts at the base commit. Only work before the first verdict
  // starts there too; a later response's own delta was never measured. The
  // first response can be the first recorded exchange, so consult both.
  const first = !window?.exchanges.length && !window?.reviewHistory.length;
  return { evidenceMethod: "snapshot", evidenceCoverageNotice: notice, exactChangeOnly: true,
    workspaceChanges: changes, exchangeWorkspaceChanges: first ? changes : [],
    exchangePatch: first ? { patch, truncated, omitted } : { patch: EXCHANGE_DELTA_NOT_MEASURED, truncated: false, omitted: [] },
    snapshotOmissions: [], snapshotOmissionsTruncated: false, ownershipTransferred: false,
    reviewedBaseline: basis };
}

/** A bounded reason token from a typed outcome; anything else is `fallback`. */
export function boundedEvidenceReason(reason: unknown, fallback = "unknown"): string {
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : fallback;
}

/** The directory a checkpoint descriptor was verified at, in its own spelling. A
 * Git descriptor records no workspace path of its own; only a locally armed one
 * carries the arm-time root. */
export function descriptorWorkspaceRoot(descriptor: ReviewCheckpointDescriptor): string | undefined {
  return descriptor.kind === "raw" ? descriptor.root : locallyArmedGitWorkspace(descriptor.checkpoint)?.root;
}
/**
 * The accepted spellings of ONE reviewed workspace. A process can reach a
 * directory through a symlinked ancestor while a tool names a file inside that
 * same directory by its canonical absolute path, so the lexical cwd and a
 * checkpoint's verified root are two names for one workspace. A candidate under
 * either spelling is an in-workspace file, never an external side effect.
 */
export function workspaceRootSpellings(...roots: Array<string | undefined>): string[] {
  return [...new Set(roots.filter((root): root is string => root !== undefined).map((root) => resolve(root)))];
}
/** The workspace-relative label of `absolutePath` under any accepted root spelling. */
export function insideWorkspaceRoots(absolutePath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const path = relativeByFullName(root, absolutePath);
    if (path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) return path.split(sep).join("/");
  }
  return undefined;
}

export function typedCheckpointBaselineOf(value: WorkspaceSnapshot | ReviewBaseline | undefined): UnifiedReviewBaseline | null {
  return isReviewBaseline(value) && value.kind === "checkpoint" ? value : null;
}

export function typedGitBaselineOf(value: WorkspaceSnapshot | ReviewBaseline | undefined): GitCheckpointBaseline | null {
  return isReviewBaseline(value) && value.kind === "git" ? value : null;
}

export function legacySnapshotOf(value: WorkspaceSnapshot | ReviewBaseline): WorkspaceSnapshot {
  const baseline = isReviewBaseline(value)
    ? (value.kind === "snapshot" ? value.snapshot : undefined)
    : value;
  if (!baseline) {
    throw new Error("review gate: a typed Git checkpoint baseline cannot be treated as a workspace snapshot");
  }
  return baseline;
}

function sameCheckpoint(a: ReviewCheckpointDescriptor, b: ReviewCheckpointDescriptor): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function checkpointFailure(context: string, result: { reason?: string; detail?: string }): Error {
  return checkpointError(result, `review gate: ${context} failed (${result.reason ?? "unknown"}): ${result.detail ?? "checkpoint unavailable"}; refusing snapshot fallback`);
}

/** Keeps a possibly live Git child typed, so its review is never retried or reported as a cancellation. */
export function checkpointError(outcome: { reason?: string }, message: string): Error {
  return outcome.reason === "cleanup_unconfirmed" ? new GitCheckpointError(message, "cleanup_unconfirmed") : new Error(message);
}

/** The capture helper's abort-classified exception under this run's signal. */
export function isCaptureAbort(signal: AbortSignal | undefined, error: unknown): boolean {
  if (!signal?.aborted) return false;
  if (error === signal.reason) return true;
  return error instanceof Error && error.name === "AbortError";
}

/**
 * True only for a cancellation this layer can prove: the run's own signal is
 * aborted AND the cause is abort-classified — a typed checkpoint outcome whose
 * reason is `aborted`, or the exact reason object that signal carries (what
 * `AbortSignal.throwIfAborted()` rethrows). `signal.aborted` alone is never
 * enough and no message text is ever matched, so a genuine Git, integrity, or
 * other checkpoint failure that merely raced the same abort stays visible.
 */
export function isProvenCancellation(signal: AbortSignal | undefined, cause: unknown): boolean {
  if (!signal?.aborted) return false;
  // The settle layer's own marker is only ever constructed by
  // `settleCheckpointFailure`/`settleGitFailure` after this same proof.
  if (cause instanceof ReviewRunCancelled) return true;
  // `signal.throwIfAborted()` rethrows the signal's exact owner-set reason
  // when it runs before a checkpoint operation is entered.
  if (cause !== undefined && cause === signal.reason) return true;
  return isAbortClassifiedResult(cause);
}

/**
 * A capture that stopped under a deadline shared with its candidate reads. That
 * deadline can stop it first and the caller can still cancel while it settles:
 * the run was cancelled, so its timeout is not reported. Any other failure that
 * raced the cancellation keeps its own diagnostic.
 */
export function isCancelledCapture(signal: AbortSignal | undefined, captured: EvidenceOutcome): boolean {
  return isProvenCancellation(signal, captured)
    || (signal?.aborted === true && reviewCaptureTimeoutDetail(captured) !== undefined);
}

/** A checkpoint operation's own typed cancellation outcome. */
function isAbortClassifiedResult(value: unknown): boolean {
  return typeof value === "object" && value !== null
    && (value as { status?: unknown }).status === "failed"
    && (value as { reason?: unknown }).reason === "aborted";
}

export function settleCheckpointFailure(context: string, result: EvidenceOutcome, signal: AbortSignal | undefined, operation: ReviewEvidenceOperation, rawReadOnly = false): Error {
  return isProvenCancellation(signal, result) ? new ReviewRunCancelled() : evidenceOperationFailure(operation, context, result, checkpointFailure(context, result), rawReadOnly);
}

/** Git-variant counterpart of `settleCheckpointFailure`. */
export function settleGitFailure(context: string, outcome: EvidenceOutcome, signal: AbortSignal | undefined, operation: ReviewEvidenceOperation): Error {
  return isProvenCancellation(signal, outcome) ? new ReviewRunCancelled() : evidenceOperationFailure(operation, context, outcome, gitReviewFailure(context, outcome));
}

/** Explicit, read-only Git record/pin verification refusals, including a
 * digest-verified record that disagrees with its descriptor (closed record
 * damage). None of them can stand for a publication, ownership-generation
 * (`pin_generation_mismatch`), or scratch-cleanup failure; those keep their
 * own diagnostic. */
const GIT_VERIFICATION_REASONS: ReadonlySet<string> = new Set([
  "malformed_descriptor", "malformed_record", "wrong_repository", "checkpoint_data_missing", "checkpoint_record_unreadable", "checkpoint_digest_mismatch",
  "descriptor_record_mismatch", "pin_ref_missing", "pin_ref_mismatch", "pin_object_missing",
]);

/**
 * The producing operation's own settlement-only provenance (#803), accepted
 * only for the operation it describes: an ignore-policy, capture-integrity or
 * unpublished-record failure of a settlement capture or retry (nothing was
 * published, so no basis is replaced), and a frozen reconstruction failure of
 * a comparison. The producer sets it only after confirmed owned cleanup and
 * never for a cancellation; a cancellation or an unconfirmed cleanup reason is
 * refused here as well, so neither is ever collapsed into an ordinary fallback.
 */
function evidenceUnavailableStage(operation: ReviewEvidenceOperation, outcome: EvidenceOutcome): string | undefined {
  if (outcome.status !== "failed" || outcome.reason === "aborted" || outcome.reason === "cleanup_unconfirmed") return undefined;
  const stage = outcome.evidenceUnavailableStage;
  const accepted = operation === "settlement_capture" || operation === "settlement_retry"
    ? stage === "ignore_policy" || stage === "capture_integrity" || stage === "record_publication"
    : (operation === "window_comparison" || operation === "exchange_comparison") && stage === "frozen_comparison";
  return accepted ? stage as string : undefined;
}

/** A raw loader refusal positively identified as owned-record damage or an
 * exact scope refusal. Unsafe owner storage, non-private modes and record
 * binding mismatches share the reason but never carry these details. */
function isRawEvidenceVerificationRefusal(outcome: EvidenceOutcome): boolean {
  return outcome.status === "failed" && (outcome.reason === "checkpoint_record_unreadable"
    || (outcome.reason === "raw_checkpoint_failed"
      && (outcome.detail?.startsWith(RAW_CHECKPOINT_DAMAGE_PREFIX) === true
        || outcome.detail === "wrong session" || outcome.detail === "wrong root")));
}

/**
 * Type an evidence-operation outcome only on positive proof that the method
 * itself is unavailable (#803): an eligible acquisition-stage capture failure
 * with confirmed cleanup, the producer's own settlement-only stage provenance
 * (see {@linkcode evidenceUnavailableStage}), an explicit verification
 * refusal, an incompatible checkpoint pair, or a refusal of the read-only raw
 * load/compare (which publishes and removes nothing). Every ambiguous outcome
 * — an unmarked `git_failed` or capture failure, ownership, recovery or
 * cleanup — keeps its own diagnostic and never selects a fallback reviewer or
 * an unreviewed outcome.
 */
function evidenceOperationFailure(operation: ReviewEvidenceOperation, context: string, outcome: EvidenceOutcome, diagnostic: Error, rawReadOnly = false): Error {
  if (outcome.status === "unsupported" && outcome.reason === "not_a_git_repository"
    && outcome.repositoryDiscoveryFailure === "git_config_invalid") {
    return new ReviewEvidenceUnavailable({ operation, reason: "git_config_invalid" }, diagnostic, context, outcome);
  }
  // Frozen comparison reports a scratch-cleanup failure as `git_failed`, so its
  // explicit budget and reconstruction refusals are method unavailability.
  const comparison = operation === "window_comparison" || operation === "exchange_comparison";
  // The initial audit allocates nothing; a final audit must prove owned cleanup.
  // Repository association errors are not audit refusals.
  const unsupportedCaptureAudit = outcome.status === "unsupported" && outcome.settledCaptureAuditRefusal === true && (
    outcome.reason === "assume_unchanged_entry" || outcome.reason === "skip_worktree_entry"
    || outcome.reason === "unmerged_index_entry" || outcome.reason === "submodule_tracked"
    || outcome.reason === "diff_program_configured" || outcome.reason === "filter_or_eol_configured"
    || outcome.reason === "text_attribute_in_use"
  );
  const explicit = operation === "settlement_capture" || operation === "settlement_retry"
    ? unsupportedCaptureAudit || isEligibleReviewCaptureFailure({ ...outcome, status: outcome.status ?? "" })
    : outcome.status === "failed" && (outcome.reason === "incompatible_checkpoint_formats"
      || GIT_VERIFICATION_REASONS.has(outcome.reason ?? "")
      || (comparison && (outcome.reason === "untracked_too_large" || outcome.reason === "patch_apply_failed" || outcome.reason === GIT_SYMLINK_TARGET_UNREPRESENTABLE))
      || (rawReadOnly && isRawEvidenceVerificationRefusal(outcome)));
  // An explicit reason keeps its own token; only a stage-typed failure
  // reports its stage.
  const reason = explicit
    ? reviewCaptureTimeoutDetail(outcome) ? CAPTURE_TIMEOUT_REASON : outcome.reason
    : evidenceUnavailableStage(operation, outcome);
  return explicit || reason !== undefined
    ? new ReviewEvidenceUnavailable({ operation, reason: boundedEvidenceReason(reason) }, diagnostic, context, outcome) : diagnostic;
}

export async function releaseCheckpoint(cwd: string, descriptor: ReviewCheckpointDescriptor, scope: ReviewCheckpointScope | undefined): Promise<void> {
  const result = await releaseReviewCheckpoint(cwd, descriptor, { scope });
  // Only the typed reason and bounded detail: every caller is the shared
  // warning-only cleanup below, which names the operation, states that the
  // release is unconfirmed, and never decides an evidence method.
  if (result.status !== "ok") {
    // Git's truncateDetail appends an ellipsis. A clipped diagnostic may lack
    // the closing delimiter the redactor needs to recognize a secret (a PEM
    // footer cut off at the cap leaves an unmatchable key body), so the free
    // text of a known-truncated diagnostic is withheld while the typed
    // failure reason is kept.
    const detail = result.detail?.endsWith("…")
      ? "diagnostic withheld after upstream truncation"
      : result.detail ?? "checkpoint unavailable";
    throw new Error(`${result.reason ?? "unknown"}: ${detail}`);
  }
}

/**
 * The one shared ephemeral after-checkpoint cleanup used by every settlement
 * path (#803): the unified raw/Git after-checkpoint, the legacy Git
 * after-checkpoint, a staged tool-basis recovery, a paused exchange, and a
 * reviewer question all release through this.
 *
 * Releasing a run's own ephemeral checkpoint is cleanup, never a review outcome.
 * A failed release therefore never throws: it warns prominently with the failing
 * operation and a bounded, redacted reason, and reports the release as
 * unconfirmed rather than asserting what became of the record — a checked
 * release deletes nothing it cannot prove it owns, but a failed outcome alone
 * cannot prove the record survived. So a completed snapshot verdict, a no-review
 * outcome, an original non-cleanup failure, and a proven cancellation each keep
 * their own result instead of being replaced or hidden by a cleanup problem. A
 * failed warning dispatch is swallowed for the same reason: cleanup must not
 * turn itself back into a thrown review failure.
 */
export function releaseEphemeralCheckpoint(
  release: () => Promise<void>,
  operation: string,
  warn?: (message: string) => void | Promise<void>,
): () => Promise<void> {
  return async (): Promise<void> => {
    try {
      await release();
    } catch (error) {
      try {
        await warn?.(ephemeralCheckpointReleaseWarning(operation, error));
      } catch {
        // The warning is best effort: the review outcome it follows is already
        // decided, and a notification failure is not a review failure.
      }
    }
  };
}

/** Render only changed entries from two frozen checkpoint records. */
function checkpointDelta(changes: ReviewCheckpointChange[], config: ReviewGateConfig): { changes: ChangedFile[]; patch: PatchBuildResult } {
  let retained = 0;
  const rendered = changes.map(({ path, old, new: next }) => {
    const content = (entry: ReviewCheckpointState | undefined): { text?: string; reason?: string } => {
      if (!entry) return {};
      const bytes = entry.kind === "symlink" ? Buffer.from(entry.target!) : entry.bytes!;
      if (entry.kind === "file" && looksBinary(bytes, bytes.length > BINARY_SAMPLE_BYTES)) return { reason: "binary" };
      if (bytes.length > config.maxFileBytes) return { reason: "oversized" };
      return { text: bytes.toString("utf8") };
    };
    const left = content(old), right = content(next);
    const required = Buffer.byteLength(left.text ?? "") + Buffer.byteLength(right.text ?? "");
    let reason = left.reason ?? right.reason;
    if (!reason && required > config.maxSnapshotBytes - retained) reason = "snapshot_limit";
    if (!reason) retained += required;
    const mode = (entry: ReviewCheckpointState | undefined) => entry && (entry.kind === "symlink" ? "120000" : `100${(entry.mode & 0o777).toString(8).padStart(3, "0")}`);
    return {
      path, status: !old ? "added" as const : !next ? "deleted" as const : "modified" as const,
      binary: left.reason === "binary" || right.reason === "binary",
      oversized: left.reason === "oversized" || right.reason === "oversized",
      oldGitMode: mode(old), newGitMode: mode(next),
      ...(reason ? { diffOmittedReason: reason } : { oldContent: left.text, newContent: right.text }),
    };
  });
  return { changes: rendered, patch: buildUnifiedPatch(rendered, config.maxPatchBytes) };
}

/**
 * Await one ISOLATED checkpoint settlement on behalf of the native automatic-review
 * lane, without ever parking that conversation's queue behind an uninterruptible
 * filesystem read (#736).
 *
 * A checkpoint settlement is a chain of reads — the baseline, the after-capture,
 * and the comparison, which in a raw workspace reads the baseline again — and a
 * filesystem read has no process to signal, so an abort cannot interrupt one, only
 * outrun it. The native lane serializes each conversation's requests behind their
 * own settlement, so a settlement that stays pending after its own deadline parks
 * every later turn of that conversation behind a review nobody is waiting for.
 *
 * Racing the WHOLE settlement is safe under one condition, and it is the
 * settlement's own property rather than this helper's: it commits nothing to the
 * window. It reads, it captures an ephemeral after-checkpoint, and it compares.
 * So when the cancellation wins, the late settlement's descriptor is never
 * published — the window, the exchange, and the reviewer are all abandoned with
 * the run — and the only thing handed back to the caller is the cleanup that
 * releases the checkpoint the late settlement captured. Every other caller keeps
 * awaiting the settlement outright, because a user watching an interactive review
 * must still be shown a genuine checkpoint failure rather than a cancellation.
 */
export async function awaitNativeCheckpointSettlement(
  signal: AbortSignal | undefined,
  settle: () => Promise<SettledBaseline>,
  onDetached: (cleanup: Promise<void>) => void,
): Promise<SettledBaseline> {
  // Nothing of a late settlement may be published, so the only thing transferred
  // is the release of the after-checkpoint it may still capture.
  return await raceNativeDetachedWork(signal, settle, async (late) => { await late.releaseOrphan?.(); }, onDetached);
}

/**
 * #736: the native lane's one cancellation race for work that awaits the
 * filesystem rather than a process, so an abort cannot interrupt it. The caller
 * is released the moment `signal` aborts (with a {@linkcode ReviewRunCancelled}),
 * and whatever the still-running work later produces is never published: the only
 * thing transferred is `releaseLate`, handed to `onDetached` so the owner tracks
 * that release to completion instead of leaking what the work captured. A late
 * failure is consumed there, since the run it belongs to was already reported as
 * cancelled. Without a signal the work is simply awaited.
 */
export async function raceNativeDetachedWork<T>(
  signal: AbortSignal | undefined,
  start: () => Promise<T>,
  releaseLate: (late: T) => Promise<void>,
  onDetached: (cleanup: Promise<void>) => void,
): Promise<T> {
  if (signal === undefined) return await start();
  signal.throwIfAborted();
  const cancelled = Symbol("cancelled native work");
  let abort!: () => void;
  const interrupted = new Promise<typeof cancelled>((resolve) => {
    abort = (): void => resolve(cancelled);
  });
  signal.addEventListener("abort", abort, { once: true });
  const work = (async (): Promise<T> => {
    // Re-checked before any I/O is started: a run nobody is waiting for any more
    // must not begin a capture it has no owner to hand the result to.
    signal.throwIfAborted();
    return await start();
  })();
  try {
    const result = await Promise.race([work, interrupted]);
    if (result !== cancelled) return result;
    onDetached(work.then(releaseLate).then(() => undefined, () => undefined));
    throw new ReviewRunCancelled();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function settleCheckpointReview(input: {
  cwd: string; before: UnifiedReviewBaseline; exchangeBefore?: ReviewBaseline;
  config: ReviewGateConfig; signal?: AbortSignal; evidence?: EvidenceState;
  scope?: ReviewCheckpointScope;
  /** Dispatcher-owned lost-Git failure and coverage note. They remain with the
   * settlement orchestration rather than becoming backend policy. */
  lostGitBaselineFailure: ReviewEvidenceFailure;
  lostGitBaselineReplacementNote: string;
  /** Notice channel for a failed ephemeral release; see {@linkcode releaseEphemeralCheckpoint}. */
  warn?: (message: string) => void | Promise<void>;
  observation?: ReviewObservation;
  /** Focused-test seam for the read-only verification await; see {@linkcode ReviewRunInput.onBaselineVerification}. */
  onBaselineVerification?: () => void | Promise<void>;
  /** Focused-test seam for the comparison await; see {@linkcode ReviewRunInput.onCheckpointComparison}. */
  onCheckpointComparison?: () => void | Promise<void>;
}): Promise<SettledBaseline> {
  const { cwd, before, config } = input;
  const options = { ...(input.signal ? { signal: input.signal } : {}), scope: input.scope };
  if (before.cwd !== cwd) throw new Error("review gate: checkpoint baseline root mismatch");
  const exchange = input.exchangeBefore;
  if (exchange && (exchange.kind !== "checkpoint" || exchange.cwd !== cwd)) throw new Error("review gate: mixed or wrong-root exchange baseline");
  // Deduplicated by object identity, never by structural equality: a distinct
  // descriptor object that merely serializes the same as the window's own still
  // has no arm-time provenance, so its loss is never assumed. Ordinary
  // comparisons keep using structural equality.
  const baselineDescriptors = [before.descriptor, ...(exchange && exchange.descriptor !== before.descriptor ? [exchange.descriptor] : [])];
  // #758: a positively proven loss is only actionable for EVERY distinct
  // baseline this transition would replace. A distinct baseline that is sound,
  // damaged, unrelated, or of another kind keeps its own verification
  // disposition, so a loss proved for one descriptor can never mask it.
  const lostBaselines: Array<{ descriptor: ReviewCheckpointDescriptor; outcome: EvidenceOutcome }> = [];
  let verifiedSoundBaselines = 0;
  for (const descriptor of baselineDescriptors) {
    await input.onBaselineVerification?.();
    const loaded = await loadReviewCheckpoint(cwd, descriptor, options);
    if (loaded.status !== "ok") {
      // One positively proven case is not a checkpoint that failed
      // verification but a window whose Git before-state no longer exists.
      // Only the shared read-only classifier's positive answer separates it,
      // and it authorizes nothing here beyond disclosure: no comparison,
      // re-baseline, release, or reconstruction is attempted on this path.
      if (descriptor.kind === "git" && loaded.status === "unsupported" && loaded.reason === "not_a_git_repository"
        && await isLostLocalGitReviewCheckpoint(cwd, descriptor.checkpoint, loaded, input.signal)) {
        lostBaselines.push({ descriptor, outcome: loaded });
        continue;
      }
      throw settleCheckpointFailure("verifying baseline", loaded, input.signal, "baseline_verification", descriptor.kind === "raw");
    }
    verifiedSoundBaselines += 1;
  }
  if (lostBaselines.length > 0) {
    if (verifiedSoundBaselines === 0) {
      throw new ReviewGitBaselineLost(
        input.lostGitBaselineFailure,
        describeReviewCheckpointFailure("verifying the Git review baseline", lostBaselines[0]!.outcome),
        lostBaselines.map((lost) => lost.descriptor),
        lostBaselines[0]!.outcome,
      );
    }
    const unrelated = lostBaselines[0]!;
    throw settleCheckpointFailure("verifying baseline", unrelated.outcome, input.signal, "baseline_verification", unrelated.descriptor.kind === "raw");
  }
  const checkpointRoot = before.descriptor.kind === "git"
    ? await reviewCheckpointWorkspaceRoot(cwd, before.descriptor)
    : resolve(cwd);
  const evidenceRoot = before.descriptor.kind === "git" ? checkpointRoot : undefined;
  // A file-snapshot replacement's verified root and the process's lexical cwd can
  // be two spellings of one directory when an ancestor is a symlink. Evidence
  // classification accepts every spelling, so a file the settled gap already
  // covered is never re-reported as a new side effect by a later settlement.
  const evidenceRoots = before.descriptor.kind === "raw"
    ? workspaceRootSpellings(checkpointRoot, before.descriptor.root)
    : undefined;
  // Freeze in-root evidence candidates before the checkpoint. Included paths
  // use the checkpoint's authoritative changed entries; only excluded paths
  // (e.g. Git-ignored files) use this separately captured after-value. This
  // map is shared by the window and exchange comparisons, never reread later.
  const frozenCandidateAfter = new Map<string, FileSnapshot>();
  const freezeRoots = evidenceRoots ?? workspaceRootSpellings(checkpointRoot);
  const classifyFailure = async (context: string, outcome: EvidenceOutcome & { status: string }, operation: "settlement_capture" | "window_comparison" | "exchange_comparison", rawReadOnly = false): Promise<Error> => {
    if (before.descriptor.kind === "git" && outcome.status === "unsupported" && outcome.reason === "not_a_git_repository") {
      // The initial verification is no longer current. Re-prove loss for every
      // exact old descriptor before authorizing the ordinary Git-loss path.
      let allLost = true;
      for (const basis of baselineDescriptors) {
        if (basis.kind !== "git" || !await isLostLocalGitReviewCheckpoint(cwd, basis.checkpoint, outcome, input.signal)) {
          allLost = false;
          break;
        }
      }
      if (allLost && !input.signal?.aborted) {
        return new ReviewGitBaselineLost({ ...input.lostGitBaselineFailure, operation },
          describeReviewCheckpointFailure(context, outcome), baselineDescriptors, outcome);
      }
    }
    return settleCheckpointFailure(context, outcome, input.signal, operation, rawReadOnly);
  };
  // The candidate values and the after-checkpoint are one after-state, so one
  // budget covers both. An expired budget is left to the capture below, which
  // then starts nothing and reports the ordinary typed timeout.
  const deadline = startReviewCaptureDeadline(config.reviewCaptureTimeoutMs, input.signal);
  let captured: Awaited<ReturnType<typeof captureReviewAfterCheckpoint>>;
  try {
    for (const candidate of input.evidence?.candidates.values() ?? []) {
      if (insideWorkspaceRoots(candidate.absolutePath, freezeRoots) === undefined) continue;
      if (deadline.expired()) break;
      try {
        frozenCandidateAfter.set(candidate.absolutePath, redactOutsideSnapshot(await createPathSnapshot(checkpointRoot, candidate.absolutePath, {
          maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes, signal: deadline.signal,
        }), cwd));
      } catch (error) {
        if (input.signal?.aborted) {
          // createPathSnapshot uses capture.ts's abort helper, which turns a
          // non-Error signal reason (for example "escape") into a new AbortError.
          // Normalize only that abort-classified cause, or the deadline this read
          // stopped for before the cancellation landed; a genuine snapshot
          // failure that raced this same abort remains visible.
          if (error === deadline.signal.reason || isCaptureAbort(input.signal, error)) throw new ReviewRunCancelled();
          throw error;
        }
      }
    }
    // A cancelled settlement stops at the next boundary rather than capturing an
    // after-checkpoint nobody will ever publish. The settlement itself is raced by
    // `awaitNativeCheckpointSettlement` for the caller that can release a late one;
    // every other caller relies on these boundaries alone.
    input.signal?.throwIfAborted();
    // #758: keep the after-checkpoint bound to the verified before format.
    captured = await observeReviewPhase({
      observation: input.observation, event: "review.capture", reason: "settlement", signal: input.signal,
      describe: (value) => describeCapture(value, input.signal),
    }, () => captureReviewAfterCheckpoint(cwd, randomUUID(), before.descriptor,
      { ...options, signal: deadline.signal, reviewCaptureTimeoutMs: config.reviewCaptureTimeoutMs }));
  } finally {
    deadline.dispose();
  }
  if (captured.status !== "ok") {
    if (isCancelledCapture(input.signal, captured)) throw new ReviewRunCancelled();
    // Re-verification of the old raw record is a read, not a capture writer failure.
    if (before.descriptor.kind === "raw" && isRawEvidenceVerificationRefusal(captured)) {
      throw settleCheckpointFailure("verifying the raw baseline for after-capture", captured, input.signal, "baseline_verification", true);
    }
    throw await classifyFailure("capturing after-checkpoint", captured, "settlement_capture");
  }
  const descriptor = captured.value;
  const releaseOrphan = releaseEphemeralCheckpoint(
    () => releaseCheckpoint(cwd, descriptor, input.scope),
    "releasing the ephemeral after-checkpoint",
    input.warn,
  );
  try {
    const { windowDelta, exchangeDelta } = await observeReviewPhase({
      observation: input.observation, event: "review.compare", reason: "comparison", signal: input.signal,
      describe: (value) => describeComparison(value.windowDelta.changes),
    }, async () => {
      await input.onCheckpointComparison?.();
      input.signal?.throwIfAborted();
      const windowResult = await compareCheckpointFormats(cwd, before.descriptor, descriptor, options);
      if (windowResult.status !== "ok") throw await classifyFailure("comparing window", windowResult, "window_comparison", before.descriptor.kind === "raw" && descriptor.kind === "raw");
      const windowDelta = checkpointDelta(windowResult.value.changes, config);
      let exchangeDelta = windowDelta;
      if (exchange && !sameCheckpoint(exchange.descriptor, before.descriptor)) {
        const result = await compareCheckpointFormats(cwd, exchange.descriptor, descriptor, options);
        if (result.status !== "ok") throw await classifyFailure("comparing exchange", result, "exchange_comparison", exchange.descriptor.kind === "raw" && descriptor.kind === "raw");
        exchangeDelta = checkpointDelta(result.value.changes, config);
      }
      return { windowDelta, exchangeDelta };
    });
    return {
      evidenceMethod: "snapshot",
      // A raw baseline that replaced a proven Git loss discloses its own
      // coverage from the durable note that committed it, rather than implying
      // snapshot coverage for the whole window.
      ...(before.descriptor.kind === "raw" && input.evidence?.reviewEvidenceNotes?.includes(input.lostGitBaselineReplacementNote)
        ? { evidenceCoverageNotice: input.lostGitBaselineReplacementNote }
        : before.toolOnlyHistory ? { evidenceCoverageNotice: TOOL_ONLY_HISTORY_NOTICE } : {}),
      workspaceChanges: windowDelta.changes, exchangeWorkspaceChanges: exchangeDelta.changes,
      windowPatch: windowDelta.patch, exchangePatch: exchangeDelta.patch,
      snapshotOmissions: [], snapshotOmissionsTruncated: false, ownershipTransferred: false,
      reviewedBaseline: { kind: "checkpoint", descriptor, cwd, capturedAt: new Date().toISOString(), ...(before.toolOnlyHistory ? { toolOnlyHistory: true } : {}) },
      evidenceRoot,
      ...(evidenceRoots !== undefined ? { evidenceRoots } : {}),
      frozenCandidateAfter,
      releaseOrphan,
    };
  } catch (error) { return rethrowAfterRelease(error, releaseOrphan); }
}

/** Compare two frozen records; a Git/raw pair is a typed incompatibility, never a trusted delta. */
async function compareCheckpointFormats(
  cwd: string, before: ReviewCheckpointDescriptor, after: ReviewCheckpointDescriptor, options: Parameters<typeof compareReviewCheckpoints>[3],
): Promise<Awaited<ReturnType<typeof compareReviewCheckpoints>> | { status: "failed"; reason: "incompatible_checkpoint_formats" | typeof GIT_SYMLINK_TARGET_UNREPRESENTABLE; detail: string }> {
  if (before.kind !== after.kind) {
    return { status: "failed", reason: "incompatible_checkpoint_formats", detail: `${before.kind} baseline cannot be compared with a ${after.kind} after-checkpoint` };
  }
  const result = await compareReviewCheckpoints(cwd, before, after, options);
  // Only this one explicit Git-pair refusal is typed; the path is not exposed.
  // Every other raw_checkpoint_failed keeps its own classification.
  if (before.kind === "git" && result.status === "failed" && result.reason === "raw_checkpoint_failed"
    && result.detail.startsWith(GIT_SYMLINK_TARGET_REFUSAL_PREFIX)) {
    return { status: "failed", reason: GIT_SYMLINK_TARGET_UNREPRESENTABLE, detail: "tracked symlink target is not valid UTF-8" };
  }
  return result;
}

function sameGitDescriptor(a: GitCheckpointDescriptor, b: GitCheckpointDescriptor): boolean {
  return (
    a.format === b.format &&
    a.windowId === b.windowId &&
    a.armId === b.armId &&
    a.gitDir === b.gitDir &&
    a.base === b.base &&
    a.ref === b.ref &&
    a.objectFormat === b.objectFormat &&
    a.digest === b.digest
  );
}

function gitReviewFailure(context: string, outcome: { reason?: string; detail?: string }): Error {
  const reason = outcome.reason ? ` (${outcome.reason})` : "";
  const detail = outcome.detail ? `: ${outcome.detail}` : "";
  return checkpointError(outcome, `review gate: ${context} failed${reason}${detail}; refusing to fall back to a workspace snapshot`);
}

/**
 * Release a legacy Git after-checkpoint through the same verified release the
 * unified checkpoint uses: the owned record is loaded and verified first, and
 * only a fully verified record's pin is released, with the identical base-commit
 * and arm-generation owner proofs and the same per-window lock ordering. No
 * proof is weakened — an unverifiable or mismatched record keeps its pin.
 */
async function releaseGitReviewPin(cwd: string, descriptor: GitCheckpointDescriptor): Promise<void> {
  await releaseCheckpoint(cwd, { kind: "git", checkpoint: descriptor }, undefined);
}

/**
 * Runs this run's ephemeral after-checkpoint cleanup and then rethrows the
 * original error. The cleanup is the shared warning-only release, so the
 * original failure keeps its own identity: a cleanup problem is a warning,
 * never a replacement error and never a silently orphaned record.
 * Nothing is released while the error says a Git child may still be live.
 * Never returns normally.
 */
export async function rethrowAfterRelease(error: unknown, release?: () => Promise<void>): Promise<never> {
  if (!isCleanupUnconfirmed(error)) await release?.();
  throw error;
}

export async function settleGitReview(input: {
  cwd: string;
  before: GitCheckpointBaseline;
  exchangeBefore?: ReviewBaseline;
  config: ReviewGateConfig;
  signal?: AbortSignal;
  /** Notice channel for a failed ephemeral release; see {@linkcode releaseEphemeralCheckpoint}. */
  warn?: (message: string) => void | Promise<void>;
  observation?: ReviewObservation;
}): Promise<SettledBaseline> {
  const { cwd, before, config, signal } = input;
  const options = signal ? { signal } : undefined;
  // Verify every distinct before descriptor BEFORE arming the after
  // checkpoint: a missing pin or corrupted record fails closed with no new
  // state created.
  const beforeLoaded = await loadGitCheckpoint(cwd, before.descriptor, options);
  if (beforeLoaded.status !== "ok") {
    throw settleGitFailure("verifying the Git review baseline", beforeLoaded, signal, "baseline_verification");
  }
  const exchangeBaseline = input.exchangeBefore?.kind === "git" ? input.exchangeBefore : undefined;
  if (exchangeBaseline && !sameGitDescriptor(exchangeBaseline.descriptor, before.descriptor)) {
    const exchangeLoaded = await loadGitCheckpoint(cwd, exchangeBaseline.descriptor, options);
    if (exchangeLoaded.status !== "ok") {
      throw settleGitFailure("verifying the Git exchange baseline", exchangeLoaded, signal, "baseline_verification");
    }
  }
  // Arm exactly ONE new checkpoint with a unique safe per-generation id. The
  // shared Git after-capture owns the capture deadline and its late cleanup.
  const armed = await observeReviewPhase({
    observation: input.observation, event: "review.capture", reason: "settlement", signal,
    describe: (value) => describeCapture(value, signal),
  }, () => captureReviewAfterCheckpoint(cwd, randomUUID(), { kind: "git", checkpoint: before.descriptor },
    { ...options, reviewCaptureTimeoutMs: config.reviewCaptureTimeoutMs }));
  if (armed.status !== "ok") throw settleGitFailure("arming the Git after-checkpoint", armed, signal, "settlement_capture");
  if (armed.value.kind !== "git") throw new Error("review gate: the Git after-capture did not yield a Git checkpoint");
  const afterDescriptor = armed.value.checkpoint;
  const releaseOrphan = releaseEphemeralCheckpoint(
    () => releaseGitReviewPin(cwd, afterDescriptor),
    "releasing the ephemeral Git after-checkpoint pin",
    input.warn,
  );
  try {
    const { windowDelta, exchangeWorkspaceChanges, exchangePatch } = await observeReviewPhase({
      observation: input.observation, event: "review.compare", reason: "comparison", signal,
      describe: (value) => describeComparison(value.windowDelta.changes),
    }, async () => {
      // Frozen-to-frozen window comparison against the single after descriptor.
      const windowReport = await compareGitCheckpoints(cwd, before.descriptor, afterDescriptor, options ?? {}, true);
      if (windowReport.status !== "ok") {
        throw settleGitFailure("comparing the Git review baseline to the frozen after-checkpoint", windowReport, signal, "window_comparison");
      }
      // buildGitReviewDelta is a documented fail-closed thrower (invalid limits,
      // malformed comparison report, duplicate changed path); the catch below
      // reclaims the freshly armed pin for any such post-arm failure.
      const windowDelta = buildGitReviewDelta(windowReport.value, {
        maxFileBytes: config.maxFileBytes,
        maxSnapshotBytes: config.maxSnapshotBytes,
        maxPatchBytes: config.maxPatchBytes,
      });

      // The active exchange is compared against the SAME frozen after descriptor;
      // when it shares the window baseline the already-computed delta is reused.
      let exchangeWorkspaceChanges = windowDelta.changes;
      let exchangePatch: PatchBuildResult | undefined;
      if (exchangeBaseline && !sameGitDescriptor(exchangeBaseline.descriptor, before.descriptor)) {
        const exchangeReport = await compareGitCheckpoints(cwd, exchangeBaseline.descriptor, afterDescriptor, options ?? {}, true);
        if (exchangeReport.status !== "ok") {
          throw settleGitFailure("comparing the Git exchange baseline to the frozen after-checkpoint", exchangeReport, signal, "exchange_comparison");
        }
        const exchangeDelta = buildGitReviewDelta(exchangeReport.value, {
          maxFileBytes: config.maxFileBytes,
          maxSnapshotBytes: config.maxSnapshotBytes,
          maxPatchBytes: config.maxPatchBytes,
        });
        exchangeWorkspaceChanges = exchangeDelta.changes;
        exchangePatch = exchangeDelta.patch;
      }
      return { windowDelta, exchangeWorkspaceChanges, exchangePatch };
    });

    const reviewedBaseline: GitCheckpointBaseline = {
      kind: "git",
      descriptor: afterDescriptor,
      cwd,
      capturedAt: new Date().toISOString(),
    };
    return {
      evidenceMethod: "snapshot",
      workspaceChanges: windowDelta.changes,
      exchangeWorkspaceChanges,
      windowPatch: windowDelta.patch,
      exchangePatch,
      // The checkpoint is complete by construction; there are no snapshot
      // omissions to report for a verified Git baseline.
      snapshotOmissions: [],
      snapshotOmissionsTruncated: false,
      ownershipTransferred: false,
      reviewedBaseline,
      releaseOrphan,
    };
  } catch (error) {
    // Any post-arm failure must never orphan the freshly armed pin: the shared
    // release reclaims it when it can and otherwise warns while retaining the
    // record, so the original failure is what the caller sees.
    return rethrowAfterRelease(error, releaseOrphan);
  }
}

export async function settleSnapshotReview(input: ReviewRunInput): Promise<SettledBaseline> {
  const before = legacySnapshotOf(input.before);
  // #193: the settle capture reuses verified facts from the newest completed
  // same-root baseline this run already holds — the active exchange's
  // baseline (the prior settle's reviewed snapshot) when present, otherwise
  // the review's own `before` baseline. Only completed captures are ever
  // passed; the helper still enumerates and stats every current path,
  // re-verifies each reused record against the live entry without following
  // symlinks, and recomputes every retain/omit decision against the current
  // limits, so paths changed between that baseline and settle are fully
  // inspected exactly as a fresh capture would inspect them.
  const exchangeBaseline = input.window?.activeExchange?.baseline;
  if (exchangeBaseline && isReviewBaseline(exchangeBaseline) && exchangeBaseline.kind === "git") {
    // A mixed-kind window state would make the next restore fail closed; a
    // snapshot settle must not silently ignore the Git exchange baseline.
    throw new Error(
      "review gate: a Git exchange baseline cannot be settled through the workspace-snapshot pipeline; refusing to fall back to a synthetic snapshot",
    );
  }
  const exchangeBefore = exchangeBaseline && isReviewBaseline(exchangeBaseline)
    ? (exchangeBaseline.kind === "snapshot" ? exchangeBaseline.snapshot : undefined)
    : undefined;
  if (resolve(before.cwd) !== resolve(input.cwd)
    || (exchangeBefore && resolve(exchangeBefore.cwd) !== resolve(input.cwd))) {
    throw new Error("review gate: snapshot baseline root mismatch");
  }
  const after = input.preparedSnapshots?.after ?? await observeReviewPhase({
    observation: input.observation, event: "review.capture", reason: "settlement", signal: input.signal,
    describe: () => ({ outcome: "succeeded" }),
  }, () => acquireReviewWorkspaceSnapshot(input.cwd, input.config, input.signal, exchangeBefore ?? before));
  // A prepared pair's own comparison is reused; only a genuinely distinct
  // exchange baseline needs a second comparison against the same after-state.
  const { workspaceChanges, exchangeWorkspaceChanges } = await observeReviewPhase({
    observation: input.observation, event: "review.compare", reason: "comparison", signal: input.signal,
    describe: (value) => describeComparison(value.workspaceChanges),
  }, async () => {
    const workspaceChanges = input.preparedSnapshots?.changes ?? compareSnapshots(before, after);
    const exchangeWorkspaceChanges = exchangeBefore && exchangeBefore !== before ? compareSnapshots(exchangeBefore, after) : workspaceChanges;
    return { workspaceChanges, exchangeWorkspaceChanges };
  });
  return {
    evidenceMethod: "snapshot",
    ...(input.preparedSnapshots?.toolOnlyHistory ? { evidenceCoverageNotice: TOOL_ONLY_HISTORY_NOTICE } : {}),
    workspaceChanges,
    // A basis older than the previous response would credit that work to this one.
    ...(exchangeBaseline?.kind === "snapshot" && exchangeBaseline.exchangeUnmeasured
      ? { exchangeUnmeasured: true as const, exchangeWorkspaceChanges: [],
        exchangePatch: { patch: EXCHANGE_DELTA_NOT_MEASURED, truncated: false, omitted: [] } }
      : { exchangeWorkspaceChanges }),
    snapshotOmissions: after.omissions,
    snapshotOmissionsTruncated: after.omissionsTruncated,
    ownershipTransferred: false,
    reviewedBaseline: { kind: "snapshot", snapshot: after },
  };
}

/** Typed checkpoints supply included in-root after-values. Excluded evidence
 * candidates use one separately frozen pre-checkpoint value, shared by window
 * and exchange comparisons; neither kind is reread after the checkpoint.
 * External side effects retain their separate live capture path.
 */
export async function collectSettledEvidence(
  evidence: EvidenceState, cwd: string, config: ReviewGateConfig,
  frozenChanges: ChangedFile[], exchangeSequence?: number, typed = false,
  frozenCandidateAfter?: Map<string, FileSnapshot>, evidenceRoot?: string | readonly string[],
): Promise<ChangedFile[]> {
  const options = { maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes };
  if (!typed || !frozenCandidateAfter) return collectEvidenceChanges(evidence, cwd, options, exchangeSequence);
  // Every accepted spelling of the reviewed workspace is an in-workspace root: a
  // checkpoint's verified root and the process's lexical cwd name one directory
  // when an ancestor is a symlink, and a candidate under either is compared
  // against the workspace, never reported as an external side effect.
  const roots = typeof evidenceRoot === "string" ? workspaceRootSpellings(evidenceRoot) : evidenceRoot ?? workspaceRootSpellings(cwd);
  const inside = (absolute: string): string | undefined => insideWorkspaceRoots(absolute, roots);
  const changed = new Map(frozenChanges.map((change) => [change.path, change]));
  const inRoot = [...evidence.candidates.values()].flatMap((candidate) => {
    const path = inside(candidate.absolutePath);
    const baseline = exchangeSequence === undefined ? candidate.baseline : candidate.exchangeBaselines.get(exchangeSequence)?.snapshot;
    if (!path || !baseline) return [];
    const change = changed.get(path);
    if (change) return [change];
    const after = frozenCandidateAfter.get(candidate.absolutePath);
    const sideEffect = after && compareToolPathSnapshots(
      { ...baseline, relativePath: path }, { ...after, relativePath: path },
    );
    return sideEffect ? [sideEffect] : [];
  });
  const external = new Map([...evidence.candidates].filter(([, candidate]) => inside(candidate.absolutePath) === undefined));
  const externalChanges = await collectEvidenceChanges({ ...evidence, candidates: external }, cwd, options, exchangeSequence);
  return mergeChanges(inRoot, externalChanges);
}

export function splitReviewChanges(
  workspaceChanges: ChangedFile[],
  evidenceChanges: ChangedFile[],
): { changes: ChangedFile[]; workspaceChanges: ChangedFile[]; evidenceChanges: ChangedFile[]; sideEffectChanges: ChangedFile[] } {
  const workspacePathSet = new Set(workspaceChanges.map((change) => change.path));
  return {
    changes: mergeChanges(workspaceChanges, evidenceChanges),
    workspaceChanges,
    evidenceChanges,
    sideEffectChanges: evidenceChanges.filter((change) => !workspacePathSet.has(change.path)),
  };
}

function mergeChanges<T extends { path: string }>(workspaceChanges: T[], evidenceChanges: T[]): T[] {
  const byPath = new Map<string, T>();
  for (const change of workspaceChanges) {
    byPath.set(change.path, change);
  }
  for (const change of evidenceChanges) {
    if (!byPath.has(change.path)) {
      byPath.set(change.path, change);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}
