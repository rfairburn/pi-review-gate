import { resolve } from "node:path";
import { resolveReviewers, reviewerDisplayLabels, unresolvedReviewerSelectionsFor, type DeciderConfig, type ReviewGateConfig } from "./config";
import { createReviewerQuestionBundle, createReviewBundle, stageNativeReviewBundle, syncNativeReviewWindowArtifacts, syncReviewWindowArtifacts, type ReviewBundleInput } from "./bundle";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { type ChangedFile, type WorkspaceSnapshot } from "./capture";
import { type ReviewCheckpointScope } from "./review-checkpoint";
import { buildUnifiedPatch } from "./diff";
import { buildEvidenceBundle, collectEvidenceChanges, recordReviewEvidenceNote, type EvidenceEvent, type EvidenceState } from "./evidence";
import type { ChangeIdentity, ReviewResult } from "./schema";
import { validateChangeIdentity } from "./schema";
import { GenericCliAdapter } from "./adapters/generic-cli";
import { CodexCliAdapter } from "./adapters/codex-cli";
import { ClaudeCliAdapter } from "./adapters/claude-cli";
import { PiModelAdapter } from "./adapters/pi-model";
import { admittedPiCommandOrUndefined, DEFAULT_PI_COMMAND } from "./pi-invocation";
import type { ModelAdapter } from "./adapters/types";
import { combineTokenUsage, type TokenUsage } from "./usage";
import { logApplicationEvent } from "./session-host/application-events";
import { describeReviewOutput, observeReviewPhase, type ReviewObservation } from "./review-observation";
import { completeActiveExchange, hasPendingReviewActivity, hasUnresolvedReview, isReviewBaseline, keepsForwardOnlyRawBasis, prepareActiveExchangeCompletion, type ReviewBaseline, type ReviewExchangeContext, type ReviewWindow } from "./state";
import { primaryEvidencePolicy, evidenceMethodNotice, retainedToolChanges, isReviewableToolObservation, hasCapturedPrimaryActivity, hasObservedOutsideCandidate, type ReviewEvidenceCaptureFailure, type ReviewEvidencePolicy, type ReviewEvidenceMethod } from "./review-evidence";

import type { ReviewReadinessController } from "./review-readiness";
import { abortedResult, executeReviewerInvocation } from "./reviewer-invocation";
import {
  LOST_GIT_BASELINE_FAILURE,
  LOST_GIT_BASELINE_NOT_ELIGIBLE_NOTE,
  WORKSPACE_CHANGES_NOT_ASSESSED,
  collectCurrentChanges,
  collectSettledEvidence,
  isProvenCancellation,
  isUnavailableEvidence,
  raceNativeDetachedWork,
  rethrowAfterRelease,
  settleReviewEvidence,
  splitReviewChanges,
  type CurrentChanges,
  type ReviewEvidenceFailure,
  type ReviewEvidenceOperation,
  type SettledBaseline,
  type UnavailableEvidence,
} from "./review-evidence-settlement";

export { isProvenCancellation, raceNativeDetachedWork };
export type { ReviewEvidenceFailure, ReviewEvidenceOperation };

/** The files of an exact patch reviewed without a snapshot comparison, and the disclosure of what is missing (#1286). */
export interface ExactChangeOnly { changes: ChangedFile[]; notice: string }

export interface ReviewRunInput {
  /** Records this run's phases under the caller's identity. Absent, nothing is
   * recorded: the shared engine never invents an owner for its evidence. */
  observation?: ReviewObservation;
  /** Automatic top-level review only. Manual review deliberately samples now. */
  readiness?: ReviewReadinessController;
  evidencePolicy?: ReviewEvidencePolicy;
  /** Trusted acquisition-only handoff when a worker captures review evidence before this call.
   * Never pass construction, checkpoint, integrity, cleanup, cancellation or reviewer failures. */
  evidenceCaptureFailure?: ReviewEvidenceCaptureFailure;
  /** Internal trusted handoff: attribution and review consume this same acquired pair.
   * `changes`, when supplied, is the caller's already-computed before→after
   * comparison of exactly this pair; it is reused, never recomputed or copied. */
  preparedSnapshots?: { before: WorkspaceSnapshot; after: WorkspaceSnapshot; toolOnlyHistory?: boolean; changes?: ChangedFile[] };
  cwd: string;
  request: string;
  /**
   * The review baseline: a completed workspace snapshot (legacy) or a typed
   * review baseline. A Git checkpoint variant settles through one frozen
   * after-checkpoint instead of a full-root workspace snapshot.
   */
  before: WorkspaceSnapshot | ReviewBaseline;
  config: ReviewGateConfig;
  evidence?: EvidenceState;
  actingUsage?: TokenUsage;
  /**
   * #1138: acting usage that earlier uncompleted settlements of this window's
   * exchange left behind, recorded together with `actingUsage`. Read when the
   * exchange is completed, not at entry, because an older settlement can defer
   * while this review is already waiting for its claim. A staged completion can
   * be undone or recorded twice, so each call returns the full total so far.
   */
  takeCarriedUsage?: () => TokenUsage | undefined;
  correctionAttemptCount?: number;
  changeIdentity?: ChangeIdentity;
  /** Exact Git-derived change data for a normalized candidate. Only valid together with changeIdentity. */
  exactChange?: ExactChangeInput;
  /**
   * #1286: no before snapshot of the workspace exists, so `exactChange` alone
   * establishes the submitted change. Settlement then compares and captures no
   * workspace snapshot, and `notice` tells reviewers which evidence is missing.
   * Requires `exactChange` and a tool basis.
   */
  exactChangeOnly?: ExactChangeOnly;
  /**
   * #1286: called when the settlement snapshot runs out of time while
   * `exactChange` is supplied. The run then reviews that patch instead of
   * following the fallback policy. The caller re-verifies the candidate and
   * discloses the missing snapshot before it answers; a rejection fails the run.
   */
  exactChangeOnSettlementTimeout?: (failure: ReviewEvidenceCaptureFailure) => Promise<ExactChangeOnly & { request: string }>;
  signal?: AbortSignal;
  notify?: (message: string) => void | Promise<void>;
  onUpdate?: (message: string) => void;
  onInvocationPrepared?: () => void | Promise<void>;
  window?: ReviewWindow;
  /** Trusted live-session scope that locates raw (non-Git) checkpoint records. */
  checkpointScope?: ReviewCheckpointScope;
  /** #758: a caller that tracks background writers (ShellStart process groups,
   * delegated subtasks) reports whether they have stopped. A lost Git
   * before-state may only be replaced by a capture taken once those writers
   * stopped — a writer that is idle during the capture and resumes afterwards
   * makes a successful capture prove nothing about the lost interval. Absent,
   * the caller tracks no writers and adoption proceeds as before. */
  allowGitBaselineAdoption?: () => boolean;
  /**
   * Whether the window this run was given is still the window the SESSION
   * reviews. `/review-clear` does not wait for a command-driven settlement (it
   * checks the flag the automatic and native runs set), so it can detach this
   * window while a Git-loss settlement awaits. A detached window keeps whatever
   * its own settlement already committed, but it never adopts a replacement
   * basis. A capture-capable native Stop also uses this to guard publication
   * and reviewer entry without opting into Git baseline replacement.
   */
  ownsReviewWindow?: () => boolean;
  /**
   * #758: this caller is a supported Pi Primary flow, so a POSITIVELY proven
   * loss of a live-armed local Git before-state may move the review window onto
   * a replacement file-snapshot basis for SUBSEQUENT work. Callers that do not
   * opt in — the native review coordinator, the delegated worker lanes, a paused
   * exchange, a reviewer question — never adopt that replacement and never
   * consume their exchange: for them a proven loss stays the ordinary #803 typed
   * evidence outcome it is for any other evidence unavailability, fallback On
   * assessing the interval with Tools only and fallback Off running no reviewer.
   */
  allowGitBaselineReplacement?: boolean;
  /**
   * #1138: automatic Primary settlement only. It runs from `agent_settled`,
   * where a refusal is an uncaught extension error, so a run that finds its
   * window owned waits for the owner instead of throwing. Honoured only together
   * with `allowGitBaselineReplacement` and `window`, the path that takes the
   * claim; explicit reviews omit it and stay refused.
   */
  waitForWindowOwner?: {
    /** Whether the settling session is still current; false ends the wait. */
    isActive: () => boolean;
    /** Consulted once the claim is taken after a wait: true when a newer agent
     * run started meanwhile, whose own settlement reviews the shared exchange. */
    deferAfterWait?: () => boolean;
  };
  /** Automatic Primary settlement only: require a qualifying call initially
   * and fresh captured reviewable activity within a passing review's response
   * loop. Explicit reviews and other callers never set it. */
  requireNewToolActivity?: boolean;
  /** InPlace same-pass response only: caller established fresh captured
   * activity. Allows review of a return to the launch state, not snapshot drift. */
  capturedPassActivity?: boolean;
  /** Caller-supplied activity since the previous review. Activity can
   * qualify a new snapshot delta but does not itself identify a mutation.
   * When absent, the shared gate uses the exchange's evidence directly. */
  qualifyingToolActivity?: boolean;
  /** Cumulative hosted tool count, sampled before review. */
  reportedActivity?: number;
  /** A hosted caller can withhold a pending retry at an unmatched boundary. */
  pendingReviewActivity?: boolean;
  /** An unmatched Stop may review independent workspace work but cannot
   * otherwise close the exchange that owns a pending mutation. */
  preserveUnmatchedExchange?: boolean;
  /** An observed mutation attempt does not need a result to be reviewable.
   * Only operation-specific evidence can establish a no-op after a pass. */
  nativeToolEvidence?: {
    readonly mutationAttempt?: boolean;
    readonly qualifyingObservation: boolean;
    readonly qualifyingPassObservation?: boolean;
    readonly interruptedPassResponse?: true;
    readonly subsequentActivity?: boolean;
  };
  /**
   * #803 Primary owners only: the window's queued originating checkpoint
   * failure (arm, settings transition or response capture), exactly as the
   * runtime record holds it. Its local warning was delivered at its origin.
   * Settled before the ordinary session-latched Tools only branch: fallback Off
   * runs no reviewer and captures no substitute; fallback On is this window's
   * typed fallback assessment. The owner consumes the record only after a
   * non-cancelled outcome reports `queuedCheckpointFailureHandled`.
   */
  queuedCheckpointFailure?: string;
  /**
   * #682: trusted host-admitted Pi executable for canonical Pi model
   * reviewers in this invocation. Launch-only: the reviewer configuration,
   * its fingerprint, and every persisted record keep the configured command.
   * Absent keeps the existing default `pi` resolution; non-Pi reviewers
   * ignore it.
   */
  admittedPiCommand?: string;
  /**
   * #736 focused-test seam for the read-only baseline verification await ONLY:
   * awaited INSIDE that verification, immediately before the checkpoint is
   * loaded, so a focused suite can hold the load unresolved and prove that a
   * cancellation still releases the run instead of parking everything that
   * conversation serializes behind it. It carries no data, decides nothing, and
   * production callers omit it.
   */
  onBaselineVerification?: () => void | Promise<void>;
  /**
   * #736 focused-test seam for the checkpoint comparison await ONLY, awaited
   * immediately before the comparison, for the same reason as
   * {@linkcode ReviewRunInput.onBaselineVerification}. Production omits it.
   */
  onCheckpointComparison?: () => void | Promise<void>;
  /**
   * #736: native automatic-review lane only. Racing an interrupted checkpoint
   * settlement is safe only because whatever the late settlement captured can be
   * released without ever being published, and releasing it is somebody's job: the
   * caller that gave up hands that cleanup here so it is tracked to completion
   * instead of leaking a checkpoint. Absent keeps the original path, so an
   * interactive review still reports a genuine checkpoint failure rather than a
   * cancellation that hides one.
   */
  onDetachedCheckpointSettlement?: (cleanup: Promise<void>) => void;
}

