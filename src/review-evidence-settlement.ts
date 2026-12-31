import { lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { syncReviewWindowArtifacts } from "./bundle";
import { BINARY_SAMPLE_BYTES, looksBinary, compareSnapshots, createPathSnapshot, type ChangedFile, type FileSnapshot, type SnapshotOmission, type WorkspaceSnapshot } from "./capture";
import {
  RAW_CHECKPOINT_DAMAGE_PREFIX,
  captureRawReviewCheckpointAfterGitLoss,
  captureReviewAfterCheckpoint,
  captureReviewCheckpoint,
  compareReviewCheckpoints,
  loadReviewCheckpoint,
  locallyArmedGitWorkspace,
  matchesLocallyArmedGitWorkspace,
  releaseReviewCheckpoint,
  reviewCheckpointGitAbsenceSync,
  reviewCheckpointWorkspaceRoot,
  type ReviewCheckpointDescriptor,
  type ReviewCheckpointChange,
  type ReviewCheckpointScope,
  type ReviewCheckpointState,
} from "./review-checkpoint";
import { buildUnifiedPatch, type PatchBuildResult } from "./diff";
import { collectEvidenceChanges, compareToolPathSnapshots, recordReviewEvidenceNote, redactOutsideSnapshot, type EvidenceState } from "./evidence";
import { isCleanupUnconfirmed } from "./checkpoint/errors";
import { GitCheckpointError, compareGitCheckpoints, loadGitCheckpoint, type GitCheckpointDescriptor } from "./git-checkpoint";
import { buildGitReviewDelta } from "./git-review-delta";
import type { ReviewGateConfig } from "./config";
import { completeActiveExchange, isReviewBaseline, type GitCheckpointBaseline, type UnifiedReviewBaseline, type ReviewBaseline, type ReviewExchangeContext, type ReviewWindow } from "./state";
import { CAPTURE_TIMEOUT_REASON, describeReviewCheckpointFailure, reviewCaptureTimeoutDetail } from "./review-checkpoint-failure";
import { startReviewCaptureDeadline } from "./review-capture-deadline";
import { relativeByFullName } from "./short-names";
import { isLostLocalGitReviewCheckpoint } from "./review-checkpoint-transition";
import {
  acquireReviewWorkspaceSnapshot,
  ephemeralCheckpointReleaseWarning,
  isEligibleReviewCaptureFailure,
  unansweredMutations,
  primaryEvidencePolicy,
  evidenceMethodNotice,
  retainedToolChanges,
  latchPrimarySnapshotFallback,
  primaryFallbackUserWarning,
  primarySessionFallbackNotice,
  toolReviewBaseline,
  hasCapturedPrimaryActivity,
  ReviewEvidenceCaptureFailure,
  PRIMARY_SNAPSHOT_RECOVERED_USER_NOTE,
  PRIMARY_TOOLS_ONLY_USER_NOTE,
  PRIMARY_TOOLS_ONLY_USER_WARNING,
  TOOLS_ONLY_LABEL,
  TOOL_ONLY_HISTORY_NOTICE,
  type ReviewEvidenceMethod,
} from "./review-evidence";
import { describeCapture, describeComparison, observeReviewPhase, type ReviewObservation } from "./review-observation";
import { combineTokenUsage } from "./usage";
import type { AskReviewerInput, ExactChangeInput, ExactChangeOnly, ReviewRunInput } from "./review";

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
type EvidenceOutcome = { status?: string; reason?: string; detail?: string; evidenceCaptureFailure?: unknown;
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
class ReviewEvidenceUnavailable extends Error {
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
class ReviewGitBaselineLost extends Error {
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
class ReviewRunCancelled extends Error {
  constructor() {
    super("review gate: the review was cancelled while capturing review evidence");
    this.name = "ReviewRunCancelled";
  }
}

/** Mark a kept snapshot basis that predates work already reviewed (#1286, #1348). The original object is not changed. */
function withUnmeasuredExchange(basis: ReviewBaseline): ReviewBaseline {
  return basis.kind === "snapshot" ? { ...basis, exchangeUnmeasured: true } : basis;
}

/** Settle on the exact patch alone; `basis` stays the comparison basis for later rounds (#1286). */
function settleExactChangeOnly(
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
function boundedEvidenceReason(reason: unknown, fallback = "unknown"): string {
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : fallback;
}

/** The directory a checkpoint descriptor was verified at, in its own spelling. A
 * Git descriptor records no workspace path of its own; only a locally armed one
 * carries the arm-time root. */
function descriptorWorkspaceRoot(descriptor: ReviewCheckpointDescriptor): string | undefined {
  return descriptor.kind === "raw" ? descriptor.root : locallyArmedGitWorkspace(descriptor.checkpoint)?.root;
}
/**
 * The accepted spellings of ONE reviewed workspace. A process can reach a
 * directory through a symlinked ancestor while a tool names a file inside that
 * same directory by its canonical absolute path, so the lexical cwd and a
 * checkpoint's verified root are two names for one workspace. A candidate under
 * either spelling is an in-workspace file, never an external side effect.
 */
function workspaceRootSpellings(...roots: Array<string | undefined>): string[] {
  return [...new Set(roots.filter((root): root is string => root !== undefined).map((root) => resolve(root)))];
}
/** The workspace-relative label of `absolutePath` under any accepted root spelling. */
function insideWorkspaceRoots(absolutePath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const path = relativeByFullName(root, absolutePath);
    if (path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) return path.split(sep).join("/");
  }
  return undefined;
}

function typedCheckpointBaselineOf(value: WorkspaceSnapshot | ReviewBaseline | undefined): UnifiedReviewBaseline | null {
  return isReviewBaseline(value) && value.kind === "checkpoint" ? value : null;
}

function typedGitBaselineOf(value: WorkspaceSnapshot | ReviewBaseline | undefined): GitCheckpointBaseline | null {
  return isReviewBaseline(value) && value.kind === "git" ? value : null;
}

function legacySnapshotOf(value: WorkspaceSnapshot | ReviewBaseline): WorkspaceSnapshot {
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
function checkpointError(outcome: { reason?: string }, message: string): Error {
  return outcome.reason === "cleanup_unconfirmed" ? new GitCheckpointError(message, "cleanup_unconfirmed") : new Error(message);
}

/** The capture helper's abort-classified exception under this run's signal. */
function isCaptureAbort(signal: AbortSignal | undefined, error: unknown): boolean {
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
function isCancelledCapture(signal: AbortSignal | undefined, captured: EvidenceOutcome): boolean {
  return isProvenCancellation(signal, captured)
    || (signal?.aborted === true && reviewCaptureTimeoutDetail(captured) !== undefined);
}

/** A checkpoint operation's own typed cancellation outcome. */
function isAbortClassifiedResult(value: unknown): boolean {
  return typeof value === "object" && value !== null
    && (value as { status?: unknown }).status === "failed"
    && (value as { reason?: unknown }).reason === "aborted";
}

function settleCheckpointFailure(context: string, result: EvidenceOutcome, signal: AbortSignal | undefined, operation: ReviewEvidenceOperation, rawReadOnly = false): Error {
  return isProvenCancellation(signal, result) ? new ReviewRunCancelled() : evidenceOperationFailure(operation, context, result, checkpointFailure(context, result), rawReadOnly);
}

/** Git-variant counterpart of `settleCheckpointFailure`. */
function settleGitFailure(context: string, outcome: EvidenceOutcome, signal: AbortSignal | undefined, operation: ReviewEvidenceOperation): Error {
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

async function releaseCheckpoint(cwd: string, descriptor: ReviewCheckpointDescriptor, scope: ReviewCheckpointScope | undefined): Promise<void> {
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
function releaseEphemeralCheckpoint(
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
async function awaitNativeCheckpointSettlement(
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

async function settleCheckpointReview(input: {
  cwd: string; before: UnifiedReviewBaseline; exchangeBefore?: ReviewBaseline;
  config: ReviewGateConfig; signal?: AbortSignal; evidence?: EvidenceState;
  scope?: ReviewCheckpointScope;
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
        LOST_GIT_BASELINE_FAILURE,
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
        return new ReviewGitBaselineLost({ ...LOST_GIT_BASELINE_FAILURE, operation },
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
      ...(before.descriptor.kind === "raw" && input.evidence?.reviewEvidenceNotes?.includes(LOST_GIT_BASELINE_REPLACEMENT_NOTE)
        ? { evidenceCoverageNotice: LOST_GIT_BASELINE_REPLACEMENT_NOTE }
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

async function settleGitReview(input: {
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

async function settleSnapshotReview(input: ReviewRunInput): Promise<SettledBaseline> {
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

// ---------------------------------------------------------------------------
// #193 slice D: baseline settle — one frozen "after" per review run.
//
// A Git checkpoint baseline settles through exactly ONE new checkpoint armed
// for this run: the before descriptor is verified (pin present, record
// digest intact) BEFORE arming, and both the window and the active-exchange
// comparisons are made frozen-to-frozen against that single after descriptor.
// No full-root workspace snapshot is taken and the live state is never
// inspected twice. Every Git uncertainty fails closed with a descriptive
// error instead of falling back to a synthetic snapshot. Legacy snapshot
// inputs keep the existing settle semantics unchanged.

/** The policy is copied at invocation entry. It never follows a live settings toggle. */
export async function settleReviewEvidence(
  input: ReviewRunInput,
  options: { deferRecoveredBaselinePromotion?: boolean; preserveWindowBaseline?: boolean; adoptReplacementBaseline?: boolean; requireBeforeFallbackPromotion?: () => void } = {},
): Promise<SettledBaseline | UnavailableEvidence> {
  input.signal?.throwIfAborted();
  const policy = { ...(input.evidencePolicy ?? primaryEvidencePolicy(input.config)) };
  // The exchange this run consumes is bound before verification can yield: a
  // descriptor proves the loss of a checkpoint, not ownership of every exchange
  // that later references it, so a newer exchange inheriting the same lost
  // descriptor is never adopted as this run's interval.
  const boundExchange = input.window?.activeExchange;
  const boundExchangeBaseline = boundExchange?.baseline;
  const boundExchangeCount = input.window?.exchanges.length;
  const beforeKind = isReviewBaseline(input.before) ? input.before.kind : "snapshot";
  for (const baseline of [input.window?.baseline, input.window?.activeExchange?.baseline]) {
    if (!baseline) continue;
    if (baseline.kind !== beforeKind) throw new Error("review gate: mixed evidence baseline kinds");
    if (baseline.kind !== "snapshot" && baseline.cwd !== input.cwd) throw new Error("review gate: evidence baseline root mismatch");
  }
  if (input.preparedSnapshots) {
    const pair = input.preparedSnapshots;
    if (beforeKind !== "snapshot" || pair.before !== legacySnapshotOf(input.before) || pair.before === pair.after
      || resolve(pair.before.cwd) !== resolve(input.cwd) || resolve(pair.after.cwd) !== resolve(input.cwd)
      || !(pair.before.files instanceof Map) || !(pair.after.files instanceof Map)
      || (pair.changes !== undefined && !Array.isArray(pair.changes))
      || ![input.config.maxFileBytes, input.config.maxSnapshotBytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("review gate: invalid prepared snapshot roots or basis");
    }
  }
  const toolBaseline = isReviewBaseline(input.before) && input.before.kind === "tool" ? input.before : undefined;
  if (toolBaseline && toolBaseline.cwd !== input.cwd) throw new Error("review gate: tool evidence basis root mismatch");
  // The ordinary #803 Primary session-latch condition. A staged Git-loss
  // settlement evaluates it at its own guarded commit instead, so a cancelled
  // or refused settlement never latches Tools only for the session.
  const primarySessionLatchDue = (): boolean => policy.scope === "primary" && policy.snapshotFailureFallback
    && policy.session !== undefined && policy.session.primarySnapshotFallback !== true;
  const tools = async (fallback: boolean, basis?: ReviewBaseline, coverageNotice?: string, userNote?: string, deferBaselinePromotion = false, failure?: ReviewEvidenceFailure,
    local: { cause?: string; alreadyWarned?: boolean; noSessionLatch?: boolean; deferSessionLatch?: boolean } = {}): Promise<SettledBaseline> => {
    input.signal?.throwIfAborted();
    // A session-latched Primary fallback is ordinary Tools only labeled with
    // its provenance (#465); it never retries capture.
    const method: ReviewEvidenceMethod = fallback || policy.sessionFallback ? "tool-only-fallback" : "tool-only";
    if (!coverageNotice && basis?.kind === "checkpoint" && basis.toolOnlyHistory) coverageNotice = TOOL_ONLY_HISTORY_NOTICE;
    // #803: the typed cause is disclosed with its bounded operation/reason only.
    const cause = failure ? evidenceFallbackNotice(failure) : undefined;
    if (cause) coverageNotice = [cause, coverageNotice].filter(Boolean).join(" ");
    // The first eligible Primary fallback applies Tools only for the session
    // (runtime state only; configuration is never written). #758: a settlement
    // that already holds a sound verified replacement baseline for subsequent
    // work never latches the session — Tools only belongs to the gap, not to
    // every later turn.
    const sessionTransition = fallback && primarySessionLatchDue() && local.noSessionLatch !== true;
    if (!input.evidence?.events.some(event => event.phase !== "peer_message")) coverageNotice = [coverageNotice, "No structured tool observations were collected for this assessment; supplied summaries and context are claims, not verified actions or evidence of no effects."].filter(Boolean).join(" ");
    else if (policy.scope === "primary" && !unansweredMutations(input.evidence.events).next().done) {
      coverageNotice = [coverageNotice, "A mutation attempt has no matching tool result. Its outcome is unknown; do not assume success."].filter(Boolean).join(" ");
    }
    // A native fallback that had to REPLACE an unverifiable basis must not change
    // what a retry sees until the verdict is deliverable. The old checkpoint is
    // never reviewed, so the fresh tool basis is still returned as this run's
    // response basis — but publishing it to the window here would let a delivery
    // cancelled after rendering leave the retry looking at an ordinary Tools-only
    // baseline, which captures a post-edit checkpoint and can close the interval
    // as `no_initial_changes`. The native lane commits it at its own boundary.
    // There is no prompt-time marker on this path to preserve instead.
    // Capture-capable native responses stay in the same tools method even if a
    // historical checkpoint verified. Never use it as the response's tool basis.
    const stageNativeFallback = fallback && (basis === undefined || input.nativeToolEvidence !== undefined)
      && options.deferRecoveredBaselinePromotion === true
      && input.onDetachedCheckpointSettlement !== undefined;
    const baseline = (stageNativeFallback && basis?.kind !== "tool" ? undefined : basis)
      ?? toolReviewBaseline(input.cwd, fallback || policy.sessionFallback === true);
    // Preserve a valid historical basis; never reset current work or write config here.
    // A staged recovery defers this mutation until its cancellation boundary succeeds.
    const promoteBaseline = (): void => {
      if (!input.window) return;
      input.window.baseline = baseline;
      if (input.window.activeExchange && input.window.activeExchange.baseline?.kind !== baseline.kind) input.window.activeExchange.baseline = baseline;
    };
    if (!fallback && !deferBaselinePromotion) promoteBaseline();
    const methodNotice = `${evidenceMethodNotice(method)}${coverageNotice ? ` ${coverageNotice}` : ""}`;
    // Primary (#465): a concise local user warning. A fallback transition warns
    // whether or not work needs review; a session-latched fallback already
    // warned at that one transition; an explicit Tools only notice labels an
    // actual review only. Worker notice text and timing are unchanged.
    const primary = policy.scope === "primary";
    if (!primary) await input.notify?.(methodNotice);
    // A queued failure was warned at its origin; only a still-pending session
    // transition (never latched there) needs its mandatory warning here.
    else if (fallback && !(local.alreadyWarned && !sessionTransition)) {
      const reviewClearAvailable = input.nativeToolEvidence === undefined;
      await input.notify?.(failure ? primaryEvidenceFallbackWarning(failure, sessionTransition, local.cause, reviewClearAvailable)
        : primaryFallbackUserWarning(sessionTransition, reviewClearAvailable));
    }
    if (fallback) {
      // #803: the warning is an await boundary. A cancellation there commits
      // no fallback basis and no session latch. A paused exchange settles
      // against its own basis, so its fallback never moves the cumulative
      // window boundary.
      input.signal?.throwIfAborted();
      if (!deferBaselinePromotion && !options.preserveWindowBaseline && !stageNativeFallback) {
        // The warning above is also where newer work can arm another exchange on
        // this window. Promoting into the CURRENT window and latching the session
        // for a run that no longer owns its exchange would move a basis this run
        // never reviewed, so the bound generation is re-proved first.
        options.requireBeforeFallbackPromotion?.();
        promoteBaseline();
      }
    }
    // Latch only after the mandatory local warning and cancellation check. A
    // staged settlement latches at the commit that actually keeps its basis.
    if (sessionTransition && local.deferSessionLatch !== true) latchPrimarySnapshotFallback(policy.session);
    const kept = input.window?.activeExchange?.baseline ?? baseline;
    return { evidenceMethod: method, evidenceCoverageNotice: coverageNotice, workspaceChanges: [], exchangeWorkspaceChanges: [],
      snapshotOmissions: [], snapshotOmissionsTruncated: false, ownershipTransferred: false,
      // Staged, not published: the native lane pairs the window with this basis
      // only once the transmission is recorded, so it reports that staged basis.
      // A staged promotion an OWNING caller commits is reported the same way:
      // the verdict's response basis must be the basis the window actually ends
      // up carrying, never the checkpoint it superseded — recording the superseded
      // one would arm a response exchange of a different kind than the window's
      // own basis. A consultation mutates nothing and keeps the window's basis.
      reviewedBaseline: stageNativeFallback || (fallback && deferBaselinePromotion && options.preserveWindowBaseline !== true)
        ? baseline
        // #1348: an isolated worker's fallback keeps a snapshot older than the
        // work it just assessed, so the next response's own delta is unknown.
        : fallback && policy.scope === "worktree" ? withUnmeasuredExchange(kept) : kept,
      // A staged NATIVE fallback gets no shared promotion callback at all. The
      // lane commits the basis itself, with the recorded transmission: handing
      // `runReviewSettled` a promotion here would publish the Tools-only basis
      // before the reviewer runs, so a delivery cancelled after rendering would
      // leave the retry on an ordinary Tools-only basis instead of the retained
      // checkpoint it must re-verify. `reviewedBaseline` above is the basis that
      // lane commits, and only with a deliverable verdict.
      ...(deferBaselinePromotion && input.window && !stageNativeFallback ? { promoteBaseline } : {}),
      ...(primary && !fallback && !policy.sessionFallback ? { reviewMethodNotice: `${PRIMARY_TOOLS_ONLY_USER_WARNING}${userNote ? ` ${userNote}` : ""}` } : {}),
      ...(primary ? { primaryToolChangeGate: true as const } : {}),
      ...(failure ? { evidenceFailure: failure } : {}) };
  };
  /**
   * #803: the one disposition for a typed review-evidence failure. Fallback On
   * reviews retained observations with Tools only; a baseline that failed its
   * own verification is never kept as the response basis, so a fresh fallback
   * tool basis replaces it (never a new snapshot). Fallback Off runs no
   * reviewer and records nothing: it warns and returns the typed outcome.
   */
  const evidenceUnavailable = async (failure: ReviewEvidenceFailure, verifiedBasis: ReviewBaseline | undefined, cause?: string): Promise<SettledBaseline | UnavailableEvidence> => {
    input.signal?.throwIfAborted();
    if (policy.snapshotFailureFallback) {
      let basis = failure.operation === "baseline_verification" ? undefined : verifiedBasis;
      // A failed capture or comparison may have invalidated an earlier proof:
      // re-verify every typed basis that could be handed back as the response basis.
      // The native lane keeps this read-only re-verification inside its detach
      // boundary: an abort settles the run while a stalled read is only
      // tracked by the owner. Warnings and window state stay outside it.
      const reverify = (): Promise<ReviewEvidenceUnavailable | undefined> => reverifyHistoricalBases([basis, input.window?.activeExchange?.baseline]);
      const detached = input.onDetachedCheckpointSettlement;
      const damaged = !basis ? undefined
        : detached === undefined ? await reverify()
          : await raceNativeDetachedWork(input.signal, reverify, async () => undefined, detached);
      if (damaged) { failure = damaged.failure; cause = damaged.localCause; basis = undefined; }
      return tools(true, basis, undefined, undefined, false, failure, { cause });
    }
    // The caller-local warning names the bounded, redacted cause; no reviewer
    // runs, so nothing here becomes reviewer-facing.
    const warning = evidenceUnavailableWarning(failure, cause);
    await input.notify?.(warning);
    input.signal?.throwIfAborted();
    return { evidenceUnavailable: failure, evidenceCoverageNotice: warning };
  };
  const reverifyHistoricalBases = async (bases: Array<ReviewBaseline | undefined>): Promise<ReviewEvidenceUnavailable | undefined> => {
    const seen = new Set<ReviewBaseline>();
    for (const basis of bases) {
      if (!basis || seen.has(basis) || (basis.kind !== "checkpoint" && basis.kind !== "git")) continue;
      seen.add(basis);
      const loaded = basis.kind === "checkpoint"
        ? await loadReviewCheckpoint(input.cwd, basis.descriptor, { signal: input.signal, scope: input.checkpointScope })
        : await loadGitCheckpoint(input.cwd, basis.descriptor, { signal: input.signal });
      if (loaded.status === "ok") continue;
      const error = basis.kind === "checkpoint"
        ? settleCheckpointFailure("re-verifying baseline", loaded, input.signal, "baseline_verification", basis.descriptor.kind === "raw")
        : settleGitFailure("re-verifying the Git review baseline", loaded, input.signal, "baseline_verification");
      if (!(error instanceof ReviewEvidenceUnavailable) || input.signal?.aborted) throw error;
      return error;
    }
    return undefined;
  };
  const legacyOrTypedBasis = (): ReviewBaseline => isReviewBaseline(input.before) ? input.before : { kind: "snapshot", snapshot: input.before };
  /**
   * #758: settle a window whose exact live-armed Git before-state is positively
   * lost. The lost interval is never given a substitute before-state: it keeps
   * its retained tool evidence and is disclosed as a gap — Tools only with the
   * snapshot-failure fallback On, warned and unreviewed with it Off — and the
   * loss is recorded in the window's durable review evidence either way.
   *
   * Only the run that owns the window's comparison boundary adopts a new basis,
   * and it is a raw-only capture bound to the canonical root the loss was proved
   * at: a repository that appeared since the probe, or a different root, is
   * refused (and any record it wrote released) rather than adopted. The capture
   * happens now, after this turn's writers stopped, and is staged exactly as the
   * existing tool-basis recovery stages its recovered capture: it becomes the
   * comparison basis for SUBSEQUENT work only, is never handed to the reviewer
   * as this interval's before-state, and follows the shared promotion,
   * cancellation, exchange-rollback and window-cleanup ownership rules. Nothing
   * is published before the mandatory warning and the owned-signal boundary
   * succeed, and every pre-commit exit releases it. If no verified replacement
   * exists, nothing is invented: the ordinary #803 disposition applies.
   */
  const lostGitReviewBaseline = async (
    failure: ReviewEvidenceFailure,
    detail: string,
    lostDescriptors: readonly ReviewCheckpointDescriptor[],
    /** The reload outcome the loss was proved from, reused verbatim when this
     * transition refuses to adopt a replacement. */
    lostOutcome: EvidenceOutcome,
  ): Promise<SettledBaseline | UnavailableEvidence> => {
    input.signal?.throwIfAborted();
    const window = input.window;
    const lostGit = lostDescriptors[0];
    if (lostGit?.kind !== "git") throw new Error("review gate: missing proved Git-loss descriptor");
    let cause = `the Git metadata this review window was armed in is gone, so its exact before-state for this work is lost (${detail})`;
    const mayRebase = window !== undefined
      && options.preserveWindowBaseline !== true && options.adoptReplacementBaseline === true;
    const lost = new Set(lostDescriptors);
    const provenLost = (baseline: ReviewBaseline | undefined): boolean => baseline !== undefined
      && baseline.kind === "checkpoint" && lost.has(baseline.descriptor);
    // Adopting a replacement transfers the window's cumulative comparison basis,
    // so only a window whose own cumulative basis carries the exact descriptor
    // proven lost may adopt one. A loss proved for an exchange's Git baseline
    // never re-baselines a window sitting on some other descriptor.
    const ownsWindowBasis = (): boolean => window !== undefined
      && window.baseline?.kind === "checkpoint" && window.baseline.descriptor === lostGit;
    // The bound exchange must still be the active one, with nothing completed
    // since it was bound, and its own baseline must still be proved lost.
    const ownsLiveExchange = (): boolean => window?.activeExchange === boundExchange
      && window?.exchanges.length === boundExchangeCount
      // The exact baseline object this run bound, not merely a baseline that is
      // proved lost: a newer exchange that inherited or re-armed the same lost
      // descriptor is still not this run's interval.
      && (boundExchange === undefined
        || (boundExchange.baseline === boundExchangeBaseline && provenLost(boundExchangeBaseline)));
    // The completion this run produced is recorded by the caller. Promotion and
    // rollback may act on that exact record only — never on another completion
    // that merely matches its sequence or position, and never on another owner's
    // or a replacement exchange's record.
    let completedGapExchange: ReviewExchangeContext | undefined;
    const ownsCumulativeBasis = (): boolean => ownsWindowBasis() && ownsLiveExchange();
    const requireLiveGapOwnership = (): void => {
      if (!ownsCumulativeBasis()) {
        throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
      }
    };
    // What this run owns also includes WHICH window the session reviews. A
    // manual settlement does not set the flag `/review-clear` checks, so that
    // command can detach this window object while a warning, a capture, or a
    // reviewer await is pending. A detached window still keeps whatever its own
    // settlement committed, but it never receives a replacement basis and its
    // verdict never reaches the session's current window. Absent, the run owns
    // the window it was given.
    const ownsReviewWindow = input.ownsReviewWindow ?? (() => true);
    const requireReviewWindow = (): void => {
      if (!ownsReviewWindow()) {
        throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
      }
    };
    // Tracked background work decides whether a replacement may be adopted at
    // all, and readiness is a live fact: it is sampled before the replacement is
    // captured and again immediately before either fallback disposition commits.
    const writerNotReady = (): boolean =>
      input.allowGitBaselineAdoption !== undefined && !input.allowGitBaselineAdoption();
    // The commit boundary of a staged gap. The exchange this run bound is still
    // live, the session still reviews this window, and this turn's tracked
    // writers are still stopped. `runReviewSettled` consults it immediately
    // before appending the gap exchange and again immediately before committing
    // it, so a fact that changed during artifact preparation or bundle
    // preparation stops the commitment instead of partly applying it.
    const requireGapCommitBoundary = (): void => {
      requireLiveGapOwnership();
      requireReviewWindow();
      if (writerNotReady()) {
        throw new Error("review gate: tracked background writer readiness was lost before the Git-loss gap committed");
      }
    };
    // A workspace that became a DIFFERENT directory after the loss was proved is
    // a refusal, never an unavailable replacement capture: neither fallback
    // disposition may replace the window's basis or settle its exchange at a
    // pathname that now points somewhere else. Checked before the capture and
    // again after every await that can warn, up to the commit itself.
    //
    // The arm-time device and inode cannot see the metadata itself coming back:
    // a `.git` restored during an await makes the window's exact Git before-state
    // readable again, so this settlement must keep verifying rather than throw
    // that coverage away on a forward-only basis. The check stays synchronous so
    // no new await can open between validation and commitment, and an entry that
    // cannot be read is never treated as proof of absence.
    //
    // A `.git` entry is not the only way a repository can enclose this workspace:
    // a BARE repository keeps its metadata directly in an ancestor, so there is no
    // entry here to find, while the strict after-capture still discovers it and
    // refuses the workspace. Its one cheap local signature is a `HEAD` entry in an
    // ancestor, which triggers the bounded strict discovery probe — ceiling
    // cleared, discovery across filesystem boundaries, and Git's exact
    // no-repository report as the only proof of absence.
    const requireArmedWorkspaceIdentity = (): void => {
      if (!matchesLocallyArmedGitWorkspace(input.cwd, lostGit.checkpoint)) {
        throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
      }
      const root = dirname(lostGit.checkpoint.gitDir);
      let bareSignature = false;
      for (let dir = root; ; dir = dirname(dir)) {
        let absent = false;
        try {
          absent = lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) === undefined;
        } catch {
          // An unreadable entry is not proof of absence.
        }
        if (!absent) {
          const cause = dir === root ? "root-local Git metadata reappeared" : "ancestor Git metadata appeared";
          throw new Error(`review gate: ${cause} or could not be checked before Git-loss settlement; retry baseline verification`);
        }
        try {
          if (lstatSync(join(dir, "HEAD"), { throwIfNoEntry: false }) !== undefined) bareSignature = true;
        } catch {
          // An unreadable entry is not proof of absence either.
          bareSignature = true;
        }
        if (dirname(dir) === dir) break;
      }
      if (bareSignature) {
        const probe = reviewCheckpointGitAbsenceSync(root);
        if (probe.kind !== "absent") {
          throw new Error("review gate: a bare Git repository appeared above the workspace or its absence could not be re-proved"
            + ` (${probe.kind}) before Git-loss settlement; retry baseline verification`);
        }
        // Synchronous execution excludes JavaScript callbacks, not an independent
        // filesystem writer: the probe can run for seconds, and a conclusive
        // absence result says nothing about whether the directory AT this path is
        // still the armed one. Re-prove the armed identity before returning.
        if (!matchesLocallyArmedGitWorkspace(input.cwd, lostGit.checkpoint)) {
          throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
        }
      }
    };
    // At the promotion boundary after the exchange was completed, no exchange may
    // be active at all, and the last completion must be the exact record this
    // run produced — never a newer one that took its place.
    const ownsCompletedExchange = (): boolean => window !== undefined
      && window.activeExchange === undefined
      && (boundExchange === undefined
        ? window?.exchanges.length === boundExchangeCount
        : completedGapExchange !== undefined && window.exchanges.at(-1) === completedGapExchange);
    if (mayRebase && !ownsCumulativeBasis()) {
      // Refused before any note, capture, staging or review: the window and its
      // exchange keep their own baselines, and the proven loss keeps the same
      // fail-closed verification disposition it had before this transition.
      throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
    }
    // The durable gap record belongs to a COMMITTED gap: only the guarded
    // settlement paths that actually consume the exchange or move the basis may
    // claim that the original interval stays uncovered. A refusal, a cancelled
    // pre-commit settlement, a consultation or a deferral never writes it, so a
    // later successful comparison against the original before-state can never
    // carry a false "cannot be compared" disclosure.
    const recordCommittedGap = (hasReplacement: boolean): void => {
      if (!input.evidence) return;
      recordReviewEvidenceNote(input.evidence, LOST_GIT_BASELINE_EVIDENCE_NOTE);
      recordReviewEvidenceNote(input.evidence, hasReplacement ? LOST_GIT_BASELINE_REPLACEMENT_NOTE : LOST_GIT_BASELINE_NO_REPLACEMENT_NOTE);
    };
    // The one deferral outcome. Readiness can be lost either before the
    // replacement is captured or during an awaited warning, and both times the
    // settlement must change nothing: no capture published, no basis moved, no
    // exchange closed, so the next review re-proves the same loss.
    const adoptionDeferred = async (): Promise<UnavailableEvidence> => {
      const warning = `WARNING: Review disabled: ${cause}. Review is deferred while tracked background work is still running or its readiness cannot be verified. No reviewer ran; the review window and exchange are kept for retry.`;
      await input.notify?.(warning);
      input.signal?.throwIfAborted();
      requireLiveGapOwnership();
      if (input.evidence) recordReviewEvidenceNote(input.evidence, LOST_GIT_BASELINE_DEFERRED_NOTE);
      return { evidenceUnavailable: failure, evidenceCoverageNotice: warning, noReviewReason: "git_loss_adoption_deferred" };
    };
    let committed = false;
    let cancelled = false;
    let released = false;
    let releaseForward: (() => Promise<void>) | undefined;
    let captureDeadline: ReturnType<typeof startReviewCaptureDeadline> | undefined;
    const abandon = async (): Promise<void> => {
      // Commitment alone owns the record away from this cleanup. A settlement
      // that was merely cancelled still has to release its private capture.
      if (committed || released) return;
      released = true;
      await releaseForward?.();
    };
    try {
      if (!mayRebase) {
        // A caller that adopts no replacement — a consultation (a reviewer
        // question, or a settlement that must keep the window's own basis) or an
        // owning run that is not authorized to re-baseline, such as the native
        // lane — discloses the loss and takes the ordinary #803 disposition
        // unchanged: fallback On obtains Tools-only evidence, fallback Off runs
        // no reviewer. It never closes the active exchange and never adopts a
        // forward-only replacement basis, so the loss stays provable for the next
        // owning review, and the shared settlement states this outcome once.
        const outcome = policy.snapshotFailureFallback
          ? await tools(true, undefined, LOST_GIT_BASELINE_GAP_NOTICE, undefined, true, failure, { cause, noSessionLatch: true })
          : await evidenceUnavailable(failure, undefined, cause);
        const recordNote = (note: string): void => {
          if (input.evidence) recordReviewEvidenceNote(input.evidence, note);
        };
        // Fallback eligibility is not proof of commitment: a cancellation or a
        // refused exchange can still follow, and the live evidence must never carry
        // a claim this run did not carry out. So the commitment note is written only
        // by the guarded promotion that performs it. Everything else records what is
        // already historical fact at this point — the evidence stop, a consultation
        // that mutates nothing, or a lane that owns its promotion elsewhere and to
        // which this settlement attributes nothing.
        if (isUnavailableEvidence(outcome)) {
          recordNote(LOST_GIT_BASELINE_UNADOPTED_NOTE);
          return outcome;
        }
        const requireBoundExchange = (): void => {
          if (!ownsLiveExchange()) {
            throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
          }
          requireReviewWindow();
        };
        // The warning is an await boundary, and this run completes whichever
        // exchange is live when the shared settlement reaches its completion
        // point. The loss belongs to the exchange this run BOUND, so adopting no
        // replacement never authorizes consuming a newer or re-armed exchange:
        // the guard runs again immediately before that completion.
        requireBoundExchange();
        const promote = options.preserveWindowBaseline === true ? undefined : outcome.promoteBaseline;
        if (promote === undefined) {
          recordNote(options.preserveWindowBaseline === true
            ? LOST_GIT_BASELINE_UNADOPTED_NOTE
            : LOST_GIT_BASELINE_NO_PROMOTION_NOTE);
        }
        return {
          ...outcome,
          checkGapExchangeBeforeCompletion: requireBoundExchange,
          promoteBaseline: promote === undefined ? undefined : (): void => {
            promote();
            recordNote(LOST_GIT_BASELINE_TOOLS_ONLY_COMMITTED_NOTE);
          },
        };
      }
      let forward: UnifiedReviewBaseline | undefined;
      // Not ready is not a failed capture: tracked background work must not
      // reach either fallback disposition, because both would settle the live
      // exchange or replace the basis the retry needs in order to prove the
      // loss. The run returns the typed deferral and changes nothing.
      if (writerNotReady()) return await adoptionDeferred();
      let refreshedCandidateBaselines: Map<string, FileSnapshot | undefined> | undefined;
      // Raw-only and bound to the directory the loss was proved at: the arm-time
      // device and inode must still be this workspace, and the dedicated
      // capture re-proves strict Git absence before it reads and again before
      // it publishes its record. The generic capturer is never used here — it
      // selects its backend from live Git discovery and would arm a repository
      // that appeared since the classification.
      requireArmedWorkspaceIdentity();
      // One budget covers the replacement and the per-file baselines that are
      // published with it: neither is usable as a basis without the other.
      captureDeadline = startReviewCaptureDeadline(input.config.reviewCaptureTimeoutMs, input.signal);
      const captureSignal = captureDeadline.signal;
      const captured = await observeReviewPhase({
        observation: input.observation, event: "review.capture", reason: "recovery", signal: input.signal,
        describe: (value) => describeCapture(value, input.signal),
      }, () => captureRawReviewCheckpointAfterGitLoss(input.cwd, randomUUID(), lostGit.checkpoint,
        { scope: input.checkpointScope, signal: captureSignal, reviewCaptureTimeoutMs: input.config.reviewCaptureTimeoutMs }));
      if (isCancelledCapture(input.signal, captured)) throw new ReviewRunCancelled();
      if (captured.status === "failed" && captured.reason === "cleanup_unconfirmed") {
        // An independent cleanup failure is not "no replacement was possible".
        // Stop rather than settle over an unconfirmed capture resource:
        // neither fallback disposition may commit a verdict, complete the
        // exchange, move the basis, or latch Tools only over it. The diagnostic
        // keeps its own identity and the next review re-proves the loss.
        throw checkpointError(captured, `review gate: the Git-loss replacement capture could not confirm its own cleanup; retry baseline verification (${captured.detail ?? "unconfirmed cleanup"})`);
      }
      const descriptor = captured.status === "ok" ? captured.value : undefined;
      if (descriptor?.kind === "raw") {
        // No `toolOnlyHistory`: this transition never states that a reviewer
        // assessed the gap, and a replacement can be committed without any
        // invocation at all. What it covers is disclosed by the neutral gap
        // notice now and by the durable note at publication.
        forward = { kind: "checkpoint", descriptor, cwd: input.cwd, capturedAt: new Date().toISOString() };
        // Cleanup only, and only while no owner holds the descriptor: the
        // shared release warns on an unconfirmed release, it never decides
        // this outcome and never replaces the loss itself.
        releaseForward = releaseEphemeralCheckpoint(
          () => releaseCheckpoint(descriptor.root, descriptor, input.checkpointScope),
          "releasing the replacement file-snapshot review baseline",
          input.notify,
        );
      } else {
        cause = descriptor
          ? `${cause}; the replacement capture did not yield a raw checkpoint at the proved workspace root, so it was refused`
          : `${cause}; no verified replacement snapshot could be captured (${describeReviewCheckpointFailure("replacement baseline capture", captured)})`;
        if (descriptor) {
          const refuse = releaseEphemeralCheckpoint(
            () => releaseCheckpoint(input.cwd, descriptor, input.checkpointScope),
            "releasing the refused replacement capture",
            input.notify,
          );
          await refuse();
        }
      }
      if (forward && input.evidence) {
        // The per-file comparison boundary moves with the workspace baseline,
        // so a path written only during the lost interval cannot resurface as
        // a new side effect in a later review. Candidates outside the review
        // root keep their own captured evidence untouched.
        refreshedCandidateBaselines = new Map();
        // Both spellings of the reviewed workspace count. A tool may name an
        // in-root file by its canonical absolute path while the process reached
        // the same directory through a symlinked ancestor; the checkpoint's
        // verified root and the lexical cwd are one directory under two names.
        const refreshRoots = workspaceRootSpellings(input.cwd, descriptorWorkspaceRoot(forward.descriptor));
        for (const candidate of input.evidence.candidates.values()) {
          const refreshRoot = refreshRoots.find((root) => insideWorkspaceRoots(candidate.absolutePath, [root]) !== undefined);
          if (refreshRoot === undefined) continue;
          if (captureDeadline.expired()) break;
          try {
            refreshedCandidateBaselines.set(candidate.absolutePath, redactOutsideSnapshot(await createPathSnapshot(refreshRoot, candidate.absolutePath, {
              maxFileBytes: input.config.maxFileBytes, maxSnapshotBytes: input.config.maxSnapshotBytes,
              signal: captureDeadline.signal,
            }), input.cwd));
          } catch (error) {
            if (input.signal?.aborted) {
              // createPathSnapshot uses capture.ts's abort helper, which turns a
              // non-Error signal reason (for example "escape") into a new
              // AbortError. Normalize only that abort-classified cause, or the
              // deadline this read stopped for before the cancellation landed; a
              // genuine snapshot failure that raced this same abort stays.
              if (error === captureDeadline.signal.reason || isCaptureAbort(input.signal, error)) throw new ReviewRunCancelled();
              throw error;
            }
            // An unrefreshable candidate is never compared against a stale
            // pre-gap value: its comparison boundary is cleared instead.
            refreshedCandidateBaselines.set(candidate.absolutePath, undefined);
          }
        }
        if (captureDeadline.expired()) {
          if (input.signal?.aborted) throw new ReviewRunCancelled();
          // The acquisition as a whole ran out of time, so the replacement is
          // late too: adopt neither part and release the record it published.
          // As for a late record inside the capture itself, an unconfirmed
          // release stops here rather than settling over the retained record.
          const late = forward.descriptor;
          forward = undefined;
          refreshedCandidateBaselines = undefined;
          released = true;
          try {
            await releaseCheckpoint(input.cwd, late, input.checkpointScope);
          } catch (error) {
            throw new Error(`review gate: the Git-loss replacement capture could not confirm its own cleanup; retry baseline verification (${error instanceof Error ? error.message : String(error)})`);
          }
          if (input.signal?.aborted) throw new ReviewRunCancelled();
          cause = `${cause}; no verified replacement snapshot could be captured (${describeReviewCheckpointFailure("replacement baseline capture", captureDeadline.signal.reason)})`;
        }
      }
      // The per-file and workspace boundaries are published together so a
      // persistence callback can never save a mix of the old and new bases. The
      // gap's own review reads a separate view of the original candidates, so
      // no post-gap byte is ever presented to it as a captured before-state.
      const applyRefreshedCandidateBaselines = (): void => {
        if (!window || !forward || window.baseline !== forward) return;
        if (!refreshedCandidateBaselines || !input.evidence) return;
        for (const [absolutePath, snapshot] of refreshedCandidateBaselines) {
          const candidate = input.evidence.candidates.get(absolutePath);
          if (!candidate) continue;
          candidate.baseline = snapshot;
          candidate.baselineError = snapshot ? undefined : "the candidate baseline could not be re-captured after the Git before-state was lost";
          // This sample predates the replacement. The gap bundle keeps its own
          // copy; a later fallback must never compare the new baseline with a
          // pre-gap post-tool sample and invent a change no tool made.
          delete candidate.afterSnapshot;
          delete candidate.afterContentTruncated;
          delete candidate.afterError;
        }
      };
      // A lost Git basis is never a valid response basis, but only a baseline
      // whose exact descriptor was proven lost may move to the replacement.
      const publish = (exchangeCompleted: boolean): void => {
        if (!window || !forward) return;
        // The warning and the capture both yield, so the identity the loss was
        // proved at — and the continued ABSENCE of the root-local Git metadata —
        // is re-checked at the promotion boundary itself: a workspace that became
        // a different directory, or whose metadata came back, never receives the
        // replacement basis.
        requireArmedWorkspaceIdentity();
        // The capture and the settlement both yield, so the ownership the
        // adoption check established is re-established here, immediately before
        // the transfer is claimed: the cumulative basis must still be the proved
        // lost descriptor, and the exchange this run bound must still be live
        // (before this run completes anything) or be exactly the completed one
        // with nothing active any more. A window that no longer owns them is
        // refused, never partly re-baselined.
        if (!ownsWindowBasis() || !ownsReviewWindow() || !(exchangeCompleted ? ownsCompletedExchange() : ownsLiveExchange())) {
          throw new Error("review gate: Git-loss baseline ownership changed before promotion");
        }
        window.baseline = forward;
        if (!exchangeCompleted && boundExchange) boundExchange.baseline = forward;
        applyRefreshedCandidateBaselines();
        // Durable coverage disclosure is recorded by the caller that commits this
        // promotion, not here: `publish` only moves the basis.
      };
      // The unreviewed gap becomes history with an explicit unassessed patch and
      // no invented verdict, so its own tool observations are never attributed
      // to a later exchange.
      const retainGapPassActivity = (exchange: ReviewExchangeContext | undefined): void => {
        if (exchange?.causedByReviewVerdict !== "pass" || exchange.reviewResponseMode !== "observation") return;
        if (hasCapturedPrimaryActivity(input.evidence, exchange.evidenceEvents, input.cwd,
          dirname(lostGit.checkpoint.gitDir), exchange.sequence)) exchange.capturedGapPassActivity = true;
      };
      const endGapExchange = (): void => {
        if (!window?.activeExchange) return;
        const exchange = completeActiveExchange(window, {
          workspaceChanges: [], sideEffectChanges: [],
          workspacePatch: WORKSPACE_CHANGES_NOT_ASSESSED, sideEffectPatch: SIDE_EFFECTS_NOT_ASSESSED,
          // Snapshot coverage begins after this exchange; its tool calls keep
          // their ordinary eligibility since the last actual review.
          activityCutoff: true,
          actingUsage: combineTokenUsage(input.takeCarriedUsage?.(), input.actingUsage),
        });
        retainGapPassActivity(exchange);
      };
      if (!policy.snapshotFailureFallback) {
        // Fallback Off runs no reviewer and records no verdict. The warning and
        // the owned-signal boundary run first: the skipped-run disclosure, the
        // gap exchange and the replacement all land only once both succeeded.
        // The signal is checked again immediately before this commit, because
        // the warning helper yields and a cancellation can land after it
        // returns — a cancelled run publishes nothing.
        const outcome = await evidenceUnavailable(failure, undefined, cause);
        input.signal?.throwIfAborted();
        if (!isUnavailableEvidence(outcome)) {
          await abandon();
          throw new Error("review gate: an unreviewed Git-loss settlement was expected");
        }
        // The warning is an await boundary: a callback that completed the bound
        // exchange and armed a newer one is refused before this run mutates the
        // window or closes an exchange that is not the lost interval.
        if (!ownsCumulativeBasis()) {
          throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
        }
        requireArmedWorkspaceIdentity();
        // The warning, the replacement capture, and the candidate refresh all
        // yield, so the two live facts this commitment depends on are asserted
        // again at the commit boundary itself: the session still reviews THIS
        // window, and this turn's tracked writers are still stopped. Losing the
        // first refuses; losing the second releases the staged capture and
        // returns the typed deferral, keeping the proved-lost basis and the live
        // exchange so a later review re-proves the same loss.
        requireReviewWindow();
        if (writerNotReady()) {
          await abandon();
          return await adoptionDeferred();
        }
        publish(false);
        // Only a replacement moves the comparison basis, so only a replacement may
        // own its record away from cleanup or bound this interval's coverage. With
        // none captured the ORIGINAL Git descriptor is still this window's basis:
        // the durable record says what happened at this settlement, and a later
        // review that compares that same before-state never carries a claim that it
        // cannot be compared or that a new baseline is required.
        if (forward !== undefined) {
          committed = true;
          recordCommittedGap(true);
        }
        if (input.evidence) {
          if (forward === undefined) recordReviewEvidenceNote(input.evidence, LOST_GIT_BASELINE_RETRYABLE_NOTE);
          recordReviewEvidenceNote(input.evidence, LOST_GIT_BASELINE_NOT_REVIEWED_NOTE);
        }
        // And only a replacement closes this interval as a gap. With none captured
        // the window's exchange is still live: the qualifying call this turn
        // recorded stays available to the fresh-activity gate, so the next
        // settlement — or this same window once the metadata is readable again —
        // reviews the work instead of waiting for another qualifying call, and no
        // exchange is marked as an unassessed gap whose patch can never be
        // measured.
        if (forward === undefined) return outcome;
        endGapExchange();
        // With no live exchange to complete there is no gap record to carry the
        // boundary, so the window records the forward-only boundary itself: an
        // unchanged later review must not close the window and let a fresh arm
        // silently absorb edits made during the gap. No measured exchange is
        // relabeled as unassessed to achieve that.
        // The boundary identifies the latest exchange before snapshot coverage
        // resumed; it is not a review or a tool activity watermark.
        if (window !== undefined && boundExchange === undefined) window.forwardOnlyGap = window.nextExchangeSequence - 1;
        // The completed gap becomes indexed history in the window's existing
        // bundle, so a later review reusing that bundle never lists an exchange
        // whose artifacts were never written.
        if (window?.bundleDir) {
          await syncReviewWindowArtifacts({
            dir: window.bundleDir,
            cwd: input.cwd,
            currentReviewSequence: Math.max(1, window.nextReviewSequence - 1),
            exchanges: window.exchanges,
          });
        }
        return outcome;
      }
      if (forward === undefined) {
        // No verified replacement (no owning window, a reviewer question or a
        // paused settlement that keeps its own basis, a refused or failed
        // capture): the ordinary #803 disposition applies unchanged, including
        // its session latch — with no sound replacement there is nothing that
        // makes later snapshot capture sound again. The latch is the one thing
        // deferred: it lands at this run's guarded commit, under the same
        // cancellation and exact-exchange ownership checks that protect the
        // basis, so a cancelled or refused settlement leaves it unset.
        // Both Git-loss fallback bases are staged, not pre-published: the Tools-only
        // basis a refused or failed replacement capture yields moves to the window
        // only at the guarded completion boundary, against the exact exchange this
        // run owns and the exact completion it produced.
        const toolBasis: ReviewBaseline = { kind: "tool", cwd: input.cwd, capturedAt: new Date().toISOString(), fallback: true };
        const staged = await tools(true, toolBasis, LOST_GIT_BASELINE_GAP_NOTICE_WITHOUT_REPLACEMENT, undefined, true, failure, { cause, deferSessionLatch: true });
        // The warning is an await boundary: a writer that started while it was
        // pending, or a window the session stopped reviewing, stops this
        // settlement before its staged Tools-only basis is ever committed.
        if (writerNotReady()) return await adoptionDeferred();
        requireReviewWindow();
        if (!ownsCumulativeBasis()) {
          throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
        }
        requireArmedWorkspaceIdentity();
        // The staged basis stays private to this run until the shared
        // pre-invocation boundary. A cancellation that lands after the exchange
        // was completed — for example during artifact synchronization — restores
        // the window's original basis and the original active exchange, exactly
        // as the raw replacement path does; only the raw path owns a checkpoint
        // record to release.
        const originalToolWindowBaseline = window?.baseline;
        const originalToolExchange = window?.activeExchange;
        const originalToolExchangeBaseline = originalToolExchange?.baseline;
        const originalToolRequestIndex = window?.nextExchangeRequestIndex ?? 0;
        const restoreToolOriginals = (): void => {
          if (!window) return;
          if (window.baseline === toolBasis) window.baseline = originalToolWindowBaseline;
          if (originalToolExchange && !window.activeExchange
            && completedGapExchange !== undefined
            && window.exchanges.at(-1) === completedGapExchange) {
            window.exchanges.pop();
            window.activeExchange = originalToolExchange;
            window.nextExchangeRequestIndex = originalToolRequestIndex;
          }
          const exchange = window.activeExchange;
          if (exchange !== undefined && exchange === originalToolExchange && exchange.baseline === toolBasis) {
            exchange.baseline = originalToolExchangeBaseline;
          }
        };
        const stagedTool: SettledBaseline = {
          ...staged,
          reviewedBaseline: toolBasis,
          ownershipTransferred: false,
          checkGapExchangeBeforeCompletion: requireGapCommitBoundary,
          recordGapExchangeCompletion: (completed: ReviewExchangeContext): void => {
            completedGapExchange = completed;
          },
          promoteBaseline: (): void => {
            if (committed || cancelled) return;
            if (!ownsWindowBasis() || !ownsCompletedExchange() || !ownsReviewWindow()) {
              throw new Error("review gate: Git-loss baseline ownership changed before promotion");
            }
            requireArmedWorkspaceIdentity();
            staged.promoteBaseline?.();
            // The committed Tools-only fallback IS the session transition its
            // warning announced: with no verified replacement, later turns act
            // Tools only until a capture recovers, rather than retrying capture
            // here. A cancelled or refused settlement never reaches this line.
            if (primarySessionLatchDue()) latchPrimarySnapshotFallback(policy.session);
            committed = true;
            stagedTool.ownershipTransferred = true;
            recordCommittedGap(false);
          },
          cancelSettlement: async (): Promise<boolean> => {
            if (committed || cancelled) return false;
            cancelled = true;
            restoreToolOriginals();
            return true;
          },
        };
        return stagedTool;
      }
      const staged = await tools(true, forward, LOST_GIT_BASELINE_GAP_NOTICE, undefined, true, failure, { cause, noSessionLatch: true });
      // The mandatory warning is an await boundary, and the consumed exchange is
      // still active at this point. Its live baseline is verified once more here,
      // before anything completes it: a distinct sound descriptor substituted
      // during the warning is refused while the exchange is still intact, and the
      // staged replacement is released by the handler below. A workspace that
      // became a different directory during the warning is refused here and
      // again at promotion.
      if (!ownsCumulativeBasis()) {
        throw settleCheckpointFailure("verifying baseline", lostOutcome, input.signal, "baseline_verification", false);
      }
      requireArmedWorkspaceIdentity();
      // Readiness and window identity are live facts too, and both awaits above
      // can outlive them: a writer that started during the warning, or a
      // `/review-clear` that detached this window, releases the staged
      // replacement here rather than committing a gap nobody owns any more.
      if (writerNotReady()) {
        await abandon();
        return await adoptionDeferred();
      }
      requireReviewWindow();
      // Promotion mutates the live candidates, not this gap's evidence view.
      const gapBundleCandidates = input.evidence && new Map(
        [...input.evidence.candidates].map(([path, candidate]) => [path, { ...candidate }] as const),
      );
      // Staged, never pre-published: the caller commits the replacement at the
      // shared pre-invocation promotion boundary. A proven cancellation before
      // that boundary restores the original window and exchange identities —
      // including an exchange `runReviewSettled` already completed — and
      // releases the record; a caller that never promotes releases it through
      // the same cleanup instead of orphaning it. After commitment the window's
      // ordinary baseline ownership and shared close-time cleanup own it.
      const originalWindowBaseline = window?.baseline;
      const originalExchange = window?.activeExchange;
      const originalExchangeBaseline = originalExchange?.baseline;
      const originalRequestIndex = window?.nextExchangeRequestIndex ?? 0;
      const restoreOriginals = (): void => {
        if (!window) return;
        if (window.baseline === forward) window.baseline = originalWindowBaseline;
        if (originalExchange && !window.activeExchange
          && completedGapExchange !== undefined
          && window.exchanges.at(-1) === completedGapExchange) {
          window.exchanges.pop();
          window.activeExchange = originalExchange;
          window.nextExchangeRequestIndex = originalRequestIndex;
        }
        const exchange = window.activeExchange;
        if (exchange !== undefined && exchange === originalExchange && exchange.baseline === forward) exchange.baseline = originalExchangeBaseline;
      };
      const settled: SettledBaseline = {
        ...staged,
        reviewedBaseline: forward,
        ownershipTransferred: false,
        releaseOrphan: abandon,
        gapBundleCandidates,
        checkGapExchangeBeforeCompletion: requireGapCommitBoundary,
        recordGapExchangeCompletion: (completed: ReviewExchangeContext): void => {
          completedGapExchange = completed;
        },
        promoteBaseline: (): void => {
          if (committed || cancelled) return;
          publish(true);
          if (completedGapExchange !== undefined) {
            completedGapExchange.activityCutoff = true;
            retainGapPassActivity(completedGapExchange);
          }
          // Same boundary as the fallback-Off path: with no gap exchange to
          // complete, the window itself carries the forward-only boundary.
          else if (window !== undefined) window.forwardOnlyGap = window.nextExchangeSequence - 1;
          committed = true;
          settled.ownershipTransferred = true;
          settled.releaseOrphan = undefined;
          recordCommittedGap(true);
        },
        cancelSettlement: async (): Promise<boolean> => {
          if (committed || cancelled) return false;
          cancelled = true;
          restoreOriginals();
          await abandon();
          return true;
        },
      };
      return settled;
    } catch (error) {
      // Every pre-commit exit — a rejected or aborted mandatory warning, a
      // cancellation boundary, or any later failure — releases the private
      // replacement before the original failure keeps its own identity.
      await abandon();
      throw error;
    } finally {
      captureDeadline?.dispose();
    }
  };
  if (input.evidenceCaptureFailure !== undefined) {
    if (!(input.evidenceCaptureFailure instanceof ReviewEvidenceCaptureFailure)) throw new Error("review gate: invalid evidence acquisition failure handoff");
    input.signal?.throwIfAborted();
    if (policy.toolOnly) throw input.evidenceCaptureFailure;
    const acquisition: ReviewEvidenceFailure = { operation: "evidence_acquisition", reason: reviewCaptureTimeoutDetail(input.evidenceCaptureFailure)
      ? CAPTURE_TIMEOUT_REASON
      : boundedEvidenceReason((input.evidenceCaptureFailure as { reason?: unknown }).reason, "acquisition_failed") };
    const acquisitionCause = acquisition.reason === CAPTURE_TIMEOUT_REASON
      ? describeReviewCheckpointFailure("acquiring review evidence", input.evidenceCaptureFailure) : undefined;
    if (!policy.snapshotFailureFallback) return evidenceUnavailable(acquisition, undefined, acquisitionCause);
    // An external acquisition failure never substitutes for baseline identity
    // verification. Worker candidate/construction/landing checks remain separate.
    const checkpoint = typedCheckpointBaselineOf(input.before);
    const git = typedGitBaselineOf(input.before);
    let verificationFailure: unknown;
    if (checkpoint) {
      if (checkpoint.cwd !== input.cwd) throw new Error("review gate: checkpoint baseline root mismatch");
      for (const baseline of [checkpoint, input.window?.activeExchange?.baseline]) {
        if (!baseline || verificationFailure) continue;
        if (baseline.kind !== "checkpoint" || baseline.cwd !== input.cwd) throw new Error("review gate: mixed or wrong-root exchange baseline");
        const loaded = await loadReviewCheckpoint(input.cwd, baseline.descriptor, { signal: input.signal, scope: input.checkpointScope });
        if (loaded.status !== "ok") verificationFailure = settleCheckpointFailure("verifying baseline", loaded, input.signal, "baseline_verification", baseline.descriptor.kind === "raw");
      }
    } else if (git) {
      for (const baseline of [git, input.window?.activeExchange?.baseline]) {
        if (!baseline || verificationFailure) continue;
        if (baseline.kind !== "git" || baseline.cwd !== input.cwd) throw new Error("review gate: mixed or wrong-root exchange baseline");
        const loaded = await loadGitCheckpoint(input.cwd, baseline.descriptor, { signal: input.signal });
        if (loaded.status !== "ok") verificationFailure = settleGitFailure("verifying the Git review baseline", loaded, input.signal, "baseline_verification");
      }
    }
    if (verificationFailure !== undefined) {
      // A damaged baseline is never trusted as the fallback basis.
      if (!(verificationFailure instanceof ReviewEvidenceUnavailable) || input.signal?.aborted) throw verificationFailure;
      return evidenceUnavailable(verificationFailure.failure, undefined, verificationFailure.localCause);
    }
    return tools(true, legacyOrTypedBasis(), undefined, undefined, false, acquisition, { cause: acquisitionCause });
  }
  // #803: a Primary window's queued originating capture failure settles here,
  // before the ordinary session-latched Tools only branch. Explicit Tools only
  // needs no snapshot and ignores it. Off never captures a substitute.
  const queued = input.queuedCheckpointFailure;
  if (queued !== undefined && policy.scope === "primary" && (!policy.toolOnly || policy.sessionFallback)) {
    input.signal?.throwIfAborted();
    const failure = queuedEvidenceFailure(queued);
    if (!policy.snapshotFailureFallback) return { ...await evidenceUnavailable(failure, undefined, queued), queuedFailureHandled: true };
    // A typed basis is never re-trusted here: a fresh disclosed tool basis
    // (never a new snapshot) unless the window already holds a tool basis.
    return { ...await tools(true, toolBaseline, undefined, undefined, false, failure,
      { alreadyWarned: failure.operation !== "parent_checkpoint_advance" }), queuedFailureHandled: true };
  }
  // A delivered native fallback can have a tool response basis without a
  // session latch (e.g. proved Git loss). Honor that basis for this window;
  // do not retry capture, rerun the originating warning, or latch the session.
  if (input.nativeToolEvidence !== undefined && toolBaseline?.fallback === true && queued === undefined) {
    return tools(true, toolBaseline, undefined, undefined, false, undefined, { alreadyWarned: true, noSessionLatch: true });
  }
  if (policy.toolOnly) return tools(false);
  if (toolBaseline && input.exactChangeOnly && input.exactChange) {
    // #1286: the exact patch is the complete submitted change. A snapshot taken
    // now has no before-state to compare with, so none is captured, and the tool
    // basis stays in place for later rounds.
    return settleExactChangeOnly(input.exactChangeOnly, input.exactChange, input.window, toolBaseline);
  }
  if (toolBaseline) {
    // No pre-work snapshot exists. A recovered capture becomes a new basis
    // for subsequent work only; the current earlier interval stays tool-only.
    // #803: a recovery capture is the same uninterruptible filesystem work as the
    // settlement capture, so the native lane's detachment boundary covers it too.
    // Only that lane supplies `onDetachedCheckpointSettlement`; every other caller
    // keeps the plain await, where a genuine capture failure is never reported to a
    // watching user as a cancellation. Raced, the caller is released the moment its
    // own signal aborts — so a stalled recovery can never hold that conversation's
    // serialized queue behind an already-answered request — and whatever the capture
    // still produces is released, never published: the staged recovery basis stays
    // private to this run and is never promoted for a run that no longer exists.
    const recover = async (): Promise<Awaited<ReturnType<typeof captureReviewCheckpoint>>> =>
      await observeReviewPhase({
        observation: input.observation, event: "review.capture", reason: "recovery", signal: input.signal,
        describe: (value) => describeCapture(value, input.signal),
      }, () => captureReviewCheckpoint(input.cwd, randomUUID(), {
        scope: input.checkpointScope, signal: input.signal, reviewCaptureTimeoutMs: input.config.reviewCaptureTimeoutMs,
      }));
    // One warning-only release path for BOTH the staged recovery and a late
    // detached one: a refused release never throws into (or behind) a run that is
    // already settled, and it never passes silently either — the bounded cleanup
    // warning travels through `input.notify`, which the native lane keeps for its
    // next deliverable reply. The record is neither published nor claimed to be
    // gone: an unconfirmed cleanup is reported as exactly that.
    const releaseRecovery = (descriptor: ReviewCheckpointDescriptor): Promise<void> =>
      releaseEphemeralCheckpoint(
        () => releaseCheckpoint(input.cwd, descriptor, input.checkpointScope),
        "releasing the recovered review checkpoint",
        input.notify,
      )();
    const detachedRecovery = input.onDetachedCheckpointSettlement;
    const captured = detachedRecovery === undefined
      ? await recover()
      : await raceNativeDetachedWork(
        input.signal,
        recover,
        async (late) => {
          if (late.status === "ok") await releaseRecovery(late.value);
        },
        detachedRecovery,
      );
    if (captured.status !== "ok") {
      const failure = settleCheckpointFailure("retrying snapshot evidence", captured, input.signal, "settlement_retry");
      if (failure instanceof ReviewEvidenceUnavailable && !input.signal?.aborted) return evidenceUnavailable(failure.failure, toolBaseline, failure.localCause);
      throw failure;
    }
    const baseline: UnifiedReviewBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: input.cwd, capturedAt: new Date().toISOString(), toolOnlyHistory: true };
    // Cleanup is warning-only, so neither a cancellation nor a genuine failure
    // below is replaced by an unconfirmed release of the recovered capture, and
    // the same refusal is disclosed rather than swallowed.
    const releaseRecovered = (): Promise<void> => releaseRecovery(captured.value);
    // The recovered basis is staged until the warning/cancellation boundary
    // succeeds. Until promotion, the original tool window/exchange identities
    // are untouched; any cancellation restores them and releases this capture.
    const originalWindowBaseline = input.window?.baseline;
    const originalExchange = input.window?.activeExchange;
    const originalExchangeBaseline = originalExchange?.baseline;
    const originalExchangeCount = input.window?.exchanges.length;
    const originalRequestIndex = input.window?.nextExchangeRequestIndex;
    const restoreOriginalBaselines = (): void => {
      const window = input.window;
      if (!window) return;
      if (window.baseline === baseline) window.baseline = originalWindowBaseline;
      // The delayed Primary warning runs after completeActiveExchange. Undo
      // only this staged recovery's derived completion, keeping the original
      // exchange and retained evidence available to the next prompt.
      if (originalExchange && !window.activeExchange
        && window.exchanges.length === originalExchangeCount! + 1
        && window.exchanges.at(-1)?.sequence === originalExchange.sequence) {
        window.exchanges.pop();
        window.activeExchange = originalExchange;
        window.nextExchangeRequestIndex = originalRequestIndex!;
      }
      const exchange = window.activeExchange;
      if (exchange === originalExchange && exchange?.baseline === baseline) exchange.baseline = originalExchangeBaseline;
    };
    // The recovered descriptor and its promoted basis stay private to this run
    // until the caller commits them at the pre-invocation boundary. A shared
    // persistence save cannot observe a descriptor that a later rollback is
    // still allowed to release.
    let recoveryCommitted = false;
    let recoveryCancelled = false;
    let staged: SettledBaseline | undefined;
    const commitRecoveredBaseline = (): void => {
      if (recoveryCommitted) return;
      if (recoveryCancelled) throw new Error("review gate: a cancelled recovery baseline cannot be committed");
      if (!staged?.promoteBaseline) throw new Error("review gate: staged recovery promotion is unavailable");
      staged.promoteBaseline();
      recoveryCommitted = true;
    };
    const cancelSettlement = async (): Promise<boolean> => {
      if (recoveryCommitted || recoveryCancelled) return false;
      recoveryCancelled = true;
      restoreOriginalBaselines();
      await releaseRecovered();
      return true;
    };
    try {
      staged = await tools(false, baseline, `Snapshot capture recovered; a NEW baseline was established for subsequent captures. ${TOOL_ONLY_HISTORY_NOTICE}`, PRIMARY_SNAPSHOT_RECOVERED_USER_NOTE, true);
      input.signal?.throwIfAborted();
      const ownershipTransferred = Boolean(input.window);
      const deferred = ownershipTransferred && options.deferRecoveredBaselinePromotion === true;
      if (ownershipTransferred && !deferred) commitRecoveredBaseline();
      return {
        ...staged,
        reviewedBaseline: baseline,
        releaseOrphan: ownershipTransferred ? undefined : releaseRecovered,
        ownershipTransferred,
        ...(ownershipTransferred ? { cancelSettlement } : {}),
        ...(deferred ? { promoteBaseline: commitRecoveredBaseline } : {}),
      };
    } catch (error) {
      restoreOriginalBaselines();
      return rethrowAfterRelease(error, releaseRecovered);
    }
  }
  try {
    const checkpoint = typedCheckpointBaselineOf(input.before);
    const git = typedGitBaselineOf(input.before);
    if (checkpoint) {
      const baseline = checkpoint;
      const detached = input.onDetachedCheckpointSettlement;
      const settle = (): Promise<SettledBaseline> => settleCheckpointReview({
        cwd: input.cwd,
        before: baseline,
        exchangeBefore: boundExchangeBaseline,
        config: input.config,
        signal: input.signal,
        evidence: input.evidence,
        scope: input.checkpointScope,
        warn: input.notify,
        observation: input.observation,
        onBaselineVerification: input.onBaselineVerification,
        onCheckpointComparison: input.onCheckpointComparison,
      });
      // Only the native lane opts into the race, and only it may treat an
      // interrupted settlement as a cancellation: it is the caller that can take
      // the late settlement's after-checkpoint and release it. Every other caller
      // keeps the original await, so a genuine checkpoint failure is never
      // reported to a watching user as a cancellation.
      return detached === undefined
        ? await settle()
        : await awaitNativeCheckpointSettlement(input.signal, settle, detached);
    }
    return git
      ? await settleGitReview({ cwd: input.cwd, before: git, exchangeBefore: input.window?.activeExchange?.baseline, config: input.config, signal: input.signal, warn: input.notify, observation: input.observation })
      : await settleSnapshotReview(input);
  } catch (error) {
    // #758: a positively proven loss of this window's own Git metadata is not a
    // damaged checkpoint and never reaches the typed-failure classifier below.
    // Every caller keeps the disposition it already has for unavailable snapshot
    // evidence: an owning run that is not authorized to adopt a replacement (the
    // native lane, a worker lane) still routes the proven loss through the
    // existing #803 typed operation/reason outcome — Tools-only assessment with
    // the fallback On, an unreviewed stop with it Off — and only an ownership or
    // workspace-identity refusal inside the transition falls back to the original
    // verification diagnostic. A proven loss is never collapsed into a generic
    // throw just because that run cannot re-baseline.
    if (error instanceof ReviewGitBaselineLost) {
      return lostGitReviewBaseline(error.failure, error.detail, error.lostDescriptors, error.outcome);
    }
    // Only typed evidence-method failures route here. Reviewer, persistence,
    // invalid input, release and any failure racing this run's abort keep
    // their own diagnostic error.
    const timedOut = error instanceof ReviewEvidenceCaptureFailure && reviewCaptureTimeoutDetail(error) !== undefined;
    const failure: ReviewEvidenceFailure | undefined = error instanceof ReviewEvidenceUnavailable ? error.failure
      : error instanceof ReviewEvidenceCaptureFailure
        ? { operation: "settlement_capture", reason: timedOut ? CAPTURE_TIMEOUT_REASON : "snapshot_acquisition_failed" }
        : undefined;
    if (!failure || input.signal?.aborted) throw error;
    if (timedOut && input.exactChange && input.exactChangeOnSettlementTimeout) {
      // #1286: the patch does not depend on the snapshot that ran out of time.
      // The original before-state stays the basis, so a later round compares
      // snapshots again when its own capture succeeds.
      const { request, ...exact } = await input.exactChangeOnSettlementTimeout(error);
      input.signal?.throwIfAborted();
      const basis = input.window?.activeExchange?.baseline ?? legacyOrTypedBasis();
      return { ...settleExactChangeOnly(exact, input.exactChange, input.window,
        withUnmeasuredExchange(basis)), request };
    }
    return evidenceUnavailable(failure, legacyOrTypedBasis(), error instanceof ReviewEvidenceUnavailable ? error.localCause
      : timedOut ? describeReviewCheckpointFailure("capturing the workspace snapshot", error) : undefined);
  }
}

/** Describe a queued failure from the arming hooks or parent advance ledger.
 * The queue entry itself establishes unavailability; only the reason label
 * is recovered from the producer's fixed diagnostic prefix. */
function queuedEvidenceFailure(detail: string): ReviewEvidenceFailure {
  if (/^advance(?:GitCheckpoint|RawReviewCheckpoint|ReviewCheckpoint) /.test(detail)) {
    return { operation: "parent_checkpoint_advance",
      reason: boundedEvidenceReason(/^\S+ refused \(([^()]*)\)/.exec(detail)?.[1], "advance_failed") };
  }
  return { operation: "checkpoint_capture",
    reason: boundedEvidenceReason(/^.*? failed \(([^()]*)\)/.exec(detail)?.[1], "capture_failed") };
}

export function isUnavailableEvidence(value: object): value is UnavailableEvidence {
  return "evidenceUnavailable" in value;
}

/** Reviewer-facing patch placeholder when no snapshot comparison established a delta. */
export const WORKSPACE_CHANGES_NOT_ASSESSED = "(workspace changes not assessed; snapshot evidence unavailable)";

function evidenceFallbackNotice(failure: ReviewEvidenceFailure): string {
  return `Review snapshot evidence was unavailable (${failure.operation}: ${failure.reason}); no snapshot coverage is available for this assessment.`;
}

/** Primary fallback warning naming the failed operation; the generic
 * "could not be captured" text is never used for a typed failure. */
function primaryEvidenceFallbackWarning(failure: ReviewEvidenceFailure, sessionTransition: boolean, cause?: string, reviewClearAvailable = true): string {
  return `WARNING: Review evidence method: ${TOOLS_ONLY_LABEL} (snapshot-failure fallback). Review snapshot evidence was unavailable (${failure.operation}: ${failure.reason}); current tool evidence is kept.${cause ? ` Cause: ${cause}.` : ""} No snapshot coverage is available for this work. ${sessionTransition ? `${primarySessionFallbackNotice(reviewClearAvailable)} ` : ""}${PRIMARY_TOOLS_ONLY_USER_NOTE}`;
}

function evidenceUnavailableWarning(failure: ReviewEvidenceFailure, cause?: string): string {
  return `WARNING: Review disabled: review snapshot evidence was unavailable (${failure.operation}: ${failure.reason}) and the snapshot-failure fallback is Off.${cause ? ` Cause: ${cause}.` : ""} No snapshot coverage is available; this work is not reviewed or reported as reviewed, and the pending review and its history are kept.`;
}

/** The typed evidence failure a lost Git before-state selects. */
export const LOST_GIT_BASELINE_FAILURE: ReviewEvidenceFailure = { operation: "baseline_verification", reason: "git_metadata_lost" };

/**
 * The durable review-evidence record of a proven Git before-state loss. It is
 * recorded regardless of the fallback setting and of whether any reviewer ran,
 * so the uncomparable interval stays disclosed after the window is persisted.
 * It states only what was proved: no claim about a reviewer, a verdict, or a
 * replacement belongs here, because those facts are not settled yet.
 */
const LOST_GIT_BASELINE_EVIDENCE_NOTE = "The Git metadata this review window was armed in is gone: the exact workspace before-state for this work is lost and cannot be compared or reconstructed, so this interval has no workspace-snapshot coverage and no current bytes substitute for the lost before-state.";

/** Recorded only once the run is known to have skipped the reviewer. */
const LOST_GIT_BASELINE_NOT_REVIEWED_NOTE = "The lost Git before-state interval was not reviewed: the snapshot-failure fallback is Off, so no reviewer ran for it and no verdict was recorded.";

/** Recorded only once a verified replacement baseline is actually committed. */
const LOST_GIT_BASELINE_REPLACEMENT_NOTE = "A newly verified file-based snapshot baseline covers subsequent work only; the lost Git before-state interval stays uncovered and is not snapshot-certified.";

/** Recorded only when no verified replacement could be established. */
const LOST_GIT_BASELINE_NO_REPLACEMENT_NOTE = "No verified replacement snapshot could be captured, so subsequent work has no workspace-snapshot coverage until a new baseline is established.";

/** Recorded when the Git-loss gap's Tools-only assessment met no reviewer
 * eligibility check, so no reviewer ran and no verdict was recorded. */
export const LOST_GIT_BASELINE_NOT_ELIGIBLE_NOTE = "The lost Git before-state interval was not reviewed: the Tools-only assessment did not meet the review eligibility checks, and no verdict was recorded.";
/** Recorded when the fallback was Off and no replacement was captured, so the
 * window keeps its original Git basis. It is a historical record of THIS
 * settlement only: the retained before-state can still be verified and compared
 * later, and such a comparison proves this note truthful rather than
 * contradicting it. */
const LOST_GIT_BASELINE_RETRYABLE_NOTE = "The exact Git before-state was unavailable at settlement time. No verified replacement snapshot was captured, so the original Git baseline was retained for future verification; this settlement did not compare it.";

/** A settlement that adopted no replacement — a consultation (reviewer question
 * or a paused exchange that keeps its own basis) or an owning run not authorized
 * to re-baseline — discloses only its own attempt: the interval stays open for
 * the next owning review, so no permanent coverage claim is made here. */
const LOST_GIT_BASELINE_UNADOPTED_NOTE = "The Git before-state was unavailable at this settlement. This run compared no workspace snapshot and replaced no Git baseline.";

/** #758: an owning run that adopts no forward-only replacement still commits the
 * ordinary Tools-only fallback basis, so its audit note records that move. */
const LOST_GIT_BASELINE_TOOLS_ONLY_COMMITTED_NOTE = "The Git before-state was unavailable at this settlement. This run compared no workspace snapshot and committed the ordinary Tools-only fallback baseline in place of the lost Git baseline; no verified replacement snapshot was captured.";

/** #758: the historical fact for a settlement whose shared path performs no
 * promotion. It claims nothing about a basis another lane may commit later. */
const LOST_GIT_BASELINE_NO_PROMOTION_NOTE = "The Git before-state was unavailable at this settlement. This run compared no workspace snapshot and captured no verified replacement snapshot.";
/** Tracked background work deferred adoption: nothing was compared or committed,
 * so the disclosure is about this attempt, not about the interval permanently. */
const LOST_GIT_BASELINE_DEFERRED_NOTE = "The Git before-state was unavailable when review was attempted. Tracked background work deferred settlement, so no comparison or replacement was committed.";

/** Reviewer-facing gap disclosure when no verified replacement could be captured. */
const LOST_GIT_BASELINE_GAP_NOTICE_WITHOUT_REPLACEMENT = "The Git before-state this review window was armed in is lost and cannot be reconstructed, and no verified replacement snapshot could be captured: no workspace-snapshot coverage is available for this work or for later work, and no current bytes substitute for the lost before-state.";

/** Reviewer-facing gap disclosure for the interval itself: coverage only, with
 * no claim about whether a reviewer assessed it. */
const LOST_GIT_BASELINE_GAP_NOTICE = "The exact Git before-state is lost. No workspace snapshot assesses this interval, and no current bytes substitute for the lost before-state.";

/** An ended gap exchange's side-effect counterpart of the unassessed patch. */
const SIDE_EFFECTS_NOT_ASSESSED = "(side-effect changes not assessed; snapshot evidence unavailable)";

export interface CurrentChanges {
  evidenceMethod: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  evidenceRoot?: string;
  changes: ChangedFile[];
  workspaceChanges: ChangedFile[];
  evidenceChanges: ChangedFile[];
  sideEffectChanges: ChangedFile[];
  windowPatch?: PatchBuildResult;
  snapshotOmissions: SnapshotOmission[];
  snapshotOmissionsTruncated: boolean;
  releaseOrphan?: () => Promise<void>;
  /** #803: this run's typed evidence failure behind a Fallback On answer. */
  evidenceFailure?: ReviewEvidenceFailure;
}

export async function collectCurrentChanges(input: Omit<AskReviewerInput, "question" | "request">): Promise<CurrentChanges | UnavailableEvidence> {
  // #803: a baseline-less window can still carry an applicable queued Primary
  // failure (an initial fallback-Off arm). It settles through the shared typed
  // path; the tool basis below is only a dispatch placeholder, since the Off
  // branch returns before it installs a basis or invokes a reviewer.
  const policy = input.evidencePolicy ?? primaryEvidencePolicy(input.config);
  const queuedPrimaryFailure = input.queuedCheckpointFailure !== undefined && policy.scope === "primary"
    && (!policy.toolOnly || policy.sessionFallback === true);
  if (!input.before && (input.evidenceCaptureFailure !== undefined || queuedPrimaryFailure)) {
    return collectCurrentChanges({ ...input, before: { kind: "tool", cwd: input.cwd, capturedAt: new Date().toISOString(), fallback: true } });
  }
  if (!input.before) {
    // Reviewer questions without a window have always been context-only;
    // never label that answer as a captured or certified snapshot.
    const evidenceCoverageNotice = "No workspace review baseline is available; answering from supplied context and retained tool evidence, without exact-snapshot certification.";
    return { evidenceMethod: "tool-only", evidenceCoverageNotice, ...splitReviewChanges([], retainedToolChanges(input.evidence)), snapshotOmissions: [], snapshotOmissionsTruncated: false };
  }
  const settled = await settleReviewEvidence({ ...input, before: input.before, request: "" });
  if (isUnavailableEvidence(settled)) return settled;
  try {
    // An explicit reviewer question always reaches a reviewer: label it now.
    if (settled.reviewMethodNotice) await input.notify?.(settled.reviewMethodNotice);
    const evidenceChanges = settled.evidenceMethod !== "snapshot"
      ? retainedToolChanges(input.evidence)
      : input.evidence
        ? await collectSettledEvidence(input.evidence, input.cwd, input.config, settled.workspaceChanges, undefined,
          Boolean(settled.reviewedBaseline && settled.reviewedBaseline.kind !== "snapshot"), settled.frozenCandidateAfter, settled.evidenceRoots ?? settled.evidenceRoot)
        : [];
    return { evidenceMethod: settled.evidenceMethod, evidenceCoverageNotice: settled.evidenceCoverageNotice, ...splitReviewChanges(settled.workspaceChanges, evidenceChanges),
      windowPatch: settled.windowPatch, snapshotOmissions: settled.snapshotOmissions,
      snapshotOmissionsTruncated: settled.snapshotOmissionsTruncated, evidenceRoot: settled.evidenceRoot, releaseOrphan: settled.releaseOrphan,
      ...(settled.evidenceFailure ? { evidenceFailure: settled.evidenceFailure } : {}) };
  } catch (error) {
    return rethrowAfterRelease(error, settled.releaseOrphan);
  }
}