/** Exact Git-derived change data for a normalized candidate commit. */
export interface ExactChangeInput {
  /** Deterministic list of changed paths from Git. */
  changedPaths: string[];
  /** The exact commit patch (may be truncated). */
  patch: string;
  /** Whether the patch was truncated. */
  truncated: boolean;
  /** Paths whose diffs were omitted due to truncation. */
  omitted: Array<{ path: string; reason: string }>;
}

export interface ReviewRunOutput {
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  changed: boolean;
  changes: ChangedFile[];
  /** `snapshot_evidence_unavailable` (#803): fallback Off and review evidence
   * could not be settled. No reviewer ran and no result exists; `changed`
   * stays true because no change state was established, and the window, its
   * obligation and its history are left untouched.
   *
   * `superseded_by_newer_run` and `window_changed_while_waiting` (#1138): the run
   * waited for its window's owner, and by the time it took the claim either a
   * newer agent run had started, or the owner had completed the exchange, moved
   * its basis, or the session had stopped reviewing the window. No reviewer ran,
   * nothing was completed or written, and `changed` stays true because no change
   * state was established. */
  noReviewReason?: "background_deferred" | "reviewer_unavailable" | "no_initial_changes" | "unchanged_review_response" | "unchanged_deferred_response" | "no_new_tool_activity" | "no_new_reviewable_activity" | "snapshot_evidence_unavailable" | "git_loss_gap_without_review" | "git_loss_adoption_deferred" | "superseded_by_newer_run" | "window_changed_while_waiting";
  /** The typed evidence failure behind a fallback or unreviewed outcome (#803). */
  evidenceFailure?: ReviewEvidenceFailure;
  /** This settlement handled the supplied `queuedCheckpointFailure` (#803). */
  queuedCheckpointFailureHandled?: true;
  result?: ReviewResult;
  reviewerResults?: ReviewResult[];
  reviewerDisplayLabels?: Record<string, string>;
  bundleDir?: string;
  invocationDir?: string;
  reviewSequence?: number;
  /** Response comparison basis. For snapshot review this is the frozen after-state;
   * tool-only fallback may retain a historical basis, never a new snapshot certificate. */
  reviewedBaseline?: ReviewBaseline;
  /** #758: the review exchange this settlement completed (for a staged Git-loss
   * gap, the exchange it committed at its own boundary). A caller that records a
   * verdict or closes the window binds to THIS exchange generation: the window
   * object alone cannot say whether another run armed a newer exchange while this
   * one awaited its reviewer or a transmission. */
  settledExchange?: ReviewExchangeContext;
  /** Release a handed-off after descriptor if the caller cannot record it.
   * Cleanup only: a failed release warns, it never throws at a caller that
   * already holds a valid outcome. */
  releaseReviewedBaseline?: () => Promise<void>;
  bundleRetained?: boolean;
  error?: string;
}

export interface PausedExchangeInput {
  /** See {@linkcode ReviewRunInput.observation}. */
  observation?: ReviewObservation;
  notify?: (message: string) => void | Promise<void>;
  evidencePolicy?: ReviewEvidencePolicy;
  /** See {@linkcode ReviewRunInput.queuedCheckpointFailure}; never consumed by a pause. */
  queuedCheckpointFailure?: string;
  cwd: string;
  /** Trusted live-session scope that locates raw (non-Git) checkpoint records. */
  checkpointScope?: ReviewCheckpointScope;
  config: ReviewGateConfig;
  evidence?: EvidenceState;
  actingUsage?: TokenUsage;
  window: ReviewWindow;
  /**
   * #1079: whether the settling session is still current. A settlement that
   * finds its window owned waits for the owner, and stops waiting — without
   * settling — once this reads false.
   */
  isActive?: () => boolean;
  /** #1079: abandons a wait for the window's owner without settling. */
  signal?: AbortSignal;
  /**
   * #1079: true once a newer agent run has started since this settlement began.
   * That run shares the window's active exchange (arming never replaces a live
   * exchange), so completing it here would slice the newer run's evidence into
   * this settlement and orphan the rest. Consulted after the claim is taken and
   * again immediately before the exchange is committed.
   */
  deferCompletion?: () => boolean;
  /**
   * #1079: takes the acting usage older settlements of this same exchange left
   * behind when they did not complete it. Read synchronously at the commit, not
   * at entry, because an older settlement can defer while this one is already
   * waiting for its claim.
   */
  takeCarriedUsage?: () => TokenUsage | undefined;
}

export interface AskReviewerInput {
  observation?: ReviewObservation;
  evidencePolicy?: ReviewEvidencePolicy;
  /** See {@linkcode ReviewRunInput.queuedCheckpointFailure}; never consumed by a question. */
  queuedCheckpointFailure?: string;
  evidenceCaptureFailure?: ReviewEvidenceCaptureFailure;
  cwd: string;
  question: string;
  request: string;
  /** Review baseline (legacy snapshot or typed); a Git variant settles through one frozen ephemeral after-checkpoint. */
  before?: WorkspaceSnapshot | ReviewBaseline;
  config: ReviewGateConfig;
  evidence?: EvidenceState;
  correctionAttemptCount?: number;
  changeIdentity?: ChangeIdentity;
  signal?: AbortSignal;
  notify?: (message: string) => void | Promise<void>;
  onUpdate?: (message: string) => void;
  onInvocationPrepared?: () => void | Promise<void>;
  window?: ReviewWindow;
  /** Trusted live-session scope that locates raw (non-Git) checkpoint records. */
  checkpointScope?: ReviewCheckpointScope;
}

export interface AskReviewerOutput {
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  /** Fallback Off and review evidence unavailable (#803): no reviewer ran. */
  noReviewReason?: "snapshot_evidence_unavailable";
  evidenceFailure?: ReviewEvidenceFailure;
  changes: ChangedFile[];
  result?: ReviewResult;
  reviewerResults?: ReviewResult[];
  reviewerDisplayLabels?: Record<string, string>;
  bundleDir?: string;
  bundleRetained?: boolean;
  error?: string;
}

/**
 * #758: one Pi review at a time owns a review window's evidence bundle.
 *
 * The review sequence is read before the asynchronous bundle write and advanced
 * only afterwards, so two overlapping Pi reviews of one window can bind the same
 * numbered directory and shared `REVIEW.md` and manifest, overwriting each
 * other's patch and metadata. A settlement guard cannot detect that afterwards:
 * the later verdict would still be a snapshot verdict, just built from the other
 * run's files. Ownership is therefore exclusive for the whole run — settlement,
 * bundle publication, and invocation — and an overlapping attempt is refused
 * before it mutates the window or the bundle, so it can simply be retried once
 * the owner exits.
 *
 * A reviewer question shares that bundle: it reads the same window sequence and
 * writes the same `REVIEW.md` and `manifest.json` its reviewer is directed
 * to read, while its own answers live in a separate `questions/` directory that
 * protects none of those files. So a Pi question and a transition-enabled review
 * honor one claim: whichever arrives second is refused before it reads the
 * sequence or writes a shared artifact, and can be retried after the owner exits.
 *
 * A paused settlement honors the same claim but is not refused (#1079): it runs
 * from `agent_settled`, where a refusal is an uncaught extension error rather
 * than a retryable command, and Pi can deliver one while an earlier settlement,
 * review, or question still owns the window. It waits for the owner to release
 * and then takes the claim itself; see {@linkcode collectPausedReviewExchange}.
 * The automatic review runs from `agent_settled` too and waits the same way
 * (#1138); see {@linkcode ReviewRunInput.waitForWindowOwner}.
 *
 * Only Pi's own paths are serialized — the transition-enabled review caller that
 * owns the window's comparison boundary, the reviewer question, and the paused
 * settlement. Native rows, delegated callers, and every other Primary flow pass
 * through unchanged.
 */
const ownedPiReviewWindows = new WeakMap<ReviewWindow, Set<string>>();
const ownedPiReviewBundles = new Set<string>();
/** #1079, #1138: settlements waiting for a claim release, in arrival order. */
const piReviewWindowReleaseWaiters = new Set<() => void>();
/** How often a waiting settlement rechecks that its session is current. */
const SETTLEMENT_LIVENESS_POLL_MS = 250;

function claimPiReviewWindow(window: ReviewWindow): (() => void) | undefined {
  const key = window.bundleDir === undefined ? undefined : resolve(window.bundleDir);
  if (ownedPiReviewWindows.has(window) || (key !== undefined && ownedPiReviewBundles.has(key))) return;
  const keys = new Set<string>();
  if (key !== undefined) {
    keys.add(key);
    ownedPiReviewBundles.add(key);
  }
  ownedPiReviewWindows.set(window, keys);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ownedPiReviewWindows.delete(window);
    for (const bundleKey of keys) ownedPiReviewBundles.delete(bundleKey);
    // Wake every waiter in arrival order; each retries the claim, and any that
    // loses to an earlier waiter or a new owner waits again.
    const waiters = [...piReviewWindowReleaseWaiters];
    piReviewWindowReleaseWaiters.clear();
    for (const wake of waiters) wake();
  };
}

/**
 * #1079: resolves true at the next Pi claim release, or false once the waiter's
 * session is no longer current or its signal aborts. Liveness is rechecked on an
 * unreferenced timer, because an owner that is not tied to the session (a
 * restored window over the same bundle, for example) may never release while
 * the session that is waiting ends.
 */
function waitForPiReviewWindowRelease(isActive: (() => boolean) | undefined, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted || isActive?.() === false) return Promise.resolve(false);
  return new Promise<boolean>((resolvePromise) => {
    let poll: ReturnType<typeof setInterval> | undefined;
    const finish = (released: boolean): void => {
      piReviewWindowReleaseWaiters.delete(onRelease);
      signal?.removeEventListener("abort", onAbort);
      if (poll !== undefined) clearInterval(poll);
      resolvePromise(released);
    };
    const onRelease = (): void => finish(true);
    const onAbort = (): void => finish(false);
    piReviewWindowReleaseWaiters.add(onRelease);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (isActive) {
      poll = setInterval(() => { if (!isActive()) finish(false); }, SETTLEMENT_LIVENESS_POLL_MS);
      poll.unref?.();
    }
  });
}

export function runReview(input: ReviewRunInput): Promise<ReviewRunOutput> {
  // A native Stop owns a broader settlement (including deferral, ownership
  // checks and recording). Only the nested phases are shared in that case.
  if (input.observation?.backend === "claude" || input.observation?.backend === "codex") return runReviewWithOwnership(input);
  return observeReviewPhase({
    observation: input.observation, event: "review.settle", reason: "settlement", startLevel: "info", signal: input.signal,
    describe: (output) => describeReviewOutput(output, input.signal),
  }, () => runReviewWithOwnership(input));
}

async function runReviewWithOwnership(input: ReviewRunInput): Promise<ReviewRunOutput> {
  const ownedWindow = input.allowGitBaselineReplacement === true ? input.window : undefined;
  if (!ownedWindow) return runReviewCore(input);
  const entryExchange = ownedWindow.activeExchange;
  const entryBaseline = ownedWindow.baseline;
  let waited = false;
  let release = claimPiReviewWindow(ownedWindow);
  if (!release) {
    if (input.signal?.aborted) return cancelledReviewOutput();
    const wait = input.waitForWindowOwner;
    if (!wait) throw new Error("review gate: this review window already has a review in progress; retry after it settles");
    waited = true;
    input.onUpdate?.("waiting for the review window to be released");
    if (input.observation) logApplicationEvent({ ...input.observation, event: "review.settle", outcome: "queued", reason: "previous-review" });
    while (!release) {
      const released = await waitForPiReviewWindowRelease(wait.isActive, input.signal);
      // An ended session settles as a cancellation: no claim and no verdict.
      if (!released || input.signal?.aborted || !wait.isActive()) return cancelledReviewOutput();
      release = claimPiReviewWindow(ownedWindow);
    }
  }
  try {
    if (waited) {
      // This run's inputs were bound before the wait. A newer run's settlement
      // reviews the shared exchange itself. Otherwise an owner that completed the
      // exchange records its verdict only after releasing the claim, so reviewing
      // the window here would race that recording with inputs it made stale.
      if (input.waitForWindowOwner?.deferAfterWait?.()) {
        return { changed: true, changes: [], noReviewReason: "superseded_by_newer_run" };
      }
      if (!ownedWindow.activeExchange || ownedWindow.activeExchange !== entryExchange
        || ownedWindow.baseline !== entryBaseline || input.ownsReviewWindow?.() === false) {
        return { changed: true, changes: [], noReviewReason: "window_changed_while_waiting" };
      }
      input.onUpdate?.("reviewing changes");
    }
    return await runReviewCore(input);
  } finally {
    release();
  }
}

function backgroundDeferred(input: ReviewRunInput): ReviewRunOutput {
  return input.signal?.aborted ? cancelledReviewOutput()
    : { changed: false, changes: [], noReviewReason: "background_deferred" };
}

async function runReviewCore(input: ReviewRunInput): Promise<ReviewRunOutput> {
  const validationError = input.changeIdentity !== undefined ? validateChangeIdentity(input.changeIdentity) : undefined;
  if (validationError) {
    return { changed: false, changes: [], error: `Invalid changeIdentity: ${validationError}` };
  }
  // exactChange requires changeIdentity and must be well-formed.
  if (input.exactChange !== undefined) {
    if (input.changeIdentity === undefined) {
      return { changed: false, changes: [], error: "exactChange requires changeIdentity to be set." };
    }
    const ec = input.exactChange;
    if (typeof ec !== "object" || ec === null || Array.isArray(ec)) {
      return { changed: false, changes: [], error: "exactChange must be an object." };
    }
    if (!Array.isArray(ec.changedPaths)) {
      return { changed: false, changes: [], error: "exactChange.changedPaths must be an array." };
    }
    if (typeof ec.patch !== "string") {
      return { changed: false, changes: [], error: "exactChange.patch must be a string." };
    }
    if (typeof ec.truncated !== "boolean") {
      return { changed: false, changes: [], error: "exactChange.truncated must be a boolean." };
    }
    if (!Array.isArray(ec.omitted)) {
      return { changed: false, changes: [], error: "exactChange.omitted must be an array." };
    }
    // Validate changedPaths members: each must be a non-empty string.
    const changedPathSet = new Set<string>();
    for (const path of ec.changedPaths) {
      if (typeof path !== "string" || path.length === 0) {
        return { changed: false, changes: [], error: "exactChange.changedPaths must contain non-empty strings." };
      }
      changedPathSet.add(path);
    }
    // Validate omitted members: each must be an object with string path and reason;
    // omitted paths must belong to changedPaths.
    for (const item of ec.omitted) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        return { changed: false, changes: [], error: "exactChange.omitted entries must be objects." };
      }
      if (typeof (item as Record<string, unknown>).path !== "string") {
        return { changed: false, changes: [], error: "exactChange.omitted entries must have a string path." };
      }
      if (typeof (item as Record<string, unknown>).reason !== "string") {
        return { changed: false, changes: [], error: "exactChange.omitted entries must have a string reason." };
      }
      if (!changedPathSet.has((item as Record<string, unknown>).path as string)) {
        return { changed: false, changes: [], error: "exactChange.omitted path not in changedPaths." };
      }
    }
    // Truncation consistency: if not truncated, omitted must be empty.
    if (!ec.truncated && ec.omitted.length > 0) {
      return { changed: false, changes: [], error: "exactChange cannot have omitted entries when truncated is false." };
    }
    // Patch byte limit: patch must not exceed configured maxPatchBytes.
    if (Buffer.byteLength(ec.patch, "utf8") > input.config.maxPatchBytes) {
      return { changed: false, changes: [], error: "exactChange.patch exceeds maxPatchBytes." };
    }
  }
  if (input.exactChangeOnly !== undefined && (input.exactChange === undefined || input.evidenceCaptureFailure !== undefined
    || !isReviewBaseline(input.before) || input.before.kind !== "tool")) {
    return { changed: false, changes: [], error: "exactChangeOnly requires exactChange and a tool basis, without an evidence capture failure." };
  }
  // Unified Git and raw baselines settle against one frozen after-checkpoint.
  // Legacy baselines retain their original fail-closed settlement paths.
  //
  // #758: a Pi snapshot run binds the exchange generation it started from. The
  // comparison and the evidence collection both await, and completion happens
  // after them, so a newer exchange armed in that interval would otherwise be
  // the one this older review completes — and its completion would then look
  // legitimate to a caller that can only inspect the reported outcome.
  const ownedWindow = input.allowGitBaselineReplacement === true || ownsNativeReviewSettlement(input) ? input.window : undefined;
  const boundWindowBasis = ownedWindow?.baseline;
  const boundExchange = ownedWindow?.activeExchange;
  const boundExchangeBasis = boundExchange?.baseline;
  const boundExchangeCount = ownedWindow?.exchanges.length;
  const boundNextSequence = ownedWindow?.nextExchangeSequence;
  // `checkBasis` distinguishes a settlement that must still hold the basis it
  // bound (a snapshot comparison) from one that legitimately moved it: an
  // ordinary Tools-only fallback promotes a new basis for this run, so its
  // generation recheck at completion must not reject its own promotion.
  const requireSettlementOwner = (checkBasis: boolean): void => {
    if (ownedWindow && (input.ownsReviewWindow?.() === false
      || ownedWindow.activeExchange !== boundExchange
      || ownedWindow.exchanges.length !== boundExchangeCount
      || ownedWindow.nextExchangeSequence !== boundNextSequence
      || (checkBasis && (ownedWindow.baseline !== boundWindowBasis
        || boundExchange?.baseline !== boundExchangeBasis)))) {
      throw new Error("review gate: snapshot exchange ownership changed before completion; retry review");
    }
  };
  let settlement: SettledBaseline | UnavailableEvidence;
  try {
    // Window ownership and evidence draining can both have waited since
    // settlement. Never start the after-capture on the original idle sample.
    if (input.readiness) {
      if (!await input.readiness.check()) return backgroundDeferred(input);
      requireSettlementOwner(true);
    }
    // `adoptReplacementBaseline`: only this review run owns the window's
    // comparison boundary, so only it may move that boundary forward after a
    // proven Git before-state loss, and only where a Pi Primary flow opted in.
    // A reviewer question, a paused settlement, and every caller that cannot
    // perform a Tools-only review never do.
    settlement = await settleReviewEvidence(input, {
      deferRecoveredBaselinePromotion: true,
      adoptReplacementBaseline: input.allowGitBaselineReplacement === true,
      requireBeforeFallbackPromotion: () => requireSettlementOwner(true),
    });
  } catch (error) {
    // A deliberate cancellation of this run — its own signal plus an
    // abort-classified cause — is the expected lifecycle outcome, not an
    // extension failure: report the existing aborted run result so the owning
    // flow runs its cancellation path. Genuine capture, integrity, and release
    // failures still throw, including one that raced the same abort. An
    // ephemeral-release failure never reaches here: cleanup warns instead.
    if (!isProvenCancellation(input.signal, error)) throw error;
    return cancelledReviewOutput();
  }
  if (isUnavailableEvidence(settlement)) {
    // #803 fallback Off: nothing was captured or published, so a cancellation
    // keeps its ordinary outcome and otherwise the run ends unreviewed.
    if (input.signal?.aborted) return cancelledReviewOutput();
    return { changed: true, changes: [], noReviewReason: settlement.noReviewReason ?? "snapshot_evidence_unavailable",
      evidenceCoverageNotice: settlement.evidenceCoverageNotice, evidenceFailure: settlement.evidenceUnavailable,
      ...(settlement.queuedFailureHandled ? { queuedCheckpointFailureHandled: true as const } : {}) };
  }
  const settled = settlement;
  // Deliberate settlement boundary — not an error classifier. The run's own
  // signal belongs to the review cancellation controller, and every path that
  // aborts it is an intentional cancellation (terminal Escape, /review-cancel,
  // a cancelled parent run, or session shutdown). A cancelled run never
  // continues into a review decision: a no-review outcome would let the owner
  // settle or close the window as though a pass had completed.
  if (input.signal?.aborted) {
    // The cancelled run never owns the frozen after-checkpoint. A staged
    // recovery (tool-baseline branch) restores its original window/exchange
    // bases before releasing. Cleanup never replaces the cancellation: a failed
    // release is a warning beside the aborted result.
    if (settled.cancelSettlement) await settled.cancelSettlement();
    else if (settled.releaseOrphan) await settled.releaseOrphan();
    return cancelledReviewOutput();
  }
  try {
    const output = await runReviewSettled(input, settled, requireSettlementOwner);
    if (output.noReviewReason === "background_deferred") return output;
    if (output.noReviewReason === "reviewer_unavailable") return output;
    return { ...output, evidenceMethod: settled.evidenceMethod, evidenceCoverageNotice: settled.evidenceCoverageNotice,
      ...(settled.evidenceFailure ? { evidenceFailure: settled.evidenceFailure } : {}),
      ...(settled.queuedFailureHandled ? { queuedCheckpointFailureHandled: true as const } : {}) };
  } catch (error) {
    // The staged recovery is reversible only until its explicit pre-invocation
    // commitment boundary. Once bundle/preparation/invocation starts, the
    // recovered baseline stays under ordinary window/persistence ownership and
    // the actual aborted invocation result is returned above; no later error
    // may release it or synthesize a zero-reviewer cancellation.
    // A staged Git-loss gap exchange without a rollback handler (the ordinary
    // #803 disposition a non-adopting run takes) still owns an uncommitted
    // exchange: its pre-invocation cancellation boundary is the same boundary,
    // and nothing was appended or published, so it follows the aborted
    // lifecycle rather than surfacing as a run failure.
    if (error instanceof PreInvocationRecoveryCancelled
      && settled.checkGapExchangeBeforeCompletion !== undefined && !settled.cancelSettlement) {
      return cancelledReviewOutput();
    }
    if (settled.cancelSettlement) {
      if (error instanceof PreInvocationRecoveryCancelled) {
        const cancelled = await settled.cancelSettlement();
        if (cancelled) return cancelledReviewOutput();
        throw error;
      }
      // Every genuine failure still inside the reversible precommit interval
      // must restore the original bases and release the private capture before
      // its own error is rethrown. After commitment this is a no-op: the
      // recovered owner stays under normal window/persistence ownership.
      await settled.cancelSettlement();
    }
    throw error;
  } finally {
    // No completed pass owns the frozen after-checkpoint on any earlier exit
    // (no-change, abort, error): release the ephemeral pin. Cleanup never
    // decides the outcome the caller receives: a failed release is a warning
    // beside a valid verdict, never a replacement for it.
    if (!settled.ownershipTransferred && settled.releaseOrphan) {
      await settled.releaseOrphan();
    }
  }
}

function ownsNativeReviewSettlement(input: ReviewRunInput): boolean {
  return input.nativeToolEvidence !== undefined && input.ownsReviewWindow !== undefined;
}

async function runReviewSettled(
  input: ReviewRunInput, settled: SettledBaseline, requireSettlementOwner: (checkBasis: boolean) => void,
): Promise<ReviewRunOutput> {
  // Stage unavailable automatic runs too: testing eligibility must not
  // consume an exchange that still needs a reviewer.
  const unavailable = input.requireNewToolActivity === true && !input.config.enabled;
  const stageNative = ownsNativeReviewSettlement(input);
  const stageExchange = stageNative || unavailable;
  const correctionAttemptCount = input.correctionAttemptCount ?? 0;
  const guidanceEscalation = buildGuidanceEscalation(input.config, correctionAttemptCount);
  const workspaceChanges = settled.workspaceChanges;
  // Without a snapshot comparison for either view, the exact patch decides which observed
  // paths are submitted; those are never repeated as side effects.
  const exactPaths = settled.exactChangeOnly || settled.exchangeUnmeasured ? new Set(input.exactChange?.changedPaths) : undefined;
  const outsideExactChange = (found: ChangedFile[]): ChangedFile[] =>
    exactPaths ? found.filter((change) => !exactPaths.has(change.path)) : found;
  const evidenceChanges = settled.evidenceMethod !== "snapshot"
    ? retainedToolChanges(input.evidence)
    : input.evidence
      ? await collectSettledEvidence(input.evidence, input.cwd, input.config, workspaceChanges, undefined, Boolean(settled.reviewedBaseline && settled.reviewedBaseline.kind !== "snapshot"), settled.frozenCandidateAfter, settled.evidenceRoots ?? settled.evidenceRoot)
      : [];
  const split = splitReviewChanges(workspaceChanges, outsideExactChange(evidenceChanges));
  const { changes, sideEffectChanges } = split;

  // When exactChange is present with nonempty changedPaths, treat as reviewable
  // even if workspace snapshots show no content hash changes (e.g., mode-only or binary changes).
  const hasExactChanges = settled.evidenceMethod === "snapshot" && input.exactChange !== undefined && input.exactChange.changedPaths.length > 0;
  const previousExchange = input.window?.exchanges.at(-1);
  const exchangeSequence = input.window?.activeExchange?.sequence;
  const reviewResponseMode = input.window?.activeExchange?.reviewResponseMode;
  const interruptedAt = input.window?.activeExchange?.interruptedPassNextSequence;
  const userJoined = input.window?.activeExchange?.passResponseUserJoined;
  const subsequentDiscovery = input.window?.activeExchange?.subsequentDiscoveryActivity;
  const interruptedPassResponse = input.nativeToolEvidence?.interruptedPassResponse || interruptedAt !== undefined;
  const exchangeWorkspaceChanges = settled.exchangeWorkspaceChanges;
  const exchangeEvidenceChanges = settled.evidenceMethod !== "snapshot"
    ? retainedToolChanges(input.evidence, exchangeSequence)
    : input.evidence && exchangeSequence !== undefined
      ? await collectSettledEvidence(input.evidence, input.cwd, input.config, exchangeWorkspaceChanges, exchangeSequence, Boolean(settled.reviewedBaseline && settled.reviewedBaseline.kind !== "snapshot"), settled.frozenCandidateAfter, settled.evidenceRoots ?? settled.evidenceRoot)
      : evidenceChanges;
  const exchangeSplit = splitReviewChanges(exchangeWorkspaceChanges, outsideExactChange(exchangeEvidenceChanges));
  const exchangeWorkspacePatch = exchangeWorkspaceChanges.length > 0 || settled.exactChangeOnly || settled.exchangeUnmeasured
    ? (settled.exchangePatch ?? buildUnifiedPatch(exchangeWorkspaceChanges, input.config.maxPatchBytes)).patch
    : "";
  const exchangeSideEffectPatch = exchangeSplit.sideEffectChanges.length > 0
    ? buildUnifiedPatch(exchangeSplit.sideEffectChanges, input.config.maxPatchBytes).patch
    : "";
  // A staged Git-loss settlement owns the exchange it is about to complete:
  // verifying after the completion is too late to stop consuming the wrong one.
  // Every settlement owns the exchange generation it bound for the same reason:
  // the comparison, the evidence pass, and a fallback's mandatory warning all
  // awaited. Only a snapshot settlement must still hold its original basis.
  // A writer can invalidate the capture itself, even when the comparison
  // appears empty. Leave the exchange open in that case.
  if (input.readiness && !await input.readiness.check()) {
    await settled.cancelSettlement?.();
    return backgroundDeferred(input);
  }
  requireSettlementOwner(settled.evidenceMethod === "snapshot");
  settled.checkGapExchangeBeforeCompletion?.();
  const stagedGap = settled.checkGapExchangeBeforeCompletion !== undefined;
  const unassessedWorkspacePatch = settled.evidenceMethod === "tool-only-fallback"
    ? WORKSPACE_CHANGES_NOT_ASSESSED
    : settled.evidenceMethod === "tool-only" && input.nativeToolEvidence !== undefined
      ? "(workspace changes not assessed; configured Tools only)"
      : undefined;
  const exchangeInput = {
      workspaceChanges: exchangeWorkspaceChanges,
      sideEffectChanges: exchangeSplit.sideEffectChanges,
      // An unmeasured delta is not an empty workspace patch.
      workspacePatch: unassessedWorkspacePatch ?? exchangeWorkspacePatch,
      sideEffectPatch: exchangeSideEffectPatch,
      actingUsage: combineTokenUsage(input.takeCarriedUsage?.(), input.actingUsage),
  };
  // A staged Git-loss settlement can still be cancelled after the pre-commit
  // artifact await, and that await yields to session persistence. Its exchange
  // is therefore prepared, never appended, until the ownership recheck below:
  // a provisional completion must never reach the session sidecar.
  const pendingGap = stagedGap && input.window ? prepareActiveExchangeCompletion(input.window, exchangeInput) : undefined;
  const pendingExchange = stageExchange && input.window && !stagedGap ? prepareActiveExchangeCompletion(input.window, exchangeInput) : undefined;
  const completedExchange = stagedGap ? pendingGap?.exchange : stageExchange ? pendingExchange?.exchange
    : input.window ? completeActiveExchange(input.window, exchangeInput) : undefined;
  if (completedExchange) {
    if (input.reportedActivity !== undefined) completedExchange.reportedActivity = input.reportedActivity;
    if (settled.evidenceMethod === "snapshot") completedExchange.windowChangeDigest = windowChangeDigest(workspaceChanges);
  }
  const prospectiveExchanges = () => stageNative && completedExchange
    ? [...input.window!.exchanges, completedExchange] : input.window?.exchanges;
  const commitStagedGap = (): void => {
    const completion = pendingGap?.commit();
    if (completion !== undefined) settled.recordGapExchangeCompletion?.(completion);
  };
  const completeStagedGap = (): void => {
    settled.checkGapExchangeBeforeCompletion?.();
    commitStagedGap();
  };
  const commitNative = (publish?: () => void): void => {
    input.signal?.throwIfAborted();
    requireSettlementOwner(settled.evidenceMethod === "snapshot");
    settled.checkGapExchangeBeforeCompletion?.();
    input.signal?.throwIfAborted();
    publish?.();
    pendingExchange?.commit();
    commitStagedGap();
    settled.promoteBaseline?.();
  };
  /** #758: the exchange this settlement completed — or, for a staged gap, the
   * exchange it commits at its own boundary — travels with the outcome, so a
   * caller binds its verdict to THIS exchange generation rather than to the
   * window object alone. */
  const settledExchangeOf = (output: ReviewRunOutput): ReviewRunOutput =>
    completedExchange === undefined || output.settledExchange !== undefined
      ? output
      : { ...output, settledExchange: completedExchange };
  // A native operation has display evidence, never a host-captured target
  // snapshot. A fresh observed outside target is independently reviewable
  // even when the submitted workspace has no delta. Keep the attribution
  // checks below; old exchanges cannot re-arm a pass.
  const outsideOperation = completedExchange?.evidenceEvents.some(event =>
    event.phase === "tool_call" && hasObservedOutsideCandidate(event, input.cwd, settled.evidenceRoot ?? input.cwd)) === true;
  const exchangeTools = completedExchange?.evidenceEvents ?? input.evidence?.events ?? [];
  const hasToolEvents = exchangeTools.some(event => event.phase !== "peer_message");
  const retainedObservationNeedsReview = input.evidence?.requiresReview === true
    && (settled.evidenceMethod === "snapshot" || hasToolEvents);
  const observedToolWork = settled.evidenceMethod !== "snapshot" && (settled.primaryToolChangeGate
    ? exchangeTools.some(isReviewableToolObservation) : hasToolEvents);
  // Tool activity admits a new snapshot delta, but is not itself a write.
  // Use the current exchange, not the cumulative window, for both facts.
  const primaryScope = (input.evidencePolicy?.scope ?? "primary") === "primary";
  const positiveWriteIn = (exchange: ReviewExchangeContext | undefined): boolean =>
    exchange?.evidenceEvents.some(isReviewableToolObservation) === true;
  const positiveExchangeWrite = positiveWriteIn(completedExchange);
  // An open window may reuse the same baseline across several exchanges.
  // Do not attribute an earlier idle turn's still-visible delta to a later read.
  // Retry eligibility belongs to the original assessment, not a later read.
  const retry = input.requireNewToolActivity === true && input.pendingReviewActivity !== false
    && input.window !== undefined && hasPendingReviewActivity(input.window);
  const exchangeDelta = settled.evidenceMethod === "snapshot"
    && (exchangeSplit.sideEffectChanges.length > 0 || (exchangeWorkspaceChanges.length > 0
      && (previousExchange?.causedByReviewSequence !== completedExchange?.causedByReviewSequence
        || (previousExchange?.windowChangeDigest !== undefined && completedExchange
          ? previousExchange.windowChangeDigest !== completedExchange.windowChangeDigest
          : !isDeepStrictEqual(previousExchange?.workspaceChanges, exchangeWorkspaceChanges)))));
  // A caller that records no evidence of its own (the native lane) supplies the
  // actual tool-activity fact; every other caller derives it from the events
  // this exchange observed.
  // A landing can advance the exchange's display slice past a user's tool
  // call without absorbing the file it changed. Keep the original exchange
  // and first-request boundaries when consulting the retained evidence.
  const userToolActivity = input.nativeToolEvidence?.subsequentActivity ?? (userJoined && (subsequentDiscovery
    || input.window?.evidence.events.some(event => event.phase === "tool_call" && event.exchangeSequence === exchangeSequence
      && (interruptedAt === undefined || event.sequence >= interruptedAt))));
  const exchangeToolActive = input.qualifyingToolActivity !== undefined
    ? input.qualifyingToolActivity === true
    : userToolActivity === true || completedExchange?.discoveryActivity === true || (completedExchange !== undefined && hasToolEvents);
  // Since-verdict activity still governs retries and corrections. A fresh
  // workspace delta needs activity in this exchange, not a previous read.
  const deltaActivity = exchangeDelta && exchangeToolActive && (input.reportedActivity === undefined
    || previousExchange?.reportedActivity !== input.reportedActivity);
  // A later prompt's tools can independently qualify a snapshot delta. With
  // Tools only, a read cannot borrow an interrupted rewrite's completed pair.
  const freshDelta = deltaActivity && userToolActivity;
  // Snapshot Primary: a known write is reviewable work even with no content
  // delta. Tools only already counts positive observations above.
  const positiveSnapshotWork = primaryScope && settled.evidenceMethod === "snapshot"
    && (positiveExchangeWrite || input.nativeToolEvidence?.mutationAttempt === true);
  const exchangeHasReviewableChanges = outsideOperation || exchangeWorkspaceChanges.length > 0 || exchangeSplit.sideEffectChanges.length > 0 || hasExactChanges || retainedObservationNeedsReview || observedToolWork || positiveSnapshotWork;
  const syncUnreviewedExchangeArtifacts = async (): Promise<void> => {
    if (input.window?.bundleDir) {
      await syncReviewWindowArtifacts({
        dir: input.window.bundleDir,
        cwd: input.cwd,
        workspaceRoot: settled.evidenceRoot,
        currentReviewSequence: Math.max(1, input.window.nextReviewSequence - 1),
        exchanges: input.window.exchanges,
      });
    }
  };
  // A pass response is not a new task. Neither another writer's delta nor
  // a call without captured reviewable activity invalidates that actual pass.
  // Use the completed exchange: completion deliberately clears activeExchange.
  const lastReview = input.window?.reviewHistory.at(-1);
  const responseExchange = completedExchange ?? input.window?.exchanges.at(-1);
  const passResponse = lastReview?.verdict === "pass"
    && responseExchange?.causedByReviewSequence === lastReview.sequence
    && responseExchange.causedByReviewVerdict === "pass"
    && responseExchange.reviewResponseMode === "observation"
    && ((!userJoined && responseExchange.userRequests.length === 0) || (interruptedPassResponse && !freshDelta));
  // #736: a caller that cannot record tool evidence passes its own
  // qualifying-activity fact, and it replaces the evidence-derived one here and
  // at the #461 gate below. Absent, both stay evidence-derived.
  const nativeTools = settled.evidenceMethod !== "snapshot" ? input.nativeToolEvidence : undefined;
  const callerQualifyingToolActivity = input.qualifyingToolActivity !== undefined || nativeTools !== undefined;
  // #754: under snapshot evidence the caller's fact means only that tools were
  // actually active; it qualifies with an actual exchange delta or a positive
  // write observation, never on a tool category. The same-pass gate below
  // checks the individual write rather than relying on any completed pair.
  // A requested correction is an independent validation reason even if
  // addressing it left the tree unchanged. It still needs tool activity.
  const correctionActivity = settled.evidenceMethod === "snapshot" && exchangeToolActive
    && (reviewResponseMode === "correction" || hasUnresolvedReview(input.window));
  const qualifyingToolActivity = input.qualifyingToolActivity === true
    && (nativeTools !== undefined
      ? nativeTools.qualifyingObservation
      : settled.evidenceMethod !== "snapshot" || deltaActivity || positiveExchangeWrite || correctionActivity);
  // #758: what makes tool activity qualifying is the last real review, never the
  // kind of checkpoint the window happens to carry. Installing, replacing, or
  // combining Git and raw before-states moves evidence boundaries only; it must
  // not spend or age a qualifying write that is still waiting since that review.
  const capturedIn = (exchange: ReviewExchangeContext): boolean => {
    // A landing can move the display offset past the response's own write,
    // too. The operation gate scopes retained calls by exchange sequence.
    const events = exchange === completedExchange ? input.evidence?.events ?? exchange.evidenceEvents : exchange.evidenceEvents;
    return hasCapturedPrimaryActivity(input.evidence, events, input.cwd,
      settled.evidenceRoot ?? input.cwd, exchange.sequence);
  };
  // #758: a forward-only raw window keeps the interval it never assessed. When a
  // newer observation exchange is armed on the same actual pass, the shortcut must
  // not lose that interval's captured write — but it is consulted only when this
  // response has reviewable changes of its own, so an unchanged response still
  // never becomes a review, and the stricter per-exchange attribution stands.
  const earlierCapturedPassActivity = (): boolean => {
    const window = input.window;
    return settled.evidenceMethod === "snapshot" && exchangeHasReviewableChanges
      && window !== undefined && keepsForwardOnlyRawBasis(window, input.cwd)
      && window.exchanges.some((exchange) => exchange !== completedExchange
        && exchange.causedByReviewSequence === lastReview?.sequence
        && (exchange.capturedGapPassActivity === true || capturedIn(exchange)));
  };
  // Confirmation is not a fresh task. Only this session's write evidence
  // can rearm a pass; a workspace delta plus unrelated activity cannot.
  const capturedPassActivity = input.capturedPassActivity === true || (input.requireNewToolActivity === true && passResponse
    && (callerQualifyingToolActivity
      ? input.nativeToolEvidence?.qualifyingPassObservation === true
      : (!(settled.evidenceMethod === "snapshot" && responseExchange.activityCutoff === true)
          && capturedIn(responseExchange))
        || earlierCapturedPassActivity()));
  const throwIfPreInvocationRecoveryCancelled = (): void => {
    // Both staged shapes stop here: a staged recovery with its rollback handler,
    // and a staged Git-loss gap exchange that is appended only at this boundary.
    if (settled.cancelSettlement === undefined && settled.checkGapExchangeBeforeCompletion === undefined) return;
    try {
      input.signal?.throwIfAborted();
    } catch (error) {
      if (isProvenCancellation(input.signal, error)) throw new PreInvocationRecoveryCancelled();
      throw error;
    }
  };
  // A staged Tool-baseline recovery is not published to the canonical window
  // until this run leaves its reversible pre-invocation interval. No-review
  // outcomes are unchanged: after their artifact synchronization they check
  // the owned signal, then establish the recovered basis before return.
  const completeWithoutInvocation = async (output: ReviewRunOutput, syncArtifacts = false): Promise<ReviewRunOutput> => {
    if (stageNative) {
      if (input.preserveUnmatchedExchange) {
        await settled.cancelSettlement?.();
        return output;
      }
      if (syncArtifacts && input.window?.bundleDir) {
        await syncNativeReviewWindowArtifacts({
          dir: input.window.bundleDir, cwd: input.cwd, workspaceRoot: settled.evidenceRoot,
          currentReviewSequence: Math.max(1, input.window.nextReviewSequence - 1),
          exchanges: prospectiveExchanges() ?? [],
        }, commitNative);
      } else commitNative();
      return settledExchangeOf(output);
    }
    pendingExchange?.commit();
    if (syncArtifacts) await syncUnreviewedExchangeArtifacts();
    throwIfPreInvocationRecoveryCancelled();
    completeStagedGap();
    settled.promoteBaseline?.();
    // #758: the completed exchange is part of this outcome's identity. A caller
    // that records a verdict or closes the window binds to THIS exchange, so a
    // newer one armed on the same window while it awaited cannot be relabelled.
    output = settledExchangeOf(output);
    // A staged gap exchange is appended only after the artifact pass above, so
    // its own exchange files are written by this same pass that owns them.
    if (syncArtifacts && pendingGap !== undefined) await syncUnreviewedExchangeArtifacts();
    if (settled.evidenceFailure?.reason === LOST_GIT_BASELINE_FAILURE.reason && input.allowGitBaselineReplacement === true) {
      // The eligibility gates above may still skip a Tools-only Git-loss
      // assessment. Its empty change arrays are empty because the interval was
      // never measured, so this is never reported as an unchanged response: the
      // verified replacement stays open for subsequent work.
      //
      // Only a run that opted into the Git-loss transition reports that outcome.
      // A caller that never adopts — the native lane, a worker lane — keeps the
      // ordinary #803 reason its host already maps, so this adds no new outcome
      // to a lane that cannot own a forward-only gap.
      if (input.evidence) recordReviewEvidenceNote(input.evidence, LOST_GIT_BASELINE_NOT_ELIGIBLE_NOTE);
      // Only now, with the completion committed and owned, is the gap exchange
      // published to the window's bundle.
      if (pendingGap) await syncUnreviewedExchangeArtifacts();
      return { ...output, changed: true, noReviewReason: "git_loss_gap_without_review" };
    }
    return output;
  };
  if (!retry && input.requireNewToolActivity === true && passResponse && !capturedPassActivity) {
    // A later user exchange reuses the window baseline, not this response's
    // reviewed after-state. Compare like with like while retaining the actual
    // response delta for notices and explicit review.
    if (completedExchange && settled.evidenceMethod === "snapshot" && !completedExchange.activityCutoff) {
      completedExchange.quietPassResponse = true;
    }
    return await completeWithoutInvocation({ changed: false, changes, noReviewReason: "no_new_reviewable_activity" }, true);
  }
  if (!retry && (reviewResponseMode === "observation" || reviewResponseMode === "deferred") && !exchangeHasReviewableChanges && !capturedPassActivity) {
    return await completeWithoutInvocation({
      changed: false,
      changes,
      noReviewReason: reviewResponseMode === "deferred"
        ? "unchanged_deferred_response"
        : "unchanged_review_response",
    }, true);
  }
  const isCorrectionValidation = hasUnresolvedReview(input.window) || correctionAttemptCount > 0;
  // #754: a known write in THIS exchange is reviewable Primary work even when
  // it left the workspace unchanged. An earlier unreviewed exchange's write (a
  // paused turn, an unassessed #758 gap) never turns a later unchanged run into
  // a review: it keeps only its ordinary #461 activity eligibility below.
  if (!retry && settled.evidenceMethod === "snapshot" && changes.length === 0 && !isCorrectionValidation && !hasExactChanges && !outsideOperation && !capturedPassActivity && !positiveSnapshotWork && input.evidence?.requiresReview !== true) {
    return completeWithoutInvocation({ changed: false, changes, noReviewReason: "no_initial_changes" });
  }
  // #465: an evidence method, its warning, an assistant summary, or
  // read-only/unknown observations are not work. Primary Tools only review
  // needs retained changes, a positive write observation (#754), or an
  // outstanding correction — the same no-change rule snapshots apply.
  const initial = !isCorrectionValidation && lastReview === undefined;
  // Evidence selection never establishes work. A confirmed landing or an
  // attributed write call can survive loss of the detailed observations.
  const landedWork = initial && (completedExchange?.landedWork || input.window?.exchanges.some(exchange => exchange.landedWork));
  const mutationAttempt = initial && (landedWork || (callerQualifyingToolActivity
    ? input.nativeToolEvidence?.mutationAttempt ?? (exchangeToolActive && positiveExchangeWrite)
    : hasNewQualifyingToolCall(input.window)));
  const explicitFallback = initial && input.requireNewToolActivity !== true && settled.evidenceFailure !== undefined;
  if (!retry && settled.primaryToolChangeGate && changes.length === 0 && sideEffectChanges.length === 0 && !isCorrectionValidation && !capturedPassActivity
    && input.evidence?.requiresReview !== true && !explicitFallback && !mutationAttempt && !(input.evidence?.events ?? []).some(isReviewableToolObservation)) {
    return completeWithoutInvocation({ changed: false, changes, noReviewReason: "no_initial_changes" });
  }
  // #461: idle drift alone does not start review. Keep the window and any
  // unresolved feedback open for later work.
  const activity = initial
    ? mutationAttempt || deltaActivity
    : callerQualifyingToolActivity
      // A scoped write proves activity for a correction or an interrupted
      // response joined by a prompt. Native child writes have no root activity
      // note. A pass response still needs its own qualifying write above.
      ? qualifyingToolActivity || (input.nativeToolEvidence?.mutationAttempt === true
          && (isCorrectionValidation || !!completedExchange?.userRequests.length))
      : hasNewQualifyingToolCall(input.window) || deltaActivity || correctionActivity;
  if (!retry && input.requireNewToolActivity === true && !capturedPassActivity && !activity) {
    return await completeWithoutInvocation({ changed: false, changes, noReviewReason: "no_new_tool_activity" }, true);
  }
  if (unavailable) {
    await settled.cancelSettlement?.();
    return { changed: false, changes, noReviewReason: "reviewer_unavailable" };
  }
  if (!retry && input.requireNewToolActivity && completedExchange && input.window) {
    completedExchange.reviewDueAtHistoryLength = input.window.reviewHistory.length;
  }
  if (settled.reviewMethodNotice) {
    try {
      await input.notify?.(settled.reviewMethodNotice);
    } catch (error) {
      // Only an abort this run can prove was thrown by the pre-invocation
      // warning is normalized. A genuine callback failure that merely races
      // the same abort keeps its own error, after the still-private recovered
      // descriptor is restored and released.
      if (settled.cancelSettlement && isProvenCancellation(input.signal, error)) {
        throw new PreInvocationRecoveryCancelled();
      }
      await settled.cancelSettlement?.();
      throw error;
    }
  }
  // Deliberate owned-signal boundary after the delayed recovery warning and
  // before any bundle or persistence preparation. The recovered descriptor is
  // still private to this run here, so rollback can restore and release it
  // without touching durable ownership. Past this point it is committed and a
  // cancellation reports the actual invocation outcome instead.
  if (!stageNative) {
    throwIfPreInvocationRecoveryCancelled();
    completeStagedGap();
    settled.promoteBaseline?.();
  }

  // A reported outside target is operation evidence, not an exact file
  // delta. Do not point reviewers at an empty patch as proof of no effects.
  const outsideWithoutPatch = input.nativeToolEvidence !== undefined && outsideOperation && sideEffectChanges.length === 0;
  // When exactChange is present, use the exact Git commit patch as authoritative.
  const patchResult = settled.evidenceMethod === "snapshot" && input.exactChange !== undefined
    ? {
        patch: input.exactChange.patch,
        truncated: input.exactChange.truncated,
        omitted: input.exactChange.omitted,
      }
    : workspaceChanges.length > 0
        ? (settled.windowPatch ?? buildUnifiedPatch(workspaceChanges, input.config.maxPatchBytes))
      : {
          patch: unassessedWorkspacePatch ?? (isCorrectionValidation
            ? "(no net submitted workspace changes; validate the current workspace against the prior review feedback)"
            : outsideWithoutPatch
              ? "(no submitted workspace changes detected; see session evidence for the observed outside operation)"
              : "(no submitted workspace changes detected; review captured side effects below)"),
          truncated: false,
          omitted: [],
        };
  const sideEffectPatchResult = sideEffectChanges.length > 0
    ? buildUnifiedPatch(sideEffectChanges, input.config.maxPatchBytes)
    : {
        patch: outsideWithoutPatch
          ? "(observed outside-workspace operation; no content delta was captured. See session evidence for the operation and target.)"
          : "",
        truncated: false,
        omitted: [],
      };
  const { reviewers, unavailableResults } = resolveExecutableReviewers(input.config);
  if (reviewers.length === 0 && unavailableResults.length === 0) {
    if (stageNative) commitNative();
    return {
      changed: true,
      changes,
      error: "No reviewers configured.",
    };
  }
  const displayLabels = reviewerDisplayLabels(reviewers);

  const reviewSequence = input.window?.nextReviewSequence ?? 1;
  const exchanges = prospectiveExchanges();
  const bundleInput: ReviewBundleInput = {
    evidenceMethod: settled.evidenceMethod,
    dir: input.window?.bundleDir,
    reviewSequence,
    exchanges,
    cwd: input.cwd,
    workspaceRoot: settled.evidenceRoot,
    request: `${evidenceMethodNotice(settled.evidenceMethod)}${settled.evidenceCoverageNotice ? `\n${settled.evidenceCoverageNotice}` : ""}\n\n${settled.request ?? input.request}`,
    submittedChanges: split.workspaceChanges,
    sideEffectChanges,
    patch: patchResult.patch,
    sideEffectPatch: sideEffectPatchResult.patch,
    snapshotOmissions: settled.snapshotOmissions,
    snapshotOmissionsTruncated: settled.snapshotOmissionsTruncated,
    evidence: input.evidence
      ? buildEvidenceBundle(
        settled.gapBundleCandidates
          ? { ...input.evidence, candidates: settled.gapBundleCandidates }
          : input.evidence,
        evidenceChanges.map((change) => change.path),
        isCorrectionValidation && completedExchange
          ? {
              // The immutable indexes preserve earlier work. The reviewer overview
              // is scoped to events since the previous pass at publication.
              // A native boundary can withhold this turn's events from the
              // eligibility decision. Preserve the already reviewed origin
              // as display context, without admitting withheld events.
              events: input.evidence.events.length ? input.evidence.events : exchanges?.[0]?.evidenceEvents,
              finalAssistantSummaries: focusedCorrectionEvidence(
                exchanges?.[0]?.assistantSummaries,
                completedExchange.assistantSummaries,
              ),
            }
          : undefined,
        settled.evidenceRoot ? { selectedCwd: input.cwd, workspaceRoot: settled.evidenceRoot } : undefined,
      )
      : undefined,
    actingUsage: exchangeInput.actingUsage,
    guidanceEscalation,
    changeIdentity: input.changeIdentity,
    metadata: {
      exchangeSequence: exchanges?.at(-1)?.sequence,
      correctionAttemptCount,
      requireConcreteGuidance: guidanceEscalation !== undefined,
      implementationGuidanceThreshold: input.config.implementationGuidanceAfterCorrectionAttempts,
      patchTruncated: patchResult.truncated,
      omittedDiffs: patchResult.omitted,
      sideEffectPatchTruncated: sideEffectPatchResult.truncated,
      omittedSideEffectDiffs: sideEffectPatchResult.omitted,
      snapshotOmissions: settled.snapshotOmissions,
      snapshotOmissionsTruncated: settled.snapshotOmissionsTruncated,
      evidenceMethod: settled.evidenceMethod,
      evidenceScope: (input.evidencePolicy ?? primaryEvidencePolicy(input.config)).scope,
      exactSnapshotReviewed: settled.evidenceMethod === "snapshot" && !settled.evidenceCoverageNotice,
      evidenceCoverageNotice: settled.evidenceCoverageNotice,
      ...(input.exactChange !== undefined ? {
        exactChangedPaths: input.exactChange.changedPaths,
        exactPatchTruncated: input.exactChange.truncated,
        exactOmittedDiffs: input.exactChange.omitted,
      } : {}),
    },
  };
  const stage = stageNative ? await stageNativeReviewBundle(bundleInput) : undefined;
  const bundle = stage?.bundle ?? await createReviewBundle(bundleInput);
  let published = stage === undefined;
  let preparing = true;
  let publicationFailure: { error: unknown } | undefined;
  const authorizeNativeInvocation = (): boolean => {
    if (!preparing || publicationFailure || input.signal?.aborted || input.ownsReviewWindow?.() === false) return false;
    if (!published) {
      try {
        commitNative(stage!.publish);
        registerBundleWithWindow(input.window, bundle.dir);
        published = true;
      } catch (error) {
        publicationFailure = { error };
        return false;
      }
    }
    return true;
  };
  let invocation: Awaited<ReturnType<typeof executeReviewerInvocation>>;
  try {
    if (!stage) registerBundleWithWindow(input.window, bundle.dir);
    await input.onInvocationPrepared?.();
    if (stage && (input.signal?.aborted || input.ownsReviewWindow?.() === false)) return cancelledReviewOutput();
    invocation = await executeReviewerInvocation({
      reviewers,
      unavailableResults,
      bundle,
      cwd: input.cwd,
      config: input.config,
      window: input.window,
      signal: input.signal,
      reviewSequence,
      kind: "review",
      readiness: input.readiness,
      notify: input.notify,
      onUpdate: input.onUpdate,
      admittedPiCommand: input.admittedPiCommand,
      observation: input.observation,
      ...(stage ? { nativeAuthorization: { authorize: authorizeNativeInvocation, published: () => published } } : {}),
    }, createReviewerAdapter);
    if (publicationFailure) throw publicationFailure.error;
  } finally {
    preparing = false;
    stage?.discard();
  }
  if (input.readiness?.deferred && !input.signal?.aborted) {
    await settled.cancelSettlement?.();
    return backgroundDeferred(input);
  }
  if (invocation.aborted) {
    return published ? abortedReviewOutput(changes, bundle.dir, invocation.result) : cancelledReviewOutput();
  }

    // A completed pass owns the frozen after-baseline. Handoff invariant:
    // the caller MUST record output.reviewedBaseline through
    // recordReviewerFeedbackAndArmExchange (or release its pin) before any
    // early return — a successful result's after-baseline is never dropped
    // unclaimed, and a later lifecycle slice owns save-before-release.
    // Every earlier exit leaves ownershipTransferred false and releases the
    // ephemeral pin above.
    settled.ownershipTransferred = true;
  return settledExchangeOf({
    evidenceMethod: settled.evidenceMethod,
    changed: true,
    changes,
    result: invocation.result,
    reviewerResults: invocation.reviewerResults,
    reviewerDisplayLabels: displayLabels,
    bundleDir: bundle.dir,
    invocationDir: bundle.invocationDir,
    reviewSequence,
    reviewedBaseline: settled.reviewedBaseline,
    releaseReviewedBaseline: settled.releaseOrphan,
    bundleRetained: invocation.bundleRetained,
  });
}

/**
 * #461: whether a positive write call ({@linkcode isReviewableToolObservation};
 * results are not calls) was recorded since the window's last
 * recorded review. A call counts when its own exchange attribution is not an
 * earlier exchange (a later exchange-slice reset cannot hide it), or when a
 * completed exchange since that review retained it. A truncation flag or an
 * unattributed retained event establishes no new call: the window stays open.
 */
function hasNewQualifyingToolCall(window: ReviewWindow | undefined): boolean {
  if (!window) return false;
  // #758: the watermark is the last recorded review. A forward-only gap keeps its
  // observations in history as evidence of the interval it never assessed; they
  // still establish qualifying activity for the review that has to cover it.
  const lastReview = window.reviewHistory.at(-1)?.sequence;
  const isCall = (event: EvidenceEvent): boolean => event.phase === "tool_call" && isReviewableToolObservation(event);
  const earlier = new Set<number>();
  for (const exchange of window.exchanges) {
    if (exchange.causedByReviewSequence !== lastReview || exchange.quietPassResponse) earlier.add(exchange.sequence);
    else if (exchange.evidenceEvents.some(isCall) || exchange.pausedToolDelta) return true;
  }
  return window.evidence.events.some((event) => isCall(event)
    && event.exchangeSequence !== undefined && !earlier.has(event.exchangeSequence));
}

function windowChangeDigest(changes: readonly ChangedFile[]): string {
  const hash = createHash("sha256");
  for (const change of changes) hash.update(JSON.stringify(change));
  return hash.digest("hex");
}

/** Paused-exchange outcome when its review evidence is unavailable with the
 * snapshot-failure fallback Off (#803): the exchange stays active and nothing
 * is recorded as unchanged. A completed exchange, or no active exchange to
 * settle, returns undefined. */
export interface PausedExchangeEvidenceUnavailable {
  noReviewReason: "snapshot_evidence_unavailable";
  evidenceCoverageNotice: string;
  evidenceFailure: ReviewEvidenceFailure;
}

/**
 * #1079: a reviewer question's pause settlement was overtaken by a newer run
 * before it captured the exchange, so the workspace is not at a stable
 * boundary. The question command reports this as a retry notice.
 */
export class ReviewerQuestionSupersededError extends Error {
  constructor() {
    super("review gate: a newer turn started before the reviewer consultation could capture the workspace");
    this.name = "ReviewerQuestionSupersededError";
  }
}

/** #1079: a newer run started before this settlement committed. Nothing was
 * completed or written, any ephemeral after pin was released, and the active
 * exchange stays live for the newer run's own settlement. */
export interface PausedExchangeDeferred {
  deferredReason: "newer_run";
}

/** #1079: the settlement stopped waiting for the window's owner because its
 * session ended or its signal aborted. Nothing was claimed, completed, or
 * written; the active exchange stays live for a later settlement. */
export interface PausedExchangeAbandoned {
  abandonedReason: "session_inactive" | "aborted";
}

export type PausedExchangeOutcome = PausedExchangeEvidenceUnavailable | PausedExchangeDeferred | PausedExchangeAbandoned | undefined;

const pausedExchangeDeferred = (): PausedExchangeDeferred => ({ deferredReason: "newer_run" });

/**
 * #758: a paused settlement publishes into the same shared bundle files a review
 * or reviewer question is directing its reviewer to read — it completes an
 * exchange and rewrites `REVIEW.md` and the manifest. It therefore takes the same
 * per-window claim, acquired before its first await on the claim path and held
 * through artifact synchronization and cleanup.
 *
 * #1079: it runs from `agent_settled`, so a collision is never thrown. While
 * another Pi owner holds the window (or a restored window over the same bundle)
 * the settlement completes nothing and writes nothing; it waits for a release,
 * then retries the same exclusive claim with the same inputs, waiting again if
 * another claimant wins first. When the session is no longer current (or the
 * signal aborts) it stops waiting and returns an abandoned outcome without
 * settling, leaving the window's active exchange intact for a later settlement.
 * An exchange completed by someone else meanwhile leaves nothing to settle.
 *
 * Once it holds the claim, a newer agent run that started since the settlement
 * began defers it (see {@linkcode PausedExchangeInput.deferCompletion}): it
 * completes nothing, writes no artifact, releases any ephemeral after pin, and
 * leaves the shared exchange for the newer run's settlement to complete with
 * both runs' evidence.
 */
export async function collectPausedReviewExchange(input: PausedExchangeInput): Promise<PausedExchangeOutcome> {
  const window = input.window;
  if (!window.activeExchange) return undefined;
  const abandoned = (): PausedExchangeAbandoned | undefined => input.signal?.aborted ? { abandonedReason: "aborted" }
    : input.isActive?.() === false ? { abandonedReason: "session_inactive" } : undefined;
  let release = claimPiReviewWindow(window);
  while (!release) {
    const released = await waitForPiReviewWindowRelease(input.isActive, input.signal);
    const stopped = abandoned();
    if (stopped) return stopped;
    if (!released) return { abandonedReason: "session_inactive" };
    if (!window.activeExchange) return undefined;
    release = claimPiReviewWindow(window);
  }
  try {
    if (input.deferCompletion?.()) return pausedExchangeDeferred();
    return await collectPausedReviewExchangeCore(input);
  } finally {
    release();
  }
}

async function collectPausedReviewExchangeCore(input: PausedExchangeInput): Promise<PausedExchangeOutcome> {
  const active = input.window.activeExchange;
  if (!active) {
    return undefined;
  }
  // Every paused exchange with an evidence basis (typed checkpoint, legacy
  // snapshot or tool) settles through the shared disposition; a typed after
  // descriptor is always released after artifacts.
  if (active.baseline || (input.evidencePolicy ?? primaryEvidencePolicy(input.config)).toolOnly) {
    if (!active.baseline) throw new Error("review gate: paused exchange has no evidence basis");
    const settled = await settleReviewEvidence({ ...input, before: active.baseline, request: "" }, { preserveWindowBaseline: true });
    if (isUnavailableEvidence(settled)) {
      return { noReviewReason: "snapshot_evidence_unavailable", evidenceCoverageNotice: settled.evidenceCoverageNotice, evidenceFailure: settled.evidenceUnavailable };
    }
    let deferred = false;
    try {
      const evidenceChanges = settled.evidenceMethod !== "snapshot"
        ? retainedToolChanges(input.evidence, active.sequence)
        : input.evidence
          ? await collectSettledEvidence(input.evidence, input.cwd, input.config, settled.workspaceChanges, active.sequence, true, settled.frozenCandidateAfter, settled.evidenceRoots ?? settled.evidenceRoot)
          : [];
      const split = splitReviewChanges(settled.workspaceChanges, evidenceChanges);
      // #1079: a newer run sharing this exchange defers it first: nothing is
      // committed or published, and the pin is released below as usual.
      deferred = input.deferCompletion?.() === true;
      if (!deferred) {
        // A paused settlement completes the window's active exchange too, so it
        // consults the same bound-exchange guard the shared settlement does: a
        // window re-armed while this settlement was settling is never finished
        // with the older exchange's evidence.
        settled.checkGapExchangeBeforeCompletion?.();
        const previous = input.window.exchanges.at(-1);
        const completed = completeActiveExchange(input.window, {
          workspaceChanges: settled.workspaceChanges,
          sideEffectChanges: split.sideEffectChanges,
          workspacePatch: settled.evidenceMethod === "tool-only-fallback" ? WORKSPACE_CHANGES_NOT_ASSESSED
            : settled.windowPatch?.patch ?? (settled.workspaceChanges.length > 0
              ? buildUnifiedPatch(settled.workspaceChanges, input.config.maxPatchBytes).patch : ""),
          sideEffectPatch: split.sideEffectChanges.length > 0
            ? buildUnifiedPatch(split.sideEffectChanges, input.config.maxPatchBytes).patch
            : "",
          actingUsage: combineTokenUsage(input.takeCarriedUsage?.(), input.actingUsage),
        });
        if (completed && settled.evidenceMethod === "snapshot") completed.windowChangeDigest = windowChangeDigest(settled.workspaceChanges);
        if (completed && settled.evidenceMethod === "snapshot" && settled.workspaceChanges.length
          && (completed.discoveryActivity || completed.evidenceEvents.some(event => event.phase === "tool_call"))
          && (previous?.windowChangeDigest !== undefined ? previous.windowChangeDigest !== completed.windowChangeDigest
            : !isDeepStrictEqual(previous?.workspaceChanges, settled.workspaceChanges))) {
          completed.pausedToolDelta = true;
        }
        if (input.window.bundleDir) {
          await syncReviewWindowArtifacts({
            dir: input.window.bundleDir,
            cwd: input.cwd,
            workspaceRoot: settled.evidenceRoot,
            currentReviewSequence: Math.max(1, input.window.nextReviewSequence - 1),
            exchanges: input.window.exchanges,
          });
        }
      }
    } catch (error) {
      // A failure after settling must not orphan the ephemeral pin either: the
      // shared release reclaims it when it can and otherwise warns while
      // retaining the record, so the original error stays the caller's error.
      return rethrowAfterRelease(error, settled.releaseOrphan);
    }
    // Release the ephemeral after pin only after the exchange artifacts exist.
    // The completed exchange stands on its own: a failed release is a warning
    // beside it, never a failure of the paused settlement. A deferred
    // settlement releases its pin the same way, with no artifacts written.
    await settled.releaseOrphan?.();
    return deferred ? pausedExchangeDeferred() : undefined;
  }

  // Without a pre-work basis, only the exchange's retained evidence can contribute.
  const workspaceChanges: ChangedFile[] = [];
  const evidenceChanges = input.evidence
    ? await collectEvidenceChanges(input.evidence, input.cwd, {
      maxFileBytes: input.config.maxFileBytes,
      maxSnapshotBytes: input.config.maxSnapshotBytes,
    }, active.sequence)
    : [];
  const split = splitReviewChanges(workspaceChanges, evidenceChanges);
  if (input.deferCompletion?.()) return pausedExchangeDeferred();
  completeActiveExchange(input.window, {
    workspaceChanges,
    sideEffectChanges: split.sideEffectChanges,
    workspacePatch: "",
    sideEffectPatch: split.sideEffectChanges.length > 0
      ? buildUnifiedPatch(split.sideEffectChanges, input.config.maxPatchBytes).patch
      : "",
    actingUsage: combineTokenUsage(input.takeCarriedUsage?.(), input.actingUsage),
  });
  if (input.window.bundleDir) {
    await syncReviewWindowArtifacts({
      dir: input.window.bundleDir,
      cwd: input.cwd,
      currentReviewSequence: Math.max(1, input.window.nextReviewSequence - 1),
      exchanges: input.window.exchanges,
    });
  }
  return undefined;
}

/**
 * #758: a reviewer question takes the same exclusive claim over its window's
 * evidence bundle that a review holds. It publishes into the same shared files an
 * in-flight review directs its reviewer to read, so an overlapping question is
 * refused — with nothing read, written, or launched — and can be retried once the
 * owner settles.
 */
export function runAskReviewer(input: AskReviewerInput): Promise<AskReviewerOutput> {
  return observeReviewPhase({
    observation: input.observation, event: "review.settle", reason: "question", startLevel: "info", signal: input.signal,
    describe: (output) => describeReviewOutput(output, input.signal),
  }, () => runAskReviewerWithOwnership(input));
}

async function runAskReviewerWithOwnership(input: AskReviewerInput): Promise<AskReviewerOutput> {
  const ownedWindow = input.window;
  if (!ownedWindow) return runAskReviewerCore(input);
  const release = claimPiReviewWindow(ownedWindow);
  if (!release) {
    return { changes: [], error: "review gate: this review window already has a review in progress; retry /ask-reviewer after it settles" };
  }
  try {
    return await runAskReviewerCore(input);
  } finally {
    release();
  }
}

async function runAskReviewerCore(input: AskReviewerInput): Promise<AskReviewerOutput> {
  const validationError = input.changeIdentity !== undefined ? validateChangeIdentity(input.changeIdentity) : undefined;
  if (validationError) {
    return { changes: [], error: `Invalid changeIdentity: ${validationError}` };
  }
  // A reviewer question uses a frozen ephemeral after-checkpoint, releasing
  // it after artifacts are written without transferring window ownership.
  // A proven cancellation during that settlement is the same expected
  // lifecycle outcome as a review run: no reviewer was launched, so report the
  // existing aborted answer instead of an extension error. Unusable review
  // evidence follows the configured fallback; a failed release only warns.
  let collected: CurrentChanges | UnavailableEvidence;
  try {
    collected = await collectCurrentChanges({
      observation: input.observation,
      cwd: input.cwd,
      checkpointScope: input.checkpointScope,
      before: input.before,
      config: input.config,
      evidence: input.evidence,
      evidencePolicy: input.evidencePolicy,
      evidenceCaptureFailure: input.evidenceCaptureFailure,
      queuedCheckpointFailure: input.queuedCheckpointFailure,
      signal: input.signal,
      notify: input.notify,
      window: input.window,
    });
  } catch (error) {
    if (!isProvenCancellation(input.signal, error)) throw error;
    return { changes: [], result: abortedResult([]), bundleRetained: false };
  }
  if (isUnavailableEvidence(collected)) {
    if (input.signal?.aborted) return { changes: [], result: abortedResult([]), bundleRetained: false };
    return { changes: [], noReviewReason: "snapshot_evidence_unavailable", evidenceCoverageNotice: collected.evidenceCoverageNotice, evidenceFailure: collected.evidenceUnavailable };
  }
  try {
    return { ...await runAskReviewerSettled(input, collected), evidenceMethod: collected.evidenceMethod, evidenceCoverageNotice: collected.evidenceCoverageNotice,
      ...(collected.evidenceFailure ? { evidenceFailure: collected.evidenceFailure } : {}) };
  } finally {
    if (collected.releaseOrphan) {
      await collected.releaseOrphan();
    }
  }
}

async function runAskReviewerSettled(input: AskReviewerInput, collected: CurrentChanges): Promise<AskReviewerOutput> {
  const correctionAttemptCount = input.correctionAttemptCount ?? 0;
  const guidanceEscalation = buildGuidanceEscalation(input.config, correctionAttemptCount);
  const { changes, workspaceChanges, evidenceChanges, sideEffectChanges, snapshotOmissions, snapshotOmissionsTruncated } = collected;
  const patchResult = workspaceChanges.length > 0
    ? (collected.windowPatch ?? buildUnifiedPatch(workspaceChanges, input.config.maxPatchBytes))
    : { patch: collected.evidenceMethod === "tool-only-fallback" ? WORKSPACE_CHANGES_NOT_ASSESSED
      : input.before ? "(no file changes detected)" : "(no baseline available; answering from request context and session evidence)", truncated: false, omitted: [] };
  const sideEffectPatchResult = sideEffectChanges.length > 0
    ? buildUnifiedPatch(sideEffectChanges, input.config.maxPatchBytes)
    : { patch: "", truncated: false, omitted: [] };
  const { reviewers, unavailableResults } = resolveExecutableReviewers(input.config);
  if (reviewers.length === 0 && unavailableResults.length === 0) {
    return {
      changes,
      error: "No reviewers configured.",
    };
  }
  const displayLabels = reviewerDisplayLabels(reviewers);

  const reviewSequence = input.window?.nextReviewSequence ?? 1;
  const bundle = await createReviewerQuestionBundle({
    evidenceMethod: collected.evidenceMethod,
    dir: input.window?.bundleDir,
    reviewSequence,
    exchanges: input.window?.exchanges,
    cwd: input.cwd,
    workspaceRoot: collected.evidenceRoot,
    question: input.question,
    request: `${evidenceMethodNotice(collected.evidenceMethod)}${collected.evidenceCoverageNotice ? `\n${collected.evidenceCoverageNotice}` : ""}\n\n${input.request}`,
    submittedChanges: workspaceChanges,
    sideEffectChanges,
    patch: patchResult.patch,
    sideEffectPatch: sideEffectPatchResult.patch,
    snapshotOmissions,
    snapshotOmissionsTruncated,
    evidence: input.evidence
      ? buildEvidenceBundle(input.evidence, evidenceChanges.map((change) => change.path), undefined,
        collected.evidenceRoot ? { selectedCwd: input.cwd, workspaceRoot: collected.evidenceRoot } : undefined)
      : undefined,
    guidanceEscalation,
    changeIdentity: input.changeIdentity,
    metadata: {
      exchangeSequence: input.window?.exchanges.at(-1)?.sequence,
      correctionAttemptCount,
      requireConcreteGuidance: guidanceEscalation !== undefined,
      implementationGuidanceThreshold: input.config.implementationGuidanceAfterCorrectionAttempts,
      patchTruncated: patchResult.truncated,
      omittedDiffs: patchResult.omitted,
      sideEffectPatchTruncated: sideEffectPatchResult.truncated,
      omittedSideEffectDiffs: sideEffectPatchResult.omitted,
      snapshotOmissions,
      snapshotOmissionsTruncated,
      evidenceMethod: collected.evidenceMethod,
      evidenceScope: (input.evidencePolicy ?? primaryEvidencePolicy(input.config)).scope,
      exactSnapshotReviewed: collected.evidenceMethod === "snapshot" && !collected.evidenceCoverageNotice,
      evidenceCoverageNotice: collected.evidenceCoverageNotice,
    },
  });
  registerBundleWithWindow(input.window, bundle.dir);
  await input.onInvocationPrepared?.();
  const invocation = await executeReviewerInvocation({
    reviewers,
    unavailableResults,
    bundle,
    cwd: input.cwd,
    config: input.config,
    window: input.window,
    signal: input.signal,
    reviewSequence,
    kind: "reviewer question",
    observation: input.observation,
    notify: input.notify,
    onUpdate: input.onUpdate,
  }, createReviewerAdapter);
  if (invocation.aborted) {
    return {
      changes,
      result: invocation.result,
      reviewerDisplayLabels: displayLabels,
      bundleDir: bundle.dir,
      bundleRetained: false,
    };
  }

  return {
    evidenceMethod: collected.evidenceMethod,
    changes,
    result: invocation.result,
    reviewerResults: invocation.reviewerResults,
    reviewerDisplayLabels: displayLabels,
    bundleDir: bundle.dir,
    bundleRetained: invocation.bundleRetained,
  };
}

function registerBundleWithWindow(window: ReviewWindow | undefined, bundleDir: string): void {
  if (window) {
    const claims = ownedPiReviewWindows.get(window);
    if (claims) {
      const key = resolve(bundleDir);
      claims.add(key);
      ownedPiReviewBundles.add(key);
    }
    window.bundleDir = bundleDir;
    window.nextReviewSequence += 1;
  }
}

function focusedCorrectionEvidence<T>(initial: T[] | undefined, latest: T[]): T[] {
  if (!initial || initial === latest) return [...latest];
  return [...initial, ...latest];
}

function abortedReviewOutput(changes: ChangedFile[], bundleDir: string, result: ReviewResult): ReviewRunOutput {
  return {
    changed: true,
    changes,
    result,
    bundleDir,
    bundleRetained: false,
  };
}

function buildGuidanceEscalation(
  config: ReviewGateConfig,
  correctionAttemptCount = 0,
): { correctionAttemptCount: number; threshold: number } | undefined {
  const threshold = config.implementationGuidanceAfterCorrectionAttempts;
  return correctionAttemptCount >= threshold ? { correctionAttemptCount, threshold } : undefined;
}

/**
 * Resolve the reviewers an invocation will actually run, plus explicit bounded
 * error outcomes for selections that cannot be resolved from the current
 * configuration. Removed or renamed reviewers are never resurrected: a stale
 * selection becomes a visible `reviewer_unavailable` result while every
 * resolvable reviewer still runs. Duplicated selections run once.
 */
function resolveExecutableReviewers(config: ReviewGateConfig): {
  reviewers: DeciderConfig[];
  unavailableResults: ReviewResult[];
} {
  const resolution = resolveReviewers(config);
  const seen = new Set<string>();
  const reviewers: DeciderConfig[] = [];
  for (const reviewer of resolution.reviewers) {
    if (seen.has(reviewer.id)) continue;
    seen.add(reviewer.id);
    reviewers.push(reviewer);
  }
  // The frozen config materializes only the resolvable subset, so unresolvable
  // selections are also remembered beside it at freeze time. Merge both
  // sources (deduplicated) so every configured reviewer has an explicit
  // bounded outcome without ever being invoked. Keying by the config object
  // keeps an in-flight invocation bound to the selection it started with.
  const unavailable = new Map<string, ReviewResult>();
  for (const selection of [...resolution.unknownIds, ...unresolvedReviewerSelectionsFor(config)]) {
    if (unavailable.has(selection)) continue;
    unavailable.set(selection, {
      reviewerId: selection,
      verdict: "error",
      summary: `Reviewer selection ${selection} is not available in the current configuration and was not run.`,
      findings: [],
      error: "reviewer_unavailable",
    });
  }
  return { reviewers, unavailableResults: [...unavailable.values()] };
}

/**
 * Build the reviewer adapter. An admitted Pi executable replaces only the
 * default `pi` command of a canonical Pi model reviewer, on a launch-local
 * copy; the caller's configuration (and its stamped fingerprint) is unchanged.
 * An explicitly configured non-default Pi command keeps its exact semantics.
 */
export function createReviewerAdapter(decider: DeciderConfig, admittedPiCommand?: string): ModelAdapter {
  if (decider.adapter === "generic-cli") {
    return new GenericCliAdapter(decider);
  }
  if (decider.adapter === "codex-cli") {
    return new CodexCliAdapter(decider);
  }
  if (decider.adapter === "claude-cli") {
    return new ClaudeCliAdapter(decider);
  }
  if (decider.adapter === "pi-model") {
    const command = admittedPiCommandOrUndefined(admittedPiCommand);
    const usesDefaultPi = decider.command === undefined || decider.command === DEFAULT_PI_COMMAND;
    return new PiModelAdapter(decider, command !== undefined && usesDefaultPi ? { admittedPiCommand: command } : {});
  }

  throw new Error("unsupported reviewer adapter");
}

/**
 * Narrow internal marker for the deliberate cancellation boundary that runs
 * after the delayed recovery warning and before invocation preparation. It is
 * only constructed by that boundary, so a later failure that happens to carry
 * the same signal reason can never trigger release of a committed recovery.
 */
class PreInvocationRecoveryCancelled extends Error {
  constructor() {
    super("review gate: the recovered review basis was cancelled before invocation preparation");
    this.name = "PreInvocationRecoveryCancelled";
  }
}

/**
 * The existing aborted-run convention for a cancellation that landed before any
 * reviewer was launched: nothing is certified, so no reviewed baseline,
 * certificate, partial evidence, or bundle is reported, and process settlement
 * is positively trivial because no reviewer process was ever started.
 */
function cancelledReviewOutput(): ReviewRunOutput {
  return { changed: true, changes: [], result: abortedResult([]), bundleRetained: false };
}
