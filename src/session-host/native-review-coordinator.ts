/**
 * #736 slice 3a: the host-side automatic primary review for one native row.
 *
 * A hosted native Claude Code or Codex row has no Pi process to attach the
 * activation coordinator in ../activation/review-turn to. What it has is the
 * blocking hook lane (./native-review-hook-relay + ./native-review-hook-protocol):
 * one `UserPromptSubmit` request when the user submits a prompt and one `Stop`
 * request when the provider finishes a turn, each held open until the host
 * answers. This module is the host side of that pair: it turns those two
 * requests into the SAME automatic primary review a Pi turn gets, and turns the
 * review's outcome into the verdict the provider acts on.
 *
 * It is deliberately Pi-free (no `@earendil-works/pi-*`, no `../index`, no
 * `../activation/*`) so the row's own host process — which is not a Pi process —
 * can construct it, and so the review semantics it mirrors stay inspectable:
 * everything below is the same `../state`, `../review`, `../review-evidence`,
 * `../review-checkpoint`, and `../transmission` machinery the Pi path drives,
 * reused rather than reimplemented.
 *
 * What is mirrored from `../activation/review-turn`, and what cannot be:
 *
 *   - The toggle: master `config.enabled` AND the backend-specific
 *     `effectiveReviewSettings(...).primaryClaudeCodeEnabled` /
 *     `primaryCodexEnabled` per-row switch. Off means no reviewer runs and no
 *     notice, and an open window is closed rather than left holding pins.
 *   - Arming: `UserPromptSubmit` remembers the request and freezes the review
 *     window. A prepared capture lane with an exact held scope can use the
 *     shared Tools only basis, including after an eligible snapshot failure.
 *     The fallback uses the shared conversation latch; it is not a setting.
 *     Fallback Off or an unusable capture arms nothing and warns. No later
 *     prompt may capture over a window that failed to arm.
 *   - Settlement: `Stop` is the row's `agent_settled`. It runs one
 *     `runReview` over the window baseline and maps the run output to a verdict
 *     with the same branches, the same transmission dispositions and actions,
 *     and the same correction-cap and repeated-no-progress guards. A window that
 *     never got a baseline closes quietly there, as it does in Pi, so a later
 *     prompt opens a fresh window instead of piling into an unreviewable one.
 *
 * What differs because a native row is not a Pi session, stated plainly:
 *
 *   - Verified conversations use the shared session sidecar plus native turn
 *     intake. A lane without a recovery owner remains run-local.
 *   - There is no manual surface (`/review-now`, `/review-continue`,
 *     `/review-clear`, `/ask-reviewer`) and no terminal Escape or
 *     `/review-cancel` path, so a deferral that Pi would follow up on just
 *     stands, and the only user channel is the verdict's `userMessage`.
 *   - A completed review closes its window outright. Pi keeps a finished
   *     window reachable for `/ask-reviewer`; a native row has no such question
 *     to ask, so an accepted turn's window is closed and its baseline
 *     released, and the next prompt opens a fresh window with a fresh
 *     baseline, request history, frozen configuration, and correction count
 *     instead of inheriting an already-passed delta. Windows that are still
 *     unresolved — deferred at the correction cap, or waiting on a repeated
 *     no-progress decision — stay open exactly as they do in Pi.
 *   - `requireNewToolActivity` is TRUE, with the row's own tool-activity fact
 *     supplied as `qualifyingToolActivity`: a native row reports each tool call
 *     by name on the independent activity lane, and #754 counts EVERY reported
 *     call as actual activity — a name is never a read-only exemption and never
 *     a write finding. Activity alone is not a review. This lane hands over
 *     scoped facts and the shared run alone decides eligibility (#1210):
 *     `nativeToolEvidence.mutationAttempt` is a recognized mutation call this
 *     Stop observed, even if its result was lost, and
 *     `nativeToolEvidence.qualifyingObservation` is a complete, matching
 *     positive observation pair. After a passing review, structured lanes in
 *     both methods also supply
 *     `nativeToolEvidence.qualifyingPassObservation` (#316 under #754): only a
 *     recognized write call, whose outcome is unknown, changed,
 *     or named an outside target, rearms review — never drift, a read, a
 *     result without its call, or a proved no-op. A turn that ended without its
 *     Stop leaves these facts with its exchange (#1211): the next matched Stop
 *     carries them under their original scope, discloses the gap, and never
 *     pairs them with that later turn's results. An assessment that became due
 *     but was never recorded is handed over as `pendingReviewActivity`.
 *     A scoped mutation can prove work without a separate root activity
 *     note, including when a native child makes a requested correction.
 *     A turn that does not qualify still settles through `runReview`, which returns the
 *     no-review outcome and decides whether the window closes.
 *   - Cancellation is the provider hanging up: the broker aborts the handler's
 *     signal when the row's socket closes, and `dispose()` aborts in-flight
 *     reviews. An aborted review keeps its baseline so the next `Stop`
 *     re-reviews, and returns `allow` because the relay is gone and nothing can
 *     be delivered. A hang-up proves only that the connection ended, never that
 *     the user cancelled (#1216): the conversation keeps one bounded notice of
 *     it, or of a genuine failure that raced it, for its next deliverable reply.
 *     Losing the turn's own capture scope while its hook is still connected is
 *     reported as an interruption on that hook. A superseded conversation and a
 *     disposed host keep their own disclosures.
 *   - Every request also carries an OVERALL deadline a little inside the
 *     provider's own hook timeout (see `deadlineMs`). A review that outlives the
 *     hook answering it would starve this conversation's serialized queue and
 *     answer nobody, so the deadline aborts it through the SAME cancellation
 *     path — baseline kept, this turn's qualifying activity unspent, the change
 *     still pending for the next `Stop` — and the one thing it adds over a
 *     hang-up is a bounded notice saying the turn was not reviewed in time. That
 *     notice travels on a reply promise of its own: a stage that is awaiting the
 *     filesystem rather than a process cannot be interrupted by an abort, so the
 *     provider must not be held behind one, while the cancelled settlement keeps
 *     its place in the conversation's chain so it can never overlap a later
 *     request's window.
 *   - Background readiness is one admission attempt per assessment (#1214): a
 *     shared controller reads the live background state before the review, and
 *     the shared run and this module's transmission boundary read it again. Work
 *     that starts, changes, or becomes unverifiable at any point invalidates the
 *     whole attempt. Its result is discarded unrecorded, and the window, its
 *     basis, and its unspent activity stay pending for a later `Stop`.
 *   - Routes without capture support keep their existing unavailable Tools only
 *     disclosure. They can still convey a mutation call they recognized for a
 *     window's first assessment (#1210), never a pair. Every route needs
 *     independently verified idle writers before a review. No path invents
 *     evidence or a verdict.
 *
 * Two invariants this lane holds itself, because nothing above it would:
 *
 *   - OWNERSHIP. A review's reviewed after-baseline is reachable only from the
 *     active exchange, and `runReview` retires that exchange as the turn
 *     settles. A host that released only what state still lists would strand
 *     that record or Git pin with no owner left to find it, so every descriptor
 *     this module takes is remembered per conversation and retired as soon as
 *     settlement makes it unreachable — on every exit, including cancellation
 *     and a thrown failure. Descriptors a retry still needs stay reachable, so
 *     they are never touched. #803: a retirement that did not COMPLETE is never
 *     treated as one. The descriptor stays owned rather than being dropped from
 *     the ledger, and the cleanup that failed is disclosed as one bounded line on
 *     the verdict's user channel (see {@linkcode recordCleanupFailure}) — a
 *     settlement's own release failure can never reclassify or discard a review
 *     that really ran.
 *   - DELIVERABILITY. A verdict's `reason` and `userMessage` are bounded
 *     transport fields, and a verdict the broker cannot encode answers the
 *     closed `failed` code — which would unreview a turn this host did review.
 *     So the reviewer's own text is normalized and bounded BEFORE its feedback
 *     is recorded and a response exchange is armed, and a request that has
 *     already been cancelled records nothing. Complete reviewer text is never
 *     dropped or silently cut: an oversized transmission is replaced by a
 *     bounded form that points at the immutable bundle holding all of it.
 *
 * `onReviewRequest` never throws. Any unexpected failure becomes an `allow`
 * with a notice: a review that could not run must never strand a user's turn,
 * and only the two documented fail-closed arms (an unusable baseline capture,
 * and a reviewer verdict) ever block.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeReviewBundle, removeTransientWindowBundle } from "../bundle";
import { automaticPrimaryReviewEnabled, effectiveReviewEvidenceSettings, resolveReviewers, type ReviewGateConfig } from "../config";
import { createCorrectionFeedbackMarker, isCorrectionProgress, isRepeatedNoProgressFeedback } from "../correction-feedback";
import { incomingPeerEvidence, recordToolEventObservability, rememberFinalAssistantSummaryText } from "../evidence";
import {
  isProvenCancellation,
  raceNativeDetachedWork,
  runReview,
  type ReviewEvidenceFailure,
  type ReviewRunInput,
  type ReviewRunOutput,
} from "../review";
import { automaticReviewFailureNotice, reviewerFailureNotice, type AutomaticReviewFailure } from "../review-failure";
import { ReviewReadinessController, type ReviewReadiness } from "../review-readiness";
import type { ParentReviewHost } from "../execution/parent-checkpoint-ledger";
import { createPrimaryEvidenceSettings } from "../primary-evidence-settings";
import {
  clearReviewCheckpointFailure,
  initialReviewCheckpointFailure,
  rememberReviewCheckpointFailure,
  restoredCheckpointWarning,
  reviewCheckpointFailureFor,
} from "../review-checkpoint-failure";
import {
  captureReviewCheckpoint,
  isSafeCheckpointSessionId,
  releaseReviewCheckpoint,
  type ReviewCheckpointDescriptor,
  type ReviewCheckpointScope,
} from "../review-checkpoint";
import {
  evidenceMethodNotice,
  EPHEMERAL_CHECKPOINT_RELEASE_WARNING_PREFIX,
  isEligibleReviewCaptureFailure,
  isReviewableToolObservation,
  latchPrimarySnapshotFallback,
  ReviewEvidenceCaptureFailure,
  primaryEvidencePolicy,
  toolReviewBaseline,
  type PrimaryEvidenceSession,
  type ReviewEvidencePolicy,
} from "../review-evidence";
import {
  recordReviewTransmissionPass,
  renderReviewTransmissionMessage,
} from "../review-transmission-pass";
import { AutomaticReviewInput } from "../review-user-input";
import { logAcceptedSteer, NativeReviewTrace } from "./native-review-application-events";
import { isUserGuidance } from "./native-review-guidance";
import { beginDeliveryAttempt, queueModelDelivery, reconcileDeliveryReceipt } from "../durable-delivery";
import { trackNativeReviewHandoff } from "./native-review-handoff";
import { replaceReviewGateState, reviewCheckpointDescriptorIdentity, reviewerSelectionDigest } from "../session-state";
import { acquireReviewStore, ReviewDirectoryUnavailable, type NativeReviewRecovery, type NativeReviewStore } from "./native-review-recovery";
import {
  activeExchangeHasBaseline,
  beginAgentRun,
  buildRequestContext,
  closeReviewWindow,
  continueCappedCorrection,
  createState,
  freezeReviewWindowConfig,
  getCorrectionAttemptCount,
  hasPendingReviewActivity,
  hasUnresolvedReview,
  ownedReviewCheckpointDescriptors,
  reconcileRestoredReviewWindows,
  reconcileWindowReviewerSelection,
  rememberUserRequest,
  setReviewWindowCheckpointBaseline,
  type ActiveReviewExchange,
  type PendingModelDelivery,
  type ReviewGateState,
  type ReviewWindow,
} from "../state";
import {
  buildReviewAuthorizationMessage,
  type ReviewTransmissionAction,
} from "../transmission";
import { formatTokenUsage } from "../usage";
import { reviewStateSaveNotice } from "../replace-file";
import {
  MAX_NATIVE_REVIEW_REASON_BYTES,
  MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
  NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS,
  type NativeReviewRequest,
  type NativeReviewVerdict,
} from "./native-review-hook-protocol";
import {
  isNativeObservationId,
  MAX_NATIVE_OBSERVATION_SCOPES,
  NativeReviewObservations,
  type NativeReviewIntakeDelta,
  type NativeReviewObservationDelta,
  type NativeReviewToolObservation,
} from "./native-review-observations";

export type { NativeReviewToolObservation } from "./native-review-observations";

type NativeObservationRequest = NativeReviewRequest & { readonly promptId?: string };
type NativeObservationCut = ReturnType<NativeReviewObservations["cut"]>;

/**
 * The coordinator's overall review deadline, derived from the provider's own
 * hook timeout with room to answer before the provider kills the hook: the
 * host's abort has to land, settle, and travel back while the relay is still
 * waiting. A config `reviewerTimeoutMs` longer than this is never capped — the
 * deadline simply wins.
 */
export const NATIVE_REVIEW_DEADLINE_MS = NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS * 1000 - 300_000;

/** The provider family this coordinator answers; decides the per-row toggle. */
export type NativeReviewCoordinatorBackend = "claude" | "codex";

/**
 * The row's background work, as the host can actually see it. `idle` is a
 * positive observation that nothing is in flight; `running` defers the review;
 * `unknown` blocks it, because reviewing while work this row started is still
 * landing would review a workspace that is not finished. A changed `revision`
 * means work ran between two idle observations.
 */
export type NativeReviewBackgroundState = ReviewReadiness;

/**
 * One completed tool call the provider reported for this row's conversation.
 * #754: activity only. The name is never classified here; whether the call
 * wrote anything is decided from positive observation findings or the delta.
 * #1414: only the repeated-feedback rule reads the name, through the rule Pi
 * uses, and only when the provider also reported how the call completed.
 */
export interface NativeReviewToolActivity {
  readonly toolName: string;
  /** The provider's own completion event; absent when it reported none. */
  readonly completion?: "succeeded" | "failed";
}

export interface NativeReviewCoordinatorDependencies {
  readonly backend: NativeReviewCoordinatorBackend;
  /** The host row, for operational events only. */
  readonly rowId?: string;
  /** Absolute workspace this row works in; the review capture root. */
  readonly workspace: string;
  /** Host agent-data directory that locates raw (non-Git) checkpoint records. */
  readonly checkpointAgentDir: string;
  readonly recovery?: NativeReviewRecovery;
  readonly confirmQueuedReviewPrompt?: (sessionId: string, previous: string, next: string, prompt: string) => Promise<boolean>;
  /** Current Review configuration, or undefined when it cannot be read. */
  readConfig(): ReviewGateConfig | undefined;
  /** Owner-local, confirmed method saves, including saves from remote editors. */
  subscribeEvidenceSettings?: (listener: (config: ReviewGateConfig) => Promise<readonly string[]>) => () => void;
  /**
   * Live background state for the row. One automatic review reads it repeatedly,
   * from settlement until its verdict is recorded (#1214), so an answer must
   * never be a fact cached from the `Stop` that started the review.
   */
  backgroundState(request: NativeReviewRequest): Promise<NativeReviewBackgroundState>;
  /**
   * #1209: this conversation's own subtasks and unresolved landing conflicts,
   * without the provider's other background work. Read at a `Stop` that owes no
   * assessment, whose window would otherwise close before that work lands.
   */
  subtaskState?(request: NativeReviewRequest): Promise<NativeReviewBackgroundState>;
  /** Host-admitted Pi executable for canonical Pi model reviewers. */
  readonly admittedPiCommand?: string;
  readonly now?: () => Date;
  /**
   * Overall deadline for ONE request, from the moment it is accepted until its
   * verdict is produced, in milliseconds; defaults to
   * {@linkcode NATIVE_REVIEW_DEADLINE_MS}. It is injectable so a focused test
   * can prove the timeout without waiting an hour. `0` or less disables it.
   */
  readonly deadlineMs?: number;
  /**
   * Focused-test seam for the read-only baseline verification await only: passed
   * straight to {@linkcode ReviewRunInput.onBaselineVerification} so one test can
   * hold that load unresolved and prove the conversation's queue still advances.
   * Production omits it and the verification runs uninterrupted.
   */
  readonly observeBaselineVerification?: () => void | Promise<void>;
  /**
   * Focused-test seam for the checkpoint comparison await only, passed to
   * {@linkcode ReviewRunInput.onCheckpointComparison}. Production omits it.
   */
  readonly observeCheckpointComparison?: () => void | Promise<void>;
  /**
   * Focused-test seam awaited after the prompt's baseline capture resolves, so
   * a test can hold a completed capture past the request's deadline.
   * Production omits it.
   */
  readonly observeBaselineCapture?: () => void | Promise<void>;
  /**
   * Focused-test seam for the arm's publish of a captured baseline into its
   * window only: awaited INSIDE the publish step, before the baseline is stored,
   * so one test can make the publish fail and reach the release of a capture
   * that must never be published. Production omits it and the publish runs
   * uninterrupted; the seam replaces no capture, no review, and no answer.
   */
  readonly observeBaselinePublish?: () => void | Promise<void>;
  /**
   * Focused-test seam for the release of a baseline capture this lane never
   * published: awaited with whether that REAL release succeeded, so one test can
   * prove a failed release is disclosed rather than swallowed and know when the
   * release ran — a detached cleanup otherwise has no observable completion.
   * Production omits it; it observes only and changes no release, capture, or
   * answer.
   */
  readonly observeUnpublishedCheckpointRelease?: (released: boolean) => void | Promise<void>;
  /**
   * Focused-test seam for the release of an owned checkpoint descriptor — both
   * the retirement a settlement performs when state stops reaching a descriptor
   * and the release a conversation or window closing performs: awaited with
   * whether that REAL release completed, so one test can prove a non-`ok` release
   * is disclosed rather than swallowed, and know when a DETACHED cleanup
   * finished — a cleanup nobody is awaiting has no other observable completion.
   * Production omits it; it observes only and changes no release, review, or
   * answer.
   */
  readonly observeOwnedCheckpointRelease?: (released: boolean) => void | Promise<void>;
  /**
   * Focused-test seam for the settlement's outcome mapping only: called with the
   * completed {@linkcode ReviewRunOutput} immediately before that outcome is
   * mapped, and what it returns is what the settlement maps. Production omits it
   * and maps the real run unchanged, so this can never replace a review — the
   * reviewer, its bundle, and its checkpoint all really ran. One test answers a
   * completed run with no `result` at all, which is the closed
   * `No reviewers configured.` run shape: the only run output that records no
   * verdict, and one a native settlement with a resolvable reviewer can never
   * produce by itself.
   */
  readonly reviewOutputForTests?: (output: ReviewRunOutput) => ReviewRunOutput;
  /**
   * The host's Pi-scoped models for `pi` reviewers (see the lane owner's
   * `scopedModels`). Absent is an empty scope.
   */
  readonly scopedModels?: readonly string[];
}

/** Host-owned launch/scope proof. Codex can identify the thread at the prompt
 * before the relay has confirmed its turn. */
export type NativeReviewCaptureScope = true | "provisional" | "unproved" | {
  /** Revoked on provider lifecycle loss; never carried on the hook wire. */
  readonly signal: AbortSignal;
  /** Rechecks the exact manager row/run/lease at publication boundaries. */
  readonly isLive: () => boolean;
};

function exactCaptureScope(scope: NativeReviewCaptureScope | undefined): boolean {
  if (scope === true) return true;
  if (typeof scope !== "object") return false;
  try {
    return !scope.signal.aborted && scope.isLive();
  } catch {
    return false;
  }
}

export interface NativeReviewCoordinator {
  notePeerMessage(sessionId: string, text: string, current: () => boolean): void;
  noteAcceptedUserSteer?(sessionId: string, turnId: string): void;
  onEvidenceSettingsSaved(config: ReviewGateConfig): Promise<readonly string[]>;
  /** Host-owned facts, never wire fields. A pending opening can be replaced
   * only by positive busy proof of the incoming turn. */
  onReviewRequest(request: NativeObservationRequest, signal: AbortSignal, captureScope?: NativeReviewCaptureScope,
    conflictsWithLiveTurn?: (protectedTurn?: string, pending?: boolean) => boolean): Promise<NativeReviewVerdict>;
  noteToolActivity(sessionId: string, activity: NativeReviewToolActivity): void;
  noteToolObservation(observation: NativeReviewToolObservation): void;
  /** Private capture-loss signal; never a tool event or activity. */
  noteToolObservationGap(sessionId: string, turnId?: string): void;
  /** #1209: the live conversation `serves` accepts, as the parent of its managed work. */
  parentReview(serves: (sessionId: string) => boolean): ParentReviewHost;
  /** True once this row has reported any tool activity at all. */
  readonly activityTracked: boolean;
  dispose(): Promise<{ unreviewedConversations: number }>;
}

/** One checkpoint descriptor this coordinator has taken responsibility for. */
interface OwnedDescriptor {
  readonly cwd: string;
  readonly descriptor: ReviewCheckpointDescriptor;
  /**
   * #803 (review): this lane attempted a release of it and was REFUSED. The
   * descriptor stays owned — the artifact is still there and nothing else can
   * reach it — but the settlement path never retries it automatically, so a
   * refused record can never add post-verdict I/O that outlives the request's
   * own deadline and turns a recorded pass or needs_changes into the unreviewed
   * allow a cancellation answers with. Only a conversation or window closing
   * attempts a refused descriptor again.
   */
  refused?: boolean;
  /**
   * #803 (review pass 2): a WINDOW-CLOSE release of it failed too. The entry
   * stays owned, but an unrelated later window close must not walk it again —
   * otherwise every fresh window in the conversation waits on the accumulated
   * backlog of old refusals, which can eat the request's whole deadline. Only
   * conversation shutdown (`endConversation`) attempts a refused record again.
   */
  refusedOnWindowClose?: boolean;
  /**
   * #803 (review pass 4): this lane DELIBERATELY replaced this checkpoint basis
   * with a Tools-only fallback basis in a transmission it recorded and delivered.
   * The record stays owned and ledgered — nothing else can reach it — but the
   * sweep in the SAME settlement must not await its release: that would put
   * another uninterruptible post-verdict filesystem call between a delivered
   * verdict and the provider, which is the one place a request deadline can turn
   * a recorded pass into the unreviewed allow a cancellation answers with. The
   * deferral is consumed by that sweep, so the next settlement — and a window
   * close, conversation shutdown, or disposal — retires it normally.
   */
  supersededByCommittedFallback?: boolean;
}

/**
 * Why one prompt failed to arm its window, and why no later prompt may capture
 * into that window either (see `Conversation.reviewDisabled`).
 * `tools_only` is the configured method without a proved observation scope,
 * `capture` is an eligible snapshot failure, and `aborted` is a prompt arm the
 * provider hang-up or the request's own deadline ended before it armed.
 */
type ReviewDisabledReason = "tools_only" | "capture" | "aborted";

/** One conversation's review state, owned entirely by this module. */
interface Conversation {
  readonly sessionId: string;
  interruptForPrompt?: (turnId: string) => boolean;
  pendingUserTurn?: string;
  /** Claude queues B under A's id but runs it under a new id without a second
   * prompt hook. Quarantine its observations until the transcript
   * confirms the successor. A new id alone is never proof. */
  queuedClaude?: {
    previous: string; prompt: string; window: ReviewWindow;
    observations: NativeReviewToolObservation[]; checking?: boolean;
  };
  steeredStop?: NativeObservationCut;
  scope: ReviewCheckpointScope;
  openingStore?: Promise<void>;
  runLocal?: boolean;
  storage?: NativeReviewStore;
  protectedOwners?: Set<string>;
  savingActivity?: boolean;
  detachedActivity?: number;
  detachedDiscovery?: number;
  durableWindow?: boolean;
  recoveryNotice?: string;
  /** Why the last save failed; only its error code is shown. */
  saveError?: unknown;
  readonly state: ReviewGateState;
  readonly observations: NativeReviewObservations;
  /** The reviewer's materialized config omits `review.evidence`. Keep the
   * configured preference distinct from any automatic fallback basis. */
  captureWindow?: { readonly window: ReviewWindow; readonly config: Pick<ReviewGateConfig, "review"> };
  /** A legacy route cannot arm Tools only, but can switch an armed snapshot
   * window to it. Remember the choice even if a later capture fails. */
  unscopedToolOnly?: boolean;
  pendingMethodNotice?: string;
  pendingMethodSave?: symbol;
  /** An arm-time fallback whose Codex turn has not yet been proved. */
  provisionalFallbackTurn?: string;
  /** This conversation's serialized request chain; never shared across ids. */
  chain: Promise<unknown>;
  /** The last hook still holding that chain, for operational events only. */
  lastQueued?: NativeReviewTrace;
  /**
   * Every in-flight request of this conversation. Superseding a conversation
   * aborts them: a session switch ENDS the old review, it does not merely
   * prevent it from spending the incoming conversation's disclosure.
   */
  readonly controllers: Set<AbortController>;
  /** True once superseded by another conversation; no new request joins it. */
  closed: boolean;
  /**
   * #736 U6: the tool activity count as of this window's LAST RECORDED
   * review — Pi's watermark, which `hasNewQualifyingToolCall` measures from
   * `window.reviewHistory.at(-1)`. It is set when a window first gets its
   * baseline and advances only when a verdict is recorded, so a review that
   * recorded nothing (aborted, deadline, thrown, no verdict, undeliverable
   * transmission) is retried by the next `Stop` with no new tool call, and a
   * later prompt of an armed window never spends pending activity.
   */
  mark: number;
  /** True once the configured-Tools-only notice was shown for this conversation. */
  toolsOnlyNoticed?: boolean;
  /**
   * True once a snapshot-failure notice (fallback On) was shown for this
   * conversation; cleared when a snapshot succeeds, so a later failure warns again.
   */
  captureFailureNoticed?: boolean;
  /**
   * #736 R-fix: a reconcile notice this conversation's window composed but could
   * not deliver. A `Stop` that reconciled its window and then answered a quiet
   * allow carries no user notice, and the window's frozen selection is already
   * swapped, so no later `Stop` recomputes the notice — without this the change
   * would never be disclosed. Kept per window, delivered once by the next `Stop`
   * that can carry a notice, and cleared when the window closes.
   */
  pendingReconcileNotice?: { readonly window: ReviewWindow; readonly notice: string };
  /**
   * #1216: unreviewed outcomes whose own hook could not carry them, for this
   * conversation's next deliverable reply. One line per kind, the latest winning,
   * so it stays bounded. Never lane-wide: another conversation must not be told
   * about this one's review. It is disclosure only and changes no pending work.
   */
  readonly owedFailures: Map<AutomaticReviewFailure["kind"], string>;
  /**
   * The window whose prompt arm failed to attach a baseline, mirroring Pi's
   * `reviewDisabledWindow`: a later arm of THAT window never captures, so work
   * the failed turn left unreviewed can never be certified by a later baseline.
   * Per window, so once the window closes (its `Stop` retires a window with no
   * baseline) the next window arms normally. Runtime-only, like Pi's.
   */
  reviewDisabled?: { readonly window: ReviewWindow; readonly reason: ReviewDisabledReason };
  /** #1211: the exchange whose review response was interrupted, and the activity
   * count then. Anything reported since is the new prompt's own work. */
  interruptedResponse?: { readonly exchange: ActiveReviewExchange; readonly activity: number };
  /** Memoized artifact release, so dispose and supersede never double-free. */
  release?: Promise<void>;
  /**
   * Every checkpoint descriptor identity this coordinator has owned for this
   * conversation, reachable or not. `runReview` retires the active exchange as
   * a turn settles, which drops the reviewed after-baseline out of
   * `ownedReviewCheckpointDescriptors`' reach; a coordinator that only ever
   * releases what state still lists would leave that raw record or Git pin
   * behind forever. This ledger is what makes the last owner explicit.
   */
  readonly owners: Map<string, OwnedDescriptor>;
}

/** #1216: what one request knows about its own review attempt, filled in as it
 * runs and read when its reply is composed. */
interface ReviewAttempt {
  readonly trace: NativeReviewTrace;
  input?: AutomaticReviewInput;
  delivery?: PendingModelDelivery;
  /** Automatic review was On and this request had something to arm or settle. */
  started: boolean;
  /** A verdict was committed to review history, whether or not it was delivered. */
  recorded: boolean;
  /** The notice for a genuine failure, kept even if a cancellation raced it. */
  failure?: string;
}

/** Notices the host shows the user; the row has no other user channel. */
const UNSAFE_SESSION_NOTICE
  = "review gate: automatic review is unavailable for this conversation";
const UNREADABLE_CONFIG_NOTICE
  = "review gate: automatic review is unavailable because the Review configuration could not be read; this turn was not reviewed";
const SUPERSEDED_NOTICE
  = "review gate: the previous conversation's automatic review window closed without reviewing its latest changes";
const NO_REVIEWER_NOTICE
  = "review gate: automatic review deferred because no configured reviewer is currently available; the preserved review window stays open until a reviewer can run";
const DISPOSED_NOTICE = "review gate: automatic review is unavailable because the host session ended; this turn was not reviewed";
const CAPTURE_FAILED_NOTICE = "review gate: automatic review could not capture the workspace baseline; this turn was not reviewed";
/**
 * #736 R-fix: a baseline capture this request never published could not be
 * released either, so a raw checkpoint record is left with no owner to remove
 * it. Pi's lane raises `orphan release failed` there; a native row has no such
 * channel, so the user is told through this lane's cleanup notice instead —
 * named by this operation, with the closed reason the REAL release gave
 * (see {@linkcode cleanupNotice}). It never blocks and never fails the turn:
 * cleanup that could not run is disclosed, not made into the provider's problem.
 * The request that hit the failure may be unable to carry it — already answered
 * by its own deadline, disconnected, or superseded altogether — so it is
 * retained at coordinator scope until an answer can deliver it. See
 * {@linkcode pendingCleanupNotices}.
 */
const ORPHAN_RELEASE_OPERATION = "remove a temporary review checkpoint it never published";
/**
 * #803: how many distinct cleanup lines the ONE bounded pending channel may
 * hold. Any cleanup this lane owes the user — a retired checkpoint that could not
 * be released, a conversation or window release, a bundle that could not be
 * removed, a capture that was never published — is retained until an answer can
 * actually deliver it, because the request that hit the failure is often unable
 * to say so (cancelled, disconnected, or a cleanup that ran detached after its
 * own conversation was dropped). A reply also carries the verdict's own notice
 * and a reconcile notice inside the transport's byte bound, so the channel is
 * small; what does NOT fit is coalesced into one further bounded line
 * (see {@linkcode cleanupOverflowNotice}) rather than dropped.
 */
const MAX_PENDING_CLEANUP_NOTICES = 2;
/**
 * #803: the ONE line a cleanup step owes when it did not complete — the
 * operation that failed and the closed reason, composed as a single line so the
 * transport's byte bound and the pending channel's line budget both hold. A
 * failed cleanup never blocks a turn, never replaces a verdict, and is never
 * reported as a success: the review that really ran stays reviewed, and the
 * artifact this lane is still the only owner of is disclosed instead of kept
 * quietly.
 */
function cleanupNotice(operation: string, reason: string): string {
  return noticeText(`review gate: automatic review could not ${operation} (${reason});`
    + " the artifact may remain until the review store is cleaned up");
}

/**
 * #803 (review): the ONE coalesced line saying MORE cleanups failed than the
 * pending channel can hold. Overflow is disclosed, never silently evicted: the
 * lines already owed keep their slots and every failure that did not fit is
 * counted here, so no warning is erased before an answer could carry it.
 */
function cleanupOverflowNotice(withheld: number): string {
  return noticeText(`review gate: automatic review could not finish ${withheld} further review cleanup step(s);`
    + " their individual notices were withheld because this lane's cleanup notice channel is full");
}

/** Why a real checkpoint release did not complete, as the closed reason it gave. */
function releaseReason(result: { readonly reason: string; readonly detail?: string }): string {
  return result.detail === undefined || result.detail.length === 0
    ? result.reason
    : `${result.reason}: ${closedReason(result.detail)}`;
}
/**
 * #736 U15: the two review-START progress lines `runReview` announces through
 * its `notify` callback — see `runReview` in `src/review.ts`, which sends
 * `review gate: ${verb} ${target}` with `verb` = "reviewing changes with" for a
 * review and "asking reviewers" for a reviewer question. In Pi that is a LIVE
 * progress notice shown while the reviewer runs; a native row has no live
 * channel, so collecting it would append a stale "reviewing changes with X"
 * line AFTER the verdict the user is already reading. Only these start lines are
 * dropped — every other `notify` message (the evidence-method warnings) still
 * travels with the verdict.
 */
const REVIEW_START_PROGRESS_PREFIXES: readonly string[] = [
  "review gate: reviewing changes with",
  "review gate: asking reviewers",
];

/** True for `runReview`'s review-start progress line (see above). */
function isReviewStartProgress(message: string): boolean {
  return REVIEW_START_PROGRESS_PREFIXES.some((prefix) => message.startsWith(prefix));
}
/**
 * #736 U19: how many conversation ids may remember that the CURRENT unreadable
 * settings stretch was already warned. A long-lived lane can be handed many
 * conversation ids while its settings document stays unreadable, so the memory of
 * who has been warned is bounded; evicting the oldest id can only ever repeat one
 * notice, never block or unreview a turn.
 */
const MAX_CONFIG_UNREADABLE_WARNED_SESSIONS = 64;

/** Eligible capture failure with the fallback Off, at the prompt: Pi's warning,
 * minus its Tools only advice, and with the retry boundary this row actually
 * has — a window whose capture failed stays disabled, so the retry belongs to
 * the NEXT window, not to the next prompt of this one. */
const NATIVE_REVIEW_DISABLED_NOTICE
  = "WARNING: Review disabled for this turn: the workspace snapshot could not be captured and the snapshot-failure"
    + " fallback is Off. This turn's work will not be reviewed or reported as reviewed. Snapshot capture is retried when a new review window opens.";
/** A prompt reuses a window already disabled by a failed baseline capture. */
const NATIVE_SNAPSHOT_FALLBACK_NOTICE
  = "WARNING: the workspace snapshot could not be captured; review remains disabled for this window."
    + " Snapshot capture is retried when a new review window opens.";
/** Configured Tools only, said once per conversation (see `armConversation`). */
const NATIVE_TOOLS_ONLY_NOTICE
  = "review gate: Primary review evidence is set to Tools only, which cannot see a hosted native session's tool calls,"
    + " so this session's turns are not reviewed; choose Workspace changes in Review settings to review them";
const NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE
  = "review gate: automatic review using tool observations is unavailable without an exact native capture scope; this turn was not reviewed";
const NATIVE_TOOL_OBSERVATIONS_UNAVAILABLE_NOTICE
  = "review gate: no complete reviewable tool observation was retained for this turn; this turn was not reviewed";
/**
 * Prepended when structured native observations are unavailable. An empty
 * tool-event record must not read as "nothing ran".
 *
 * #803: the note is deliberately evidence-method NEUTRAL. Whether this pass has
 * a captured workspace change at all is decided by the settlement, and the
 * evidence-method and coverage notices that precede this request in the bundle
 * say which basis was actually used — so this lane never tells a reviewer it is
 * looking at a captured workspace change when the run fell back to a
 * snapshot-failure basis with no snapshot at all.
 */
const NATIVE_TOOL_EVIDENCE_NOTE
  = "Evidence note: this work was done in a hosted native coding-agent session. Its tool calls (edits, commands,"
    + " checks) are not recorded as structured tool events, so an empty tool-event record means those calls were not"
    + " observed, not that none were made. The evidence-method and coverage notices above state which evidence this"
    + " review actually has; the assistant's statements about what it ran are unverified claims, neither confirmed"
    + " nor contradicted by that empty record.";
const NATIVE_BOUNDED_TOOL_EVIDENCE_NOTE
  = "Evidence note: structured tool observations from this hosted native session are bounded and best-effort."
    + " Missing events or phases are not evidence that no actions or effects occurred, and the tool record does not"
    + " establish an exact workspace snapshot or prove that the assistant's claims are complete."
    + " See the evidence-method and coverage disclosures for this assessment.";

/**
 * A native row has no `/review-continue`, `/review-now`, or `/review-clear`, so
 * every deferral has to say what the user can actually do here.
 */
const NATIVE_CONTINUATION_GUIDANCE
  = "Ask the assistant to continue, or turn this provider's automatic review Off in Review settings to continue unreviewed.";
/**
 * #736 U16: the correction CAP deferral says something the general guidance
 * cannot: a hosted native row has no `/review-continue`, so the user's NEXT
 * prompt into the same window is what resumes automatic correction (see
 * `continueCappedCorrection`). `NATIVE_CONTINUATION_GUIDANCE` stays on the
 * repeated-no-progress deferral, which no prompt resumes.
 */
const NATIVE_CAP_CONTINUATION_GUIDANCE
  = "Prompt the assistant again to resume automatic correction with a fresh correction budget,"
    + " or turn this provider's automatic review Off in Review settings to continue unreviewed.";
/**
 * #1214: what resumes a review that background work deferred. Nothing here wakes
 * the provider: some background work starts a turn when it finishes and some
 * does not, and this lane cannot tell which, so it promises only a later turn.
 */
const NATIVE_BACKGROUND_RESUME_GUIDANCE
  = "It resumes at the end of a later turn once background work is confirmed finished."
    + " If no turn starts on its own, prompt the assistant to continue.";
/**
 * #736 U4: Pi's notice that an automatic review was skipped while earlier
 * requested changes are still unresolved, minus its `/review-now` sentence — a
 * hosted native row has no such command (see `NATIVE_CONTINUATION_GUIDANCE`).
 */
export const NATIVE_UNRESOLVED_FEEDBACK_NOTICE
  = "review gate: automatic review skipped because no new qualifying tool call was recorded since the last review; the earlier requested changes remain unresolved.";

/**
 * #803: an eligible snapshot failure with the fallback On, at the prompt arm.
 * It keeps Pi's fallback commitment — the turn IS reviewed, with Tools only —
 * and drops the two clauses a native row cannot honor: "current tool evidence
 * is kept" (this lane records none) and `/review-clear` (this row has no slash
 * commands). The bounded cause from `describeReviewCheckpointFailure` is
 * appended by the arm itself.
 */
const NATIVE_SNAPSHOT_FALLBACK_REVIEW_NOTICE
  = "WARNING: the workspace snapshot could not be captured. If this turn qualifies for review at Stop,"
    + " it will use Tools only (snapshot-failure fallback): the request and assistant's claims, without workspace-snapshot"
    + " coverage. Snapshot capture is retried when a new review window opens.";
/**
 * #803: the OUTCOME of a `Stop` whose shared run stopped because no snapshot
 * evidence was available. Unlike the arm-time notice, which can only say what a
 * turn WILL be reviewed with if it qualifies, this states what happened: no
 * review ran. It is therefore said on EVERY such `Stop`, whatever this
 * conversation was warned at its prompt — the once-per-conversation behavior
 * belongs to arming, never to a completed unreviewed turn.
 */
const NATIVE_EVIDENCE_STOP_NOTICE
  = "WARNING: the workspace snapshot could not be captured; this turn was not reviewed and stays pending for a later Stop.";
/**
 * The same `Stop` outcome with the fallback Off. It is NOT the prompt notice:
 * a failed settlement keeps its baseline and its unspent activity, so the retry
 * is a later `Stop` of this window, never a promise that the next prompt recaptures.
 */
const NATIVE_EVIDENCE_STOP_OFF_NOTICE
  = "WARNING: Review disabled for this turn: the workspace snapshot could not be captured and the snapshot-failure"
    + " fallback is Off. This turn was not reviewed; its changes stay pending for a later Stop.";

/**
 * #803: the bounded operation/reason diagnostic the shared settlement recorded
 * for a handled evidence stop. `ReviewEvidenceFailure` carries exactly those two
 * bounded tokens — never a raw detail, path, or stack — so this lane names the
 * cause in the same `<operation> failed (<reason>)` shape as its arm-time
 * diagnostics. With no failure recorded the notice names only the outcome; a
 * cause is never invented.
 */
function evidenceFailureDetail(failure: ReviewEvidenceFailure | undefined): string | undefined {
  return failure === undefined ? undefined : `${failure.operation} failed (${failure.reason})`;
}

/** #736 U5: Pi's unattributed-changes warning, naming the review that passed. */
function unattributedChangesNotice(reviewSequence: number): string {
  return `WARNING: review gate: Unattributed changes were detected after review ${reviewSequence} passed.`
    + " They could not be attributed to the running model and were not subject to further review.";
}

/**
 * Provider-visible text this module composes out of host or reviewer strings.
 * The transport refuses a `userMessage` or `reason` carrying a C0/DEL/C1
 * control, and a refused verdict answers the closed `failed` code — which would
 * unreview a turn this host actually reviewed. So the characters that could
 * make a notice unsendable are folded out here, and newlines are kept only
 * where a notice is deliberately multi-line.
 */
function noticeText(value: string): string {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/g, " ");
}

function closedReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const oneLine = noticeText(message).replace(/[\r\n]+/g, " ").trim();
  return oneLine.length > 400 ? `${oneLine.slice(0, 400)}…` : oneLine;
}

/** Cut UTF-8 text to a byte bound on a character boundary, never mid-sequence. */
function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const cut = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  return cut.endsWith("\ufffd") ? cut.slice(0, -1) : cut;
}

/**
 * Join the notices one verdict carries into the ONE bounded line the provider
 * shows. The transport refuses an over-bound `userMessage` and answers the
 * closed `failed` code, which would unreview a turn this host did review, so
 * the bound is enforced here instead — whole entries first, then a byte cut.
 */
function boundedUserMessage(parts: readonly (string | undefined)[]): string | undefined {
  const kept: string[] = [];
  for (const part of parts) {
    const text = part === undefined ? "" : noticeText(part).trim();
    if (text && !kept.includes(text)) kept.push(text);
  }
  if (kept.length === 0) return undefined;
  // Whole notices first: the earliest one is the reason a turn was not
  // reviewed, so it is the last one worth shortening.
  while (kept.length > 1 && Buffer.byteLength(kept.join("\n"), "utf8") > MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES) kept.pop();
  return boundedText(kept.join("\n"), MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
}

/**
 * #736 U8: Pi's settings-save reconcile notice in this lane's one-window form.
 * Reviewer selection reconciliation runs inside a `Stop`
 * and the same notice travels on that `Stop`'s verdict.
 */
function reconcileNoticeText(reviewerCount: number): string {
  return `review gate: 1 review window(s) reconciled to the updated reviewer settings (${reviewerCount} configured reviewer(s)); preserved evidence and history are unchanged`;
}

/**
 * What the model is told when a real transmission cannot travel inline. The
 * complete text is never dropped and never silently truncated: it stays in the
 * immutable bundle this message points at.
 */
const OVERSIZED_REASON_HEADLINE: Record<ReviewTransmissionAction, string> = {
  passed: "review gate: this pass passed, but the complete transmission is larger than this provider's inline limit.",
  correction_required:
    "review gate: the reviewer requested changes, but the complete transmission is larger than this provider's inline limit.",
  deferred:
    "review gate: automatic correction is deferred. Do not make a correction solely from this message unless the user authorizes continuation. The complete transmission is larger than this provider's inline limit.",
  review_error:
    "review gate: the reviewer failed, and the complete transmission is larger than this provider's inline limit.",
};

/**
 * The exact model-visible text this host may send for one rendered transmission.
 * Reviewer text is arbitrary, so the inline form is normalized and bounded here,
 * BEFORE the reviewer's feedback is recorded: a host must never arm a response
 * exchange for a correction it cannot actually deliver.
 */
function overflowReason(invocationDir: string | undefined, action: ReviewTransmissionAction): string {
  const headline = OVERSIZED_REASON_HEADLINE[action];
  // This pass's own transmission, never the shared window directory: at the
  // correction cap that directory holds several passes whose actions conflict.
  const pointer = invocationDir
    ? ` Read the complete immutable transmission at ${noticeText(join(invocationDir, "implementing-model-transmission.md"))}.`
    : " Read the complete immutable transmission for this pass in this host's review bundle directory.";
  const room = MAX_NATIVE_REVIEW_REASON_BYTES - Buffer.byteLength(headline, "utf8") - 1;
  return `${headline}${boundedText(pointer, Math.max(0, room))}`;
}

/**
 * One conversation's automatic primary review, driven by the two hook events.
 * See the module comment for the Pi path this mirrors and the documented
 * differences.
 */
export function createNativeReviewCoordinator(
  deps: NativeReviewCoordinatorDependencies,
): NativeReviewCoordinator {
  const now = deps.now ?? ((): Date => new Date());
  const conversations = new Map<string, Conversation>();
  // The inbox write can precede the first prompt. Only the same live target
  // may consume it. A provider's prompt echo is not a second receipt (and a
  // pasted notice is not evidence that a peer sent anything).
  const awaitingArm: { sessionId: string; message: ReturnType<typeof incomingPeerEvidence>; current: () => boolean }[] = [];
  function admitPeerMessage(c: Conversation, message: ReturnType<typeof incomingPeerEvidence>, duringArm: boolean): boolean {
    const window = c.state.reviewWindow;
    const delta = c.observations.notePeerMessage(window, message);
    if (delta) {
      // An opening already publishes its full snapshot.
      if (!duringArm) saveIntakeActivity(c, delta);
      return true;
    }
    if (!window || !c.observations.admissionExhausted) return false;
    recordToolEventObservability(window.evidence, "Native review", {
      mode: "structured",
      description: "A confirmed peer report could not be retained because the observation interval could not be established.",
    });
    c.observations.requireFullSnapshot();
    if (!duringArm) saveActivity(c);
    return true;
  }
  function attachPeerMessages(c: Conversation): void {
    for (const pending of awaitingArm.splice(0)) {
      if (!pending.current()) continue;
      if (pending.sessionId !== c.sessionId || !admitPeerMessage(c, pending.message, true)) awaitingArm.push(pending);
    }
  }
  // Only authenticated held cuts can claim identities. Keep tombstones across
  // windows and session switches; an evicted key could reopen a replayed prompt.
  const observationScopes = new Set<string>();
  /**
   * EVERY tool call reported per provider conversation id (#754: no read-only
   * exemption). It is the activity gate's watermarked count. The separate
   * native activity lane remains the source of that fact, since structured
   * observation delivery need not be complete.
   */
  const toolActivity = new Map<string, number>();
  /** #1414: how many of those calls were reported as successful discovery. */
  const discoveryActivity = new Map<string, number>();
  /** Every in-flight review's controller, so dispose can abort all of them. */
  const inFlight = new Set<AbortController>();
  /**
   * Releases scheduled for a superseded conversation. They live outside
   * `conversations` on purpose (the conversation is already closed), and
   * dispose still waits for them so no owned descriptor can outlive the
   * coordinator.
   */
  const pendingReleases = new Set<Promise<void>>();
  /**
   * The one-time disclosure that a previous conversation's window was closed
   * without reviewing its latest changes. It lives here rather than on a
   * conversation because the request that triggered the switch may already be
   * gone (aborted, or never able to carry a notice), and a disclosure nobody
   * saw is not a disclosure made.
   */
  let pendingDisclosure: string | undefined;
  /**
   * #736 R-fix (review pass 2) / #803: the ONE bounded channel this lane uses to
   * owe the user a cleanup that did not complete — first the disclosure that a
   * baseline capture this lane never published ALSO failed to release, and now
   * every other failed cleanup too (a retired owned checkpoint, a conversation or
   * window release, a bundle that could not be removed). These live here rather
   * than on a conversation because the cleanup that failed can run DETACHED,
   * after the conversation whose artifact it was has been superseded and dropped
   * — a warning stored on a dropped object is a warning no later request can ever
   * reach. A leaked artifact is a fact about this lane's store, so any
   * conversation's next answer that can be told says it, and only a delivery that
   * really travelled clears it. There is deliberately no second queue.
   */
  let pendingCleanupNotices: string[] = [];
  /** #803 (review): owed failures that did not fit, coalesced into one line. */
  let pendingCleanupOverflow = 0;
  let currentSessionId: string | undefined;
  /** #1209: a reopened conversation never reuses a window id a landing may
   * still hold from the closed one. */
  let nextReviewWindowId = 1;
  let activityTracked = false;
  let disposed = false;
  /**
   * #736 U19: the two lane-wide availability notices — an unsafe conversation id
   * and a host session that has ended — are properties of THIS coordinator, not
   * of one turn, so each is said once here and every later request answers the
   * same quiet allow. Pi has no counterpart to either notice; repeating them on
   * every request made a native row noisier than Pi without saying anything new.
   * The action never changes: both paths still allow.
   */
  let unsafeSessionNoticed = false;
  let disposedNoticed = false;
  /**
   * #736 U19: the conversation ids whose CURRENT unreadable-settings stretch has
   * already been warned. It is keyed by session id and kept OUTSIDE the live
   * `Conversation` on purpose: superseding a conversation drops that object, so
   * a flag carried on it would let a provider that switches from A to B and back
   * to A hear the same warning twice inside one unreadable stretch. The whole set
   * is cleared by any request that reads the settings successfully — the settings
   * document is one lane-wide thing, so a successful read ends the stretch for
   * every conversation and the next failure warns again.
   */
  const configUnreadableWarned = new Set<string>();

  /** Record that THIS conversation's unreadable-settings stretch was disclosed. */
  function markConfigUnreadableWarned(sessionId: string): void {
    if (configUnreadableWarned.size >= MAX_CONFIG_UNREADABLE_WARNED_SESSIONS) {
      // Sets iterate in insertion order, so this drops the oldest id. The most
      // this can ever cost is one repeated notice; it never changes an action.
      const oldest = configUnreadableWarned.values().next();
      if (!oldest.done) configUnreadableWarned.delete(oldest.value);
    }
    configUnreadableWarned.add(sessionId);
  }

  /**
   * #736 R-fix / #803: retain one cleanup disclosure on the ONE bounded pending
   * channel this lane already uses, for the first answer that can deliver it.
   * Identical lines are never queued twice, so a cleanup a later settlement
   * retries cannot pile the same line up. Never throws, never blocks, and never
   * changes an action: cleanup that could not run is disclosed, not made into the
   * provider's problem or into a review failure.
   */
  function recordCleanupNotice(notice: string): void {
    if (pendingCleanupNotices.includes(notice)) return;
    if (pendingCleanupNotices.length >= MAX_PENDING_CLEANUP_NOTICES) {
      // The channel is full: the lines already owed keep their slots, and this
      // failure joins the ONE coalesced overflow line instead of evicting a
      // warning nobody has been told yet.
      pendingCleanupOverflow += 1;
      return;
    }
    pendingCleanupNotices.push(notice);
  }

  /** #803 (review): the lines the channel currently owes, overflow line last. */
  function pendingCleanupLines(): string[] {
    return pendingCleanupOverflow > 0
      ? [...pendingCleanupNotices, cleanupOverflowNotice(pendingCleanupOverflow)]
      : [...pendingCleanupNotices];
  }

  /** #803: retain the one operation/reason line a cleanup step owes its failure. */
  function recordCleanupFailure(operation: string, reason: string): void {
    recordCleanupNotice(cleanupNotice(operation, reason));
  }

  const activityCount = (sessionId: string): number => toolActivity.get(sessionId) ?? 0;
  const discoveryCount = (sessionId: string): number => discoveryActivity.get(sessionId) ?? 0;
  /** The native stand-in for Pi's correction-progress event count. Subtracting
   * keeps it comparable with markers saved before discovery was counted. */
  const progressCount = (sessionId: string): number => activityCount(sessionId) - discoveryCount(sessionId);

  function intakeMetadata(c: Conversation, window: ReviewWindow) {
    return {
      version: 1 as const, mark: c.mark, activity: c.detachedActivity ?? activityCount(c.sessionId), tracked: activityTracked,
      discovery: (c.detachedDiscovery ?? discoveryCount(c.sessionId)) || undefined,
      structured: c.captureWindow?.window === window, toolOnly: configuredToolOnly(c, window),
      captureFailed: reviewCheckpointFailureFor(window) !== undefined, provisional: c.provisionalFallbackTurn,
      disabled: c.reviewDisabled?.window === window ? c.reviewDisabled.reason : undefined,
      interrupted: c.interruptedResponse && c.interruptedResponse.exchange === window.activeExchange
        ? c.interruptedResponse.activity : undefined,
      failures: [...c.owedFailures], methodNotice: c.pendingMethodNotice,
    };
  }

  function intakeTurns(c: Conversation): string[] {
    return [...observationScopes].map(key => JSON.parse(key) as [string, string])
      .filter(([id]) => id === c.sessionId).map(([, turn]) => turn);
  }

  function intake(c: Conversation, window: ReviewWindow) {
    return { ...intakeMetadata(c, window), observations: c.observations.snapshot(window), turns: intakeTurns(c) };
  }

  function references(c: Conversation): Set<string> {
    return new Set(ownedReviewCheckpointDescriptors(c.state)
      .map(owner => reviewCheckpointDescriptorIdentity(owner.cwd, owner.descriptor)));
  }

  async function recover(c: Conversation, recovery: NativeReviewRecovery): Promise<void> {
    let storage: NativeReviewStore;
    try {
      storage = await acquireReviewStore(recovery, deps.backend, c.sessionId, deps.workspace);
    } catch (error) {
      // Unusable storage is not an identity mismatch or an invalid sidecar.
      // Keep the original per-run review path, without adopting or writing
      // anything in the unavailable store.
      if (!(error instanceof ReviewDirectoryUnavailable)) throw error;
      c.runLocal = true;
      c.recoveryNotice = "review gate: review recovery storage unavailable; reviewing this run only, without coverage of earlier work";
      return;
    }
    try {
      const restored = storage.restored;
      const window = restored?.state.reviewWindow;
      if (c.closed || disposed) throw new Error("review owner closed");
      if (restored && window) {
        const saved = restored.primaryIntake as ReturnType<typeof intake>;
        if (saved?.version !== 1 || !Number.isSafeInteger(saved.mark) || !Number.isSafeInteger(saved.activity)
          || saved.mark < 0 || saved.activity < saved.mark || !Array.isArray(saved.turns)
          || (saved.discovery !== undefined && (!Number.isSafeInteger(saved.discovery)
            || saved.discovery < 0 || saved.discovery > saved.activity))
          || saved.turns.length > MAX_NATIVE_OBSERVATION_SCOPES || !saved.turns.every(isNativeObservationId)
          || typeof saved.structured !== "boolean" || typeof saved.toolOnly !== "boolean"
          || typeof saved.tracked !== "boolean" || typeof saved.captureFailed !== "boolean"
          || (saved.methodNotice !== undefined && typeof saved.methodNotice !== "string")
          || (saved.provisional !== undefined && !isNativeObservationId(saved.provisional))
          || (saved.disabled !== undefined && !["tools_only", "capture", "aborted"].includes(saved.disabled))
          || (saved.interrupted !== undefined && !Number.isSafeInteger(saved.interrupted))
          || !Array.isArray(saved.failures) || saved.failures.length > 5 || !saved.failures.every(entry => Array.isArray(entry)
            && ["failure", "timeout", "cancelled", "interrupted", "disconnected"].includes(entry[0]) && typeof entry[1] === "string")) {
          throw new Error("invalid review intake");
        }
        const config = deps.readConfig();
        if (!config || !recovery.verified(c.sessionId)) throw new Error("review cannot resume");
        const reconciliation = reconcileRestoredReviewWindows(restored.state, restored, config, reviewerScope());
        // Bundle paths are temporary, not durable ownership. Re-render retained
        // exchanges into a new bundle rather than publishing into a stale slot.
        window.bundleDir = undefined;
        c.observations.restore(window, saved.observations);
        replaceReviewGateState(c.state, restored.state);
        for (const delivery of c.state.pendingModelDeliveries) reconcileDeliveryReceipt(delivery, false);
        c.mark = saved.mark;
        toolActivity.set(c.sessionId, saved.activity + activityCount(c.sessionId));
        discoveryActivity.set(c.sessionId, (saved.discovery ?? 0) + discoveryCount(c.sessionId));
        activityTracked ||= saved.tracked;
        if (saved.structured) c.captureWindow = { window, config: { review: { evidence: { primaryToolOnly: saved.toolOnly } } } };
        else c.unscopedToolOnly = saved.toolOnly;
        if (saved.captureFailed) rememberReviewCheckpointFailure(window, "capturing baseline failed before restart (snapshot unavailable)");
        if (saved.disabled) c.reviewDisabled = { window, reason: saved.disabled };
        if (saved.interrupted !== undefined && window.activeExchange) {
          c.interruptedResponse = { exchange: window.activeExchange, activity: saved.interrupted };
        }
        c.provisionalFallbackTurn = saved.provisional;
        for (const turn of saved.turns) observationScopes.add(JSON.stringify([c.sessionId, turn]));
        for (const [kind, notice] of saved.failures) c.owedFailures.set(kind, notice);
        c.pendingMethodNotice = saved.methodNotice;
        if (reconciliation.configurationChanged) c.pendingReconcileNotice = { window, notice: reconcileNoticeText(reconciliation.reviewers) };
        if (restored.unavailableCheckpointReason) {
          c.recoveryNotice = restoredCheckpointWarning(restored.unavailableCheckpointReason, primaryEvidencePolicy(config, c.state));
        }
        trackOwners(c);
        c.protectedOwners = references(c);
        c.durableWindow = true;
      } else if (restored) {
        // A retired window cannot authorize a send, but it can still owe a
        // disclosure if the host exited before returning the next notice.
        c.state.pendingModelDeliveries = restored.state.pendingModelDeliveries.filter(d => d.status === "uncertain");
        c.durableWindow = c.state.pendingModelDeliveries.length > 0;
      }
      c.storage = storage;
      c.scope = c.state.checkpointScope = storage.scope;
    } catch (error) {
      storage.release();
      throw error;
    }
  }

  /** Only called at stable chain boundaries, never with temporarily promoted
   * observations. Keep the last published checkpoint set pinned until commit. */
  async function persist(c: Conversation, drainingAdmittedActivity = false): Promise<boolean> {
    c.saveError = undefined;
    if (!c.storage) return true;
    const window = c.state.reviewWindow;
    if (!window && !c.durableWindow) return true;
    if (!drainingAdmittedActivity && !deps.recovery?.verified(c.sessionId)) return false;
    try {
      const config = window?.reviewConfig ?? (window ? deps.readConfig() : undefined);
      if (window && !config) return false;
      const pinned = references(c);
      const observationRevision = c.observations.mutationRevision;
      const primaryIntake = window && intake(c, window);
      if (!await c.storage.store.save(c.state, { waveRoots: [], bundles: [] }, config, primaryIntake)) {
        c.observations.requireFullSnapshot();
        return false;
      }
      if (window) {
        c.observations.fullSnapshotPersisted(observationRevision);
        if (c.observations.requiresFullSnapshot && !c.closed) {
          // Observations can arrive while the atomic rename is in flight. Publish
          // one more stable snapshot behind this chain rather than dropping them.
          queueMicrotask(() => saveActivity(c));
        }
      }
      c.protectedOwners = pinned;
      c.durableWindow = !!window || c.state.pendingModelDeliveries.some(d => d.status === "uncertain");
      return true;
    } catch (error) {
      c.observations.requireFullSnapshot();
      c.saveError = error;
      return false;
    }
  }

  /** Persist the complete canonical state. Delivery, review and other stateful
   * callers use this path; an intake-only delta is not a substitute for it. */
  function saveActivity(c: Conversation | undefined): void {
    if (!c?.storage || c.savingActivity || c.closed || !deps.recovery?.verified(c.sessionId)) return;
    c.savingActivity = true;
    c.chain = c.chain.then(async () => {
      c.savingActivity = false;
      // Manager retirement revokes the provider proof before dispose drains
      // this chain. The lease still owns this already-admitted batch only.
      if (!await persist(c, c.closed)) c.recoveryNotice = reviewStateSaveNotice(c.saveError);
    });
  }

  /** Persist only observation/activity intake when no canonical state field
   * changed. Any boundary or stateful caller falls back to saveActivity(). */
  function saveIntakeActivity(c: Conversation | undefined, observation?: NativeReviewObservationDelta): void {
    if (!c?.storage || c.closed) return;
    if (!deps.recovery?.verified(c.sessionId)) {
      // The observation was already admitted in memory. Do not let a later
      // delta skip it when identity proof temporarily returns.
      c.observations.requireFullSnapshot();
      return;
    }
    if (!c.state.reviewWindow && !c.durableWindow) return;
    const window = c.state.reviewWindow;
    if (window === undefined || c.observations.requiresFullSnapshot || !c.storage.store.nativeRecoveryReady) {
      saveActivity(c);
      return;
    }
    const storage = c.storage;
    const delta: NativeReviewIntakeDelta = {
      ...intakeMetadata(c, window),
      ...(observation === undefined ? {} : { observation }),
    };
    c.saveError = undefined;
    void storage.store.saveNativeDelta(delta, () => c.closed || deps.recovery?.verified(c.sessionId) === true)
      .then(saved => {
        if (!saved) {
          c.recoveryNotice = reviewStateSaveNotice(c.saveError);
          // The store has a gap (or never had a base). Publish the complete
          // current intake rather than letting a later activity-only delta
          // skip the observation that was admitted but not appended.
          saveActivity(c);
        }
      }, error => {
        c.saveError = error;
        c.recoveryNotice = reviewStateSaveNotice(error);
        saveActivity(c);
      });
  }

  function openConversation(sessionId: string): Conversation {
    const state = createState();
    state.nextReviewWindowId = nextReviewWindowId;
    const scope: ReviewCheckpointScope = { agentDir: deps.checkpointAgentDir, sessionId };
    // The scope is the raw (non-Git) checkpoint location for THIS conversation
    // only; a window never carries it to another session id.
    state.checkpointScope = scope;
    const conversation: Conversation = {
      sessionId,
      scope,
      state,
      observations: new NativeReviewObservations(deps.workspace),
      chain: Promise.resolve(),
      controllers: new Set(),
      closed: false,
      mark: activityCount(sessionId),
      owedFailures: new Map(),
      owners: new Map(),
    };
    conversations.set(sessionId, conversation);
    return conversation;
  }

  /** Add every descriptor state currently reaches to this conversation's ledger. */
  function trackOwners(conversation: Conversation): void {
    for (const owner of ownedReviewCheckpointDescriptors(conversation.state)) {
      conversation.owners.set(reviewCheckpointDescriptorIdentity(owner.cwd, owner.descriptor), owner);
    }
  }

  /**
   * #1209: let the shared parent-checkpoint ledger maintain this conversation's
   * window when managed work lands. The chain keeps an advance apart from an
   * arm, a settlement and a window close, all of which use the same checkpoints.
   */
  function parentReview(serves: (sessionId: string) => boolean): ParentReviewHost {
    // Held for one serialized step, so a conversation switch cannot swap the
    // state underneath it.
    let admitted: Conversation | undefined;
    const live = (): Conversation | undefined => {
      if (admitted) return admitted;
      const conversation = disposed || currentSessionId === undefined ? undefined : conversations.get(currentSessionId);
      return conversation && !conversation.closed && serves(conversation.sessionId) ? conversation : undefined;
    };
    return {
      provider: deps.backend,
      config: () => {
        try { return deps.readConfig(); } catch { return undefined; }
      },
      state: () => live()?.state,
      serialize<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        const conversation = live();
        if (!conversation) return work();
        let started = false;
        const run = conversation.chain.catch(() => undefined).then(async () => {
          signal?.throwIfAborted();
          started = true;
          if (live() !== conversation) return work();
          trackOwners(conversation);
          admitted = conversation;
          try { return await work(); } finally { admitted = undefined; }
        });
        conversation.chain = run.catch(() => undefined);
        if (!signal) return run;
        // A held Stop can keep the chain for a whole review. An interrupted
        // task stops waiting; its queued step then does nothing.
        return new Promise<T>((resolve, reject) => {
          const cancel = (): void => { if (!started) reject(signal.reason); };
          if (signal.aborted) cancel();
          signal.addEventListener("abort", cancel, { once: true });
          void run.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
        });
      },
      async save() {
        const conversation = live();
        if (!conversation) return false;
        trackOwners(conversation);
        if (!await persist(conversation)) {
          conversation.recoveryNotice = reviewStateSaveNotice(conversation.saveError);
          return false;
        }
        await retireUnreachableOwners(conversation);
        return { saved: true, ownersRetired: true };
      },
    };
  }

  /** Both a first prompt and a settings change can acquire a prospective
   * baseline. Never hold the conversation queue on a cancelled capture. */
  function captureOwnedCheckpoint(conversation: Conversation, signal: AbortSignal, id: string, reviewCaptureTimeoutMs: number | undefined) {
    return raceNativeDetachedWork(signal, async () => {
      const result = await captureReviewCheckpoint(deps.workspace, id, {
        scope: conversation.scope, signal, reviewCaptureTimeoutMs,
      });
      if (deps.observeBaselineCapture !== undefined) {
        try {
          await deps.observeBaselineCapture();
        } catch (error) {
          if (result.status === "ok") await releaseUnpublishedCapture(conversation, result.value);
          throw error;
        }
      }
      return result;
    }, async late => {
      if (late.status === "ok") await releaseUnpublishedCapture(conversation, late.value);
    }, cleanup => {
      pendingReleases.add(cleanup);
      const forget = (): void => { pendingReleases.delete(cleanup); };
      void cleanup.then(forget, forget);
    });
  }

  function configuredToolOnly(conversation: Conversation, window: ReviewWindow): boolean {
    return conversation.captureWindow?.window === window
      ? effectiveReviewEvidenceSettings(conversation.captureWindow.config).primaryToolOnly
      : conversation.unscopedToolOnly === true;
  }

  /** Called only from the conversation chain. The preceding request has
   * finished using its evidence, including undoing any temporary promotion. */
  async function applyEvidenceMethod(conversation: Conversation, config: ReviewGateConfig, signal: AbortSignal,
    lostBoundary?: () => boolean): Promise<string[]> {
    const window = conversation.state.reviewWindow;
    if (!window?.baseline || conversation.reviewDisabled?.window === window) return [];
    const evidence = effectiveReviewEvidenceSettings(config);
    const previousToolOnly = configuredToolOnly(conversation, window);
    if (previousToolOnly === evidence.primaryToolOnly) return [];
    const notices: string[] = [];
    trackOwners(conversation);
    const apply = createPrimaryEvidenceSettings({
      config, state: conversation.state, cwd: () => deps.workspace, signal,
      previousToolOnly, reviewClearAvailable: false,
      captureCheckpoint: (_root, id) => captureOwnedCheckpoint(conversation, signal, id, config.reviewCaptureTimeoutMs),
      releaseUnpublished: async descriptor => { await releaseUnpublishedCapture(conversation, descriptor); },
      ownsWindow: () => !conversation.closed && conversation.state.reviewWindow === window && !lostBoundary?.(),
      persist: async () => {
        // Publish the method and its provider-side intake at the same boundary
        // as the shared baseline swap. A retained intake belongs to this same
        // exchange and must survive the switch back to workspace evidence.
        if (conversation.captureWindow?.window === window) conversation.captureWindow = { window, config: { review: { evidence } } };
        else conversation.unscopedToolOnly = evidence.primaryToolOnly;
        if (evidence.primaryToolOnly) {
          conversation.observations.resetEvidence();
          if (conversation.queuedClaude) conversation.queuedClaude.observations.length = 0;
          conversation.mark = activityCount(conversation.sessionId);
          conversation.interruptedResponse = undefined;
          conversation.provisionalFallbackTurn = undefined;
        }
        trackOwners(conversation);
      },
      warn: async message => { notices.push(message); },
    });
    await apply();
    if (conversation.storage && !await persist(conversation)) notices.push(reviewStateSaveNotice(conversation.saveError));
    await retireUnreachableOwners(conversation);
    return notices;
  }

  function onEvidenceSettingsSaved(config: ReviewGateConfig): Promise<readonly string[]> {
    const conversation = currentSessionId === undefined ? undefined : conversations.get(currentSessionId);
    if (disposed || !conversation || conversation.closed || !primaryReviewEnabled(config)) return Promise.resolve([]);
    const controller = new AbortController();
    conversation.controllers.add(controller);
    inFlight.add(controller);
    // Compare only the last selection waiting behind an assessment, as Pi
    // does. A toggle back before settlement must not cause a transient reset.
    const save = conversation.pendingMethodSave = Symbol();
    const operation = conversation.chain.then(async () => {
      if (controller.signal.aborted || conversation.pendingMethodSave !== save) return [];
      conversation.pendingMethodSave = undefined;
      return applyEvidenceMethod(conversation, config, controller.signal);
    }).finally(() => {
      conversation.controllers.delete(controller);
      inFlight.delete(controller);
    });
    conversation.chain = operation.catch(() => undefined);
    return operation;
  }

  /** Sample at the first user request, including steering within the same turn.
   * A later interruption must not absorb the user's activity into the response. */
  function noteInterruptedResponse(conversation: Conversation, steering: boolean): void {
    const window = conversation.state.reviewWindow;
    const exchange = window?.activeExchange;
    if (!window || exchange?.causedByReviewVerdict !== "pass" || conversation.interruptedResponse?.exchange === exchange
      || exchange.requestHistoryStart !== window.requestHistory.length
      || (!steering && !conversation.observations.holdsInterruptedResponse(window))) return;
    conversation.interruptedResponse = { exchange, activity: activityCount(conversation.sessionId) };
  }

  /**
   * Release every ledger entry state no longer reaches. Descriptors a retry
   * still needs are still reachable, so they are never touched; this retires
   * only what settlement made orphaned. #803 (review): one refusal is enough —
   * a descriptor already refused stays owned but is skipped here, so a settlement
   * never repeats that I/O after it has already recorded its verdict.
   */
  async function retireUnreachableOwners(conversation: Conversation): Promise<void> {
    const reachable = references(conversation);
    for (const [identity, owner] of [...conversation.owners]) {
      // #803 (review): a descriptor whose release was already REFUSED is still
      // owned, but it is never retried from the settlement path — that retry is
      // extra post-verdict I/O which can outlive the request's own deadline and
      // answer a recorded verdict with the unreviewed allow a cancellation gives.
      if (reachable.has(identity) || conversation.protectedOwners?.has(identity) || owner.refused === true) continue;
      // #803 (review pass 4): a fallback that replaced the window's checkpoint
      // basis is committed WITH its transmission, and releasing the record it
      // superseded is not part of delivering that verdict. Skip it here, and
      // consume the deferral so this is exactly one sweep: the next settlement, a
      // window close, conversation shutdown, or disposal still releases it.
      if (owner.supersededByCommittedFallback === true) {
        owner.supersededByCommittedFallback = false;
        continue;
      }
      // #803: the ledger entry goes only with a release that PROVED it completed.
      // A record this lane could not release — a rejected call or a non-`ok`
      // result, which both delete nothing — still has this lane as its only
      // owner, so it stays listed rather than being forgotten here, and the
      // failure is disclosed rather than swallowed.
      if (await releaseOwned(conversation, owner, "release a retired review checkpoint")) {
        conversation.owners.delete(identity);
      }
    }
  }

  /**
   * #803: release one descriptor this lane owns, and disclose a release that did
   * not complete. A rejected call and a non-`ok` result both leave a record this
   * lane is still the only owner of, so neither is reported as a success and
   * neither is forgotten: the caller keeps the ledger entry, and the failure
   * travels on the pending cleanup channel to the first answer that can carry it.
   * Never throws — a cleanup that could not run must never become a settlement
   * failure, an unreviewed turn, or an uncaught rejection in the host.
   */
  async function releaseOwned(
    conversation: Conversation,
    owner: OwnedDescriptor,
    operation: string,
  ): Promise<boolean> {
    let released: boolean;
    try {
      const result = await releaseReviewCheckpoint(owner.cwd, owner.descriptor, { scope: conversation.scope });
      if (result.status === "ok") {
        released = true;
      } else {
        // A non-`ok` release deletes nothing: the record is still owned here.
        released = false;
        recordCleanupFailure(operation, releaseReason(result));
      }
    } catch (error) {
      released = false;
      recordCleanupFailure(operation, closedReason(error));
    }
    // #803 (review): refused once, never retried by a settlement again; only a
    // conversation or window closing attempts it a second time.
    if (!released) owner.refused = true;
    await deps.observeOwnedCheckpointRelease?.(released);
    return released;
  }

  /**
   * #736 R-fix: release a baseline capture that was never published into a
   * window. The release itself never throws — the provider's answer stays
   * whatever the arm decided — and it answers whether the record really went
   * away, because a rejected call and a non-`ok` result both leave a raw
   * checkpoint with no owner left to release it. A release that failed is
   * retained on the coordinator as the one user-only line it owes, for the first
   * answer that can actually deliver it.
   */
  async function releaseUnpublishedCapture(
    conversation: Conversation,
    descriptor: ReviewCheckpointDescriptor,
  ): Promise<boolean> {
    let released: boolean;
    try {
      const result = await releaseReviewCheckpoint(deps.workspace, descriptor, { scope: conversation.scope });
      if (result.status === "ok") {
        released = true;
      } else {
        // #803 (review): the operation AND the reason the real release gave are
        // owed here, exactly as for an owned release — a boolean alone would hide
        // whether the store refused the removal or the record itself was damaged.
        released = false;
        recordCleanupFailure(ORPHAN_RELEASE_OPERATION, releaseReason(result));
      }
    } catch (error) {
      released = false;
      recordCleanupFailure(ORPHAN_RELEASE_OPERATION, closedReason(error));
    }
    await deps.observeUnpublishedCheckpointRelease?.(released);
    return released;
  }

  /**
   * Release everything this module owns for one conversation: the live review
   * bundle (unless the run retained it deliberately), every bundle the closed
   * window remembered, and every checkpoint descriptor still reachable from the
   * window or its armed response exchange. Memoized: a superseded conversation
   * and dispose must never release the same pin twice.
   */
  function releaseConversation(conversation: Conversation, endConversation = true): Promise<void> {
    conversation.release ??= (async (): Promise<void> => {
      const state = conversation.state;
      // Everything this conversation ever owned, whether or not the closed
      // window still lists it.
      trackOwners(conversation);
      // #803 (review pass 2): the ledger is walked rather than emptied, so a
      // release that failed stays owned instead of vanishing from it.
      const owned = [...conversation.owners.entries()];
      // The transient bundle goes first, while the window still says whether
      // the run asked to retain it; then the window closes and remembers any
      // remaining dir, and those are removed as owned shutdown artifacts.
      try {
        await removeTransientWindowBundle(state.reviewWindow);
      } catch (error) {
        // #803: a bundle that cannot be removed is a leaked directory, never a
        // reason to stop releasing the descriptors that pin a workspace — and
        // never a success either, so the leak is disclosed on the pending channel.
        recordCleanupFailure("remove a temporary review bundle", closedReason(error));
      }
      closeReviewWindow(state);
      if (!endConversation && conversation.storage && !await persist(conversation)) conversation.recoveryNotice = reviewStateSaveNotice(conversation.saveError);
      // A retained bundle outlives its window, as in Pi, whose retained
      // bundles are removed only at session end: here, when the conversation
      // itself ends (superseded or disposed), never when one window closes.
      if (endConversation) {
        // Sampled first, then cleared, so a bundle whose removal failed can be
        // put back as still owned rather than being forgotten.
        const retainedBundles = [...state.ownedBundleDirs];
        state.ownedBundleDirs.clear();
        for (const dir of retainedBundles) {
          try {
            await removeReviewBundle(dir);
          } catch (error) {
            // Same: cleanup is best-effort and never throws out of dispose, but a
            // bundle left behind is a leak this lane still owns (#803), so it
            // stays listed and the failure is disclosed rather than swallowed.
            state.ownedBundleDirs.add(dir);
            recordCleanupFailure("remove a retained review bundle", closedReason(error));
          }
        }
      }
      for (const [identity, owner] of owned) {
        // #803: a descriptor whose release did not complete stays owned rather
        // than being dropped, and the failure is disclosed. #803 (review pass 2):
        // a window close gets ONE attempt at a record; once that failed, the
        // next window's close skips it, so a fresh window never pays for an old
        // refusal. Conversation shutdown is the final attempt and skips nothing.
        if (conversation.protectedOwners?.has(identity) || (!endConversation && owner.refusedOnWindowClose === true)) continue;
        if (await releaseOwned(conversation, owner, "release a review checkpoint")) {
          conversation.owners.delete(identity);
        } else if (!endConversation) {
          owner.refusedOnWindowClose = true;
        }
      }
    })();
    return conversation.release;
  }

  /**
   * Close this conversation's window and release what it owns, keeping the
   * conversation itself alive: a completed review and a toggle that went Off
   * both end the window, and the next prompt has to open a fresh one with a
   * fresh baseline, request history, frozen configuration, and correction
   * count. The release is deliberately not left memoized, so the artifacts of
   * that next window are still releasable.
   */
  async function retireWindow(conversation: Conversation): Promise<void> {
    conversation.observations.close();
    conversation.pendingUserTurn = undefined;
    conversation.steeredStop = undefined;
    conversation.queuedClaude = undefined;
    conversation.captureWindow = undefined;
    conversation.unscopedToolOnly = undefined;
    conversation.provisionalFallbackTurn = undefined;
    // The window this conversation's arm-failure marker names is the one closing
    // here, so the marker closes with it: the next window arms normally.
    conversation.reviewDisabled = undefined;
    // #736 R-fix: so is a reconcile notice that window never got to say. The
    // next window opens with its own frozen selection and its own notice.
    conversation.pendingReconcileNotice = undefined;
    conversation.release = undefined;
    try {
      await releaseConversation(conversation, false);
    } finally {
      // The memo belongs to the window that just closed. Leaving its resolved
      // promise behind would make the NEXT window's release a no-op, and that
      // window's checkpoint and bundle would outlive the conversation.
      conversation.release = undefined;
    }
  }

  /**
   * Supersede the live conversation: it is closed AND every request still in
   * flight on it is cancelled, so a review cannot resume after its session is
   * gone and report a verdict for a turn nobody is waiting for. The release is
   * still serialized BEHIND its chain — cancelling a request must not race an
   * in-flight capture for a descriptor that capture is about to own.
   */
  function supersedeConversation(conversation: Conversation): void {
    conversation.closed = true;
    nextReviewWindowId = Math.max(nextReviewWindowId, conversation.state.nextReviewWindowId);
    if (!conversation.storage) conversation.observations.close(true);
    if (conversations.get(conversation.sessionId) === conversation) conversations.delete(conversation.sessionId);
    if (conversation.state.reviewWindow?.baseline !== undefined) pendingDisclosure = conversation.durableWindow
      ? "review gate: the previous conversation's pending review was retained separately" : SUPERSEDED_NOTICE;
    for (const controller of conversation.controllers) {
      controller.abort(new Error("review gate: the conversation changed"));
    }
    const release = conversation.chain
      .catch(() => undefined)
      .then(() => detach(conversation))
      .catch(() => undefined);
    pendingReleases.add(release);
    void release.then(() => pendingReleases.delete(release));
    // A pending save drains against the retiring generation's own count.
    // An immediate return to this session must not add the old count twice.
    conversation.detachedActivity = activityCount(conversation.sessionId);
    conversation.detachedDiscovery = discoveryCount(conversation.sessionId);
    toolActivity.delete(conversation.sessionId);
    discoveryActivity.delete(conversation.sessionId);
  }

  /**
   * Route one request to its conversation. Synchronous on purpose: the switch
   * and the chain handoff must both happen before any await, or a second
   * request could join a stale chain.
   */
  function route(sessionId: string): Conversation {
    const live = conversations.get(sessionId);
    if (live && !live.closed) {
      currentSessionId = sessionId;
      return live;
    }
    if (currentSessionId !== undefined && currentSessionId !== sessionId) {
      const previous = conversations.get(currentSessionId);
      if (previous) supersedeConversation(previous);
    }
    currentSessionId = sessionId;
    return openConversation(sessionId);
  }

  /**
   * The model scope a window's reviewers are resolved against: the host's
   * Pi-scoped models, exactly as a Pi session resolves against its own. A
   * configured Pi reviewer outside it is unresolved, as in Pi; absent is empty.
   */
  function reviewerScope(): string[] {
    return [...(deps.scopedModels ?? [])];
  }

  /**
   * Mark the window a prompt just failed to arm, so no later arm captures into
   * it. A window that already owns a baseline is never marked: the later prompts
   * of an armed window must keep reusing that baseline, which is what they do.
   * The FIRST reason is kept for the window's whole life — nothing in a disabled
   * window retries the capture, so a later prompt under different settings can
   * only answer for the failure this window actually had.
   */
  function disableWindow(conversation: Conversation, reason: ReviewDisabledReason): void {
    const window = conversation.state.reviewWindow;
    if (window && window.baseline === undefined && conversation.reviewDisabled?.window !== window) {
      conversation.reviewDisabled = { window, reason };
    }
  }

  /**
   * The disclosure for a turn this conversation cannot review because its
   * snapshot failed, chosen by the CURRENT setting and this conversation's
   * notice flags: with the fallback Off every such turn warns, as Pi does, and
   * with it On the conversation is warned once until a snapshot succeeds again.
   * Every such warning names the capture that failed with the shared bounded
   * `<operation> failed (<reason>)` diagnostic: `detail` when this prompt ran the
   * capture itself, otherwise the per-window record the failing arm left behind
   * (see `rememberReviewCheckpointFailure`), which is what lets a follow-up prompt
   * of the same disabled window say the same thing. A window whose arm recorded
   * nothing — a cancellation, which is a lifecycle outcome and never a fallback —
   * is the only case that warns without a cause, and no cause is invented for it.
   */
  function captureFailureAnswer(
    conversation: Conversation,
    policy: ReviewEvidencePolicy,
    detail?: string,
  ): NativeReviewVerdict {
    const cause = detail ?? reviewCheckpointFailureFor(conversation.state.reviewWindow);
    if (!policy.snapshotFailureFallback) {
      return { action: "allow", userMessage: boundedUserMessage([NATIVE_REVIEW_DISABLED_NOTICE, cause]) };
    }
    if (conversation.captureFailureNoticed) return { action: "allow" };
    conversation.captureFailureNoticed = true;
    return { action: "allow", userMessage: boundedUserMessage([NATIVE_SNAPSHOT_FALLBACK_NOTICE, cause]) };
  }

  /** The master setting AND this backend's own per-row switch, as one rule. */
  function primaryReviewEnabled(config: ReviewGateConfig): boolean {
    return automaticPrimaryReviewEnabled(config, deps.backend);
  }

  /**
   * Take the serialized slot of a prompt the host had already answered — on its
   * own deadline, or because the row hung up. The provider proceeded with no
   * baseline, so the slot still records that this turn ran unreviewed: it opens
   * (or reuses) the conversation's window and marks it review-disabled, capturing
   * nothing. Without this, a later prompt arriving before that turn's `Stop` could
   * capture a baseline over work the lost turn's model is already doing — exactly
   * what a disabled window exists to prevent. What the prompt asked for is
   * remembered only for a window that already owns a baseline (#736 R-fix): that
   * window is still going to be reviewed, so its cancelled prompt is mid-run
   * guidance like any other prompt of that window, and it is remembered BEFORE this
   * slot reads the settings, because a settings document that cannot be read THIS
   * time neither un-asks the question nor closes the armed window — the next
   * `Stop` reviews it under whatever settings exist then. A window with no baseline
   * is never shown to a reviewer, and it closes at its own `Stop`, so its prompt
   * text stays unrecorded, as it was. Answers whether automatic review is On.
   */
  function abandonUnarmedPrompt(conversation: Conversation, request: NativeReviewRequest): boolean {
    // #736 R-fix: recorded first, whatever the settings turn out to say. Gated on
    // an existing baseline so this never opens a window that was never opened.
    if (conversation.state.reviewWindow?.baseline !== undefined && isUserGuidance(request)) {
      rememberUserRequest(conversation.state, request.prompt);
    }
    // Off, or unreadable settings, never arm a window a later prompt could
    // capture into, so there is nothing to protect.
    if (!cancelledReviewEnabled()) return false;
    beginAgentRun(conversation.state);
    disableWindow(conversation, "aborted");
    return true;
  }

  /** Whether automatic review is On, read in a cancelled request's own slot. */
  function cancelledReviewEnabled(): boolean {
    let config: ReviewGateConfig | undefined;
    try {
      config = deps.readConfig();
    } catch {
      config = undefined;
    }
    // #736 U19: this is the OTHER read of the same lane-wide settings document,
    // and it runs in this request's serialized slot even though the request itself
    // was cancelled. Reading the settings successfully here ends the current
    // unreadable stretch just as it does anywhere else, so a settings document
    // that breaks again before the next live request is a NEW failure and warns.
    // A failed read consumes nothing: this path shows no notice.
    if (config !== undefined) configUnreadableWarned.clear();
    return config !== undefined && primaryReviewEnabled(config);
  }

  /**
   * #803: the snapshot-failure fallback for a route without a capture scope.
   *
   * With the fallback On, an eligible capture failure no longer ends the turn
   * unreviewed: the window is armed on a Tools only basis, so a turn with a
   * recognized mutation call (#1210) still reaches the configured reviewer with
   * its request, retained context, and the assistant's own final claims, with
   * limited observation coverage disclosed and without exact-snapshot
   * certification. A turn without one stays unreviewed and says so at `Stop`.
   *
   * What this deliberately does NOT do:
   *  - it never lets a later prompt capture over this turn: the basis IS the
   *    window's baseline, so every later prompt of this window takes the
   *    idempotent "already armed" path instead of certifying work that began
   *    before the baseline — the same guarantee `reviewDisabledWindow` gives an
   *    unarmed window, reached by arming the basis the review will really use;
   *  - it never invents evidence: no tool event is synthesized from a reported
   *    call name, no snapshot is claimed, and the session is never latched to
   *    Tools only, so the NEXT window tries a real snapshot again;
   *  - it never re-reviews because of the failure: one settlement, one run, with
   *    the same trigger, background, and correction guards as every other turn.
   */
  function armSnapshotFallbackWindow(
    conversation: Conversation,
    config: ReviewGateConfig,
    detail: string,
  ): NativeReviewVerdict {
    armToolWindow(conversation, config, true);
    // One notice per conversation until a snapshot succeeds again, as the
    // conversation's other snapshot-failure disclosures are: the review itself
    // repeats the evidence-method warning on every turn that actually runs.
    if (conversation.captureFailureNoticed) return { action: "allow" };
    conversation.captureFailureNoticed = true;
    return { action: "allow", userMessage: boundedUserMessage([`${NATIVE_SNAPSHOT_FALLBACK_REVIEW_NOTICE} (${detail})`]) };
  }

  function armToolWindow(conversation: Conversation, config: ReviewGateConfig, fallback: boolean): void {
    const state = conversation.state;
    setReviewWindowCheckpointBaseline(state, toolReviewBaseline(deps.workspace, fallback, now().toISOString()));
    freezeReviewWindowConfig(state, config, reviewerScope());
    conversation.mark = activityCount(conversation.sessionId);
  }

  /**
   * The row's `armAgentRun`: remember what the user asked for and make sure the
   * window owns a baseline before the provider's model starts working. Arming is
   * optional work the provider never asked for, so it never blocks the prompt:
   * it returns a verdict only to warn, and a turn it cannot review is disclosed
   * as unreviewed with its window disabled (#803).
   */
  async function armConversation(
    conversation: Conversation,
    config: ReviewGateConfig,
    signal: AbortSignal,
    observationCut: NativeObservationCut,
    captureScope: NativeReviewCaptureScope | undefined,
    lostBoundary: () => boolean,
    stageCaptureWindow: (capture: NonNullable<Conversation["captureWindow"]>) => void,
    stageFallbackArm: (window: ReviewWindow, commit: () => void) => void,
    trace: NativeReviewTrace,
  ): Promise<NativeReviewVerdict | undefined> {
    const state = conversation.state;
    beginAgentRun(state);
    const window = state.reviewWindow;
    const captureWindow = captureScope !== undefined && window && conversation.captureWindow?.window !== window
      ? { window, config: { review: { evidence: effectiveReviewEvidenceSettings(config) } } }
      : conversation.captureWindow;
    // Do not freeze a new policy on the shared window until this arm finishes
    // with ownership. A previously published policy still belongs to the window.
    if (captureWindow !== undefined && captureWindow !== conversation.captureWindow) stageCaptureWindow(captureWindow);
    // Idempotent for a run that is already armed (a queued follow-up shares the
    // exchange its predecessor armed): never a second capture for one window.
    if (activeExchangeHasBaseline(state)) return undefined;
    const existing = window?.baseline;
    const structured = captureWindow !== undefined && captureWindow.window === window;
    const scoped = () => (exactCaptureScope(captureScope) || captureScope === "provisional")
      && conversation.observations.canBindPrompt(observationCut);
    const policy = structured ? primaryEvidencePolicy(captureWindow.config, state) : primaryEvidencePolicy(config);
    const capturedAt = now().toISOString();
    const disabled = conversation.reviewDisabled;
    if (signal.aborted) {
      disableWindow(conversation, "aborted");
      return { action: "allow" };
    }
    // A failed arm owns its gap until Stop; a later prompt never arms over it.
    if (structured && disabled?.window === window) return { action: "allow" };
    if (!existing && policy.toolOnly) {
      if (scoped()) {
        armToolWindow(conversation, config, policy.sessionFallback === true);
        return undefined;
      }
      disableWindow(conversation, "tools_only");
      if (structured) return { action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE };
      if (conversation.toolsOnlyNoticed) return undefined;
      conversation.toolsOnlyNoticed = true;
      return { action: "allow", userMessage: boundedUserMessage([NATIVE_TOOLS_ONLY_NOTICE]) };
    }
    // Pi's `reviewDisabledWindow` in this lane's shape: once a prompt failed to
    // arm THIS window, no later prompt captures into it — a baseline taken now
    // would certify the work that failed turn left unreviewed. Only the capture
    // is skipped: the prompt still gets the disclosure its CURRENT settings call
    // for, so a method or fallback switched since that failed arm is disclosed by
    // the rules above and by `captureFailureAnswer`, not silenced. The mark is
    // per window, and a window with no baseline closes at its `Stop`, so the next
    // window arms normally.
    if (window && disabled?.window === window) {
      return disabled.reason === "capture"
        ? captureFailureAnswer(conversation, policy)
        : { action: "allow" };
    }
    if (existing && existing.kind !== "checkpoint") {
      // Keep the existing tool basis; do not mix kinds or resample activity.
      if (window?.activeExchange && !window.activeExchange.baseline) window.activeExchange.baseline = existing;
      freezeReviewWindowConfig(state, config, reviewerScope());
      return undefined;
    }
    let captured: Awaited<ReturnType<typeof captureReviewCheckpoint>> | undefined;
    let captureRejection: { error: unknown } | undefined;
    if (!existing) {
      trace.captureStarted();
      try {
        // Raced against this request's cancellation: a capture awaiting the
        // filesystem cannot be interrupted, and the deadline must release the
        // conversation's queue rather than leave later requests behind it. A
        // late success is released, never published.
        captured = await captureOwnedCheckpoint(conversation, signal, `window-${window?.id ?? 0}-${randomUUID()}`, config.reviewCaptureTimeoutMs);
      } catch (error) {
        captureRejection = { error };
      }
      trace.captureEnded(signal.aborted ? "cancelled" : captured?.status === "ok" ? "succeeded" : "failed");
      if (lostBoundary() || signal.aborted || (typeof captureScope === "object" && !exactCaptureScope(captureScope))) {
        // Finished, but after this request was cancelled: the provider already
        // proceeded without this baseline, so publishing it (or sampling the
        // activity watermark now) would claim coverage of writes it never saw.
        // #736 R-fix (review pass 1): this answer can never carry a notice, so a
        // release that failed here is retained for the next request that can.
        if (captured?.status === "ok") await releaseUnpublishedCapture(conversation, captured.value);
        if (!lostBoundary()) disableWindow(conversation, "aborted");
        return { action: "allow" };
      }
    }
    if (captureRejection || (captured && captured.status !== "ok")) {
      const failure = captureRejection ? captureRejection.error : captured;
      const eligible = !captureRejection && captured !== undefined && isEligibleReviewCaptureFailure(captured);
      const bound = structured && scoped();
      const { detail, warning } = initialReviewCheckpointFailure(failure, policy.snapshotFailureFallback,
        exactCaptureScope(captureScope) && state.primarySnapshotFallback !== true, false);
      if (bound && window && policy.snapshotFailureFallback) {
        // Pi's initial-capture policy applies to every non-cancelled failure.
        // Publish only the tool basis, with the warning, at prompt delivery.
        stageFallbackArm(window, () => {
          armToolWindow(conversation, config, true);
          rememberReviewCheckpointFailure(window, detail);
          if (captureScope === "provisional") conversation.provisionalFallbackTurn = observationCut.turnId;
          else latchPrimarySnapshotFallback(state);
        });
        return { action: "allow", userMessage: warning };
      }
      if (window !== undefined) rememberReviewCheckpointFailure(window, detail);
      if (bound) {
        disableWindow(conversation, "capture");
        return { action: "allow", userMessage: warning };
      }
      if (eligible && !structured && policy.snapshotFailureFallback) return armSnapshotFallbackWindow(conversation, config, detail);
      disableWindow(conversation, "capture");
      if (eligible && !structured) return captureFailureAnswer(conversation, policy, detail);
      if (eligible && structured) return { action: "allow", userMessage: policy.snapshotFailureFallback
        ? boundedUserMessage([NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE, detail]) : warning };
      return { action: "allow", userMessage: boundedUserMessage([CAPTURE_FAILED_NOTICE, detail]) };
    }
    const baseline = existing ?? (captured?.status === "ok"
      ? { kind: "checkpoint" as const, descriptor: captured.value, cwd: deps.workspace, capturedAt }
      : undefined);
    if (!baseline) {
      // Defensive: every arm above either published a basis or answered. The same
      // rule as the capture failures just handled — having no baseline is a reason
      // to disable this window and say so, never a reason to block the provider.
      disableWindow(conversation, "capture");
      return { action: "allow", userMessage: boundedUserMessage([CAPTURE_FAILED_NOTICE]) };
    }
    try {
      // Focused-test seam for this publish step only (see
      // `observeBaselinePublish`): awaited ONLY when a test installed it, because an
      // absent observer must not cost this step a yield — a yield here is a window
      // in which a cancellation can land between the check above and the publish.
      if (deps.observeBaselinePublish !== undefined) await deps.observeBaselinePublish();
      if (lostBoundary() || signal.aborted || (typeof captureScope === "object" && !exactCaptureScope(captureScope))) {
        // #736 R-fix (review pass 2): the cancellation landed in that window. The
        // capture is released rather than attached — the provider already proceeded
        // without this baseline, so publishing it (or sampling the activity
        // watermark below, which this return skips) would claim coverage of writes
        // it never saw — and the window is marked so no later prompt certifies this
        // turn's work with a baseline of its own.
        if (captured?.status === "ok") await releaseUnpublishedCapture(conversation, captured.value);
        if (!lostBoundary()) disableWindow(conversation, "aborted");
        return { action: "allow" };
      }
      setReviewWindowCheckpointBaseline(state, baseline);
      freezeReviewWindowConfig(state, config, reviewerScope());
      // From this moment the coordinator, not the capture call, owns it.
      trackOwners(conversation);
    } catch (error) {
      // The descriptor never became reachable from state: release it here
      // rather than leaving the capture it pinned orphaned.
      if (captured?.status === "ok" && state.reviewWindow?.baseline !== baseline
        && state.reviewWindow?.activeExchange?.baseline !== baseline) {
        // #736 R-fix: the rethrow still answers the provider, so a release that
        // failed here is carried to that answer instead of dropped: the record
        // has no owner left, and only the user can be told. The disclosure is
        // retained on the coordinator and travels with this request's failure
        // answer, or with the next one if this request cannot be told.
        await releaseUnpublishedCapture(conversation, captured.value);
      }
      throw error;
    }
    // U6: the watermark moves only for a window's FIRST baseline. A later prompt
    // of an already-armed window reuses that baseline and must NOT resample: the
    // activity it reports since the last recorded review is still unspent, and
    // resampling here would silently consume an aborted, timed-out, or
    // no-verdict review's only qualifying call — the retry Pi still grants at its
    // next settlement.
    if (existing === undefined) conversation.mark = activityCount(conversation.sessionId);
    if (captured?.status === "ok") conversation.captureFailureNoticed = false;
    return undefined;
  }

  /**
   * The row's `agent_settled`: gate, run one review, and map its output to the
   * verdict the provider acts on. Branches, dispositions, actions and notices
   * mirror the Pi settlement path; the verdict shape is this lane's own.
   */
  async function settleConversation(
    conversation: Conversation,
    request: NativeReviewRequest,
    config: ReviewGateConfig,
    signal: AbortSignal,
    // #736 U8: the per-request holder `handleRequest` also reads when its own
    // deadline answers, so a `Stop` that reconciled and then stalled still tells
    // the user. Written here, read there; never awaited, so no reply is delayed.
    reconcile: { notice?: string },
    observationCut: NativeObservationCut,
    captureScope: NativeReviewCaptureScope | undefined,
    conflictsWithBoundary: (() => boolean) | undefined,
    recordResponse: (window: ReviewWindow, exchange: ActiveReviewExchange) => void,
    onFallback: () => void,
    onSkippedRebase: (window: ReviewWindow) => void,
    attempt: ReviewAttempt,
  ): Promise<NativeReviewVerdict> {
    const state = conversation.state;
    const window = state.reviewWindow;
    // Nothing was armed for this conversation: the provider may continue.
    if (!window?.baseline) {
      // A window that exists but never got a baseline — configured Tools only,
      // an eligible snapshot failure, or a prompt arm the hang-up or the
      // request's deadline ended first — can never be reviewed, so it closes
      // quietly here exactly as Pi's settlement closes a window with no baseline.
      // Leaving it open would let a later prompt pile into it: that prompt's own
      // request would arrive behind the stale first one the reviewer was told to
      // check, and the window's review-disabled mark would keep it unarmed. The
      // next prompt opens a fresh window and arms it normally.
      attempt.trace.note("skipped", "not-ready");
      if (window) await retireWindow(conversation);
      return { action: "allow" };
    }

    // #736 U8: reviewer selection is separate from evidence changes. Each request reads fresh
    // settings, so an open window picks up a Review-settings reviewer change at
    // its next `Stop` instead of staying frozen on a selection the user has since
    // fixed. Pi's own reconcile is reused verbatim: it replaces the window's
    // frozen config OBJECT without mutating it, so the evidence-affecting frozen
    // settings (snapshot and patch limits, timeouts), every captured baseline,
    // evidence event, and completed history entry survive, and a review that
    // already started under the previous object keeps its own reviewers. The
    // reconciled object is what the run below uses.
    // This runs BEFORE the background gate on purpose: a `Stop` deferred by
    // running background work, or blocked because that state could not be
    // verified, still notifies the user, so it reports the settings it just picked
    // up too — and still launches no reviewer, which the gate below keeps.
    // The digest pair decides only whether the user is told, because Pi calls
    // this from a settings-save event and this lane calls it at every `Stop`: a
    // `Stop` whose selection is unchanged stays silent. Compare frozen configs
    // because the live config has not had the reviewer scope applied.
    const frozenSelectionDigest = window.reviewConfig === undefined
      ? undefined
      : reviewerSelectionDigest(window.reviewConfig);
    reconcileWindowReviewerSelection(window, config, reviewerScope());
    const reconcileNotice = window.reviewConfig !== undefined
      && reviewerSelectionDigest(window.reviewConfig) !== frozenSelectionDigest
      ? reconcileNoticeText(resolveReviewers(config, reviewerScope()).reviewers.length)
      : undefined;
    // Reachable from this request's deadline reply, which may answer while this
    // settlement is still held by a stage an abort cannot interrupt.
    if (reconcileNotice !== undefined) {
      reconcile.notice = reconcileNotice;
      // #736 R-fix: the window's selection is swapped NOW, so no later `Stop`
      // computes this notice again. If this verdict cannot carry it — the
      // quieter rule that keeps a quiet allow quiet — it stays pending on the
      // window, and the next `Stop` that notifies or reviews says it once.
      conversation.pendingReconcileNotice = { window, notice: reconcileNotice };
    }

    // #736 U21: this lane's tool-activity fact, from the tool calls the row
    // reported itself. #754: any reported call since the last recorded review
    // is activity; it is a prerequisite, never a write finding, so the shared
    // run still needs a delta or a positive observation before it reviews. A
    // workspace change alone (runtime, an external writer, or a background
    // task) never starts one, which is Pi's #461 rule. Zero reported activity
    // is not qualifying either — the mark starts at zero — so a conversation
    // that never reported a call is never reviewed, whatever its workspace
    // looks like.
    //
    // #736 U3: the fact never short-circuits the settlement. Like Pi, this lane
    // always reaches `runReview` with `requireNewToolActivity` and hands it the
    // fact, so the no-review outcome completes the exchange and decides the
    // window's fate instead of an early return leaving both open.
    const qualifying = activityCount(conversation.sessionId) > conversation.mark;
    const captureConfig = conversation.captureWindow?.window === window ? conversation.captureWindow.config : undefined;
    const structured = captureScope !== undefined || captureConfig !== undefined;
    const scopeLost = (): boolean => conflictsWithBoundary?.() === true
      || (typeof captureScope === "object" && !exactCaptureScope(captureScope));
    const unowned = (): NativeReviewVerdict => {
      attempt.trace.note("unavailable", "ownership");
      return { action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE };
    };
    if (scopeLost()) return unowned();
    const matched = exactCaptureScope(captureScope) && conversation.observations.matchesStop(observationCut, window);
    // #1210: a recognized mutation call is this lane's own proof that a tool ran,
    // even if its result or its separate post-tool activity note never arrived.
    // A route with no capture scope can still observe one under its own prompt
    // and Stop identity; it conveys that for the window's first assessment only,
    // and never for configured Tools only, which that route does not support.
    const unscopedInitial = !structured && window.reviewHistory.length === 0
      && !effectiveReviewEvidenceSettings(config).primaryToolOnly;
    const mutationAttempt = (matched || unscopedInitial)
      && conversation.observations.hasMutationAttempt(observationCut, window);
    if (conversation.provisionalFallbackTurn !== undefined
      && (!matched || observationCut.turnId !== conversation.provisionalFallbackTurn)) {
      // Only a proved different root turn settles this provisional window as
      // unreviewed. An unproved Stop cannot spend the matching Stop's retry.
      if (exactCaptureScope(captureScope) && observationCut.turnId !== conversation.provisionalFallbackTurn) await retireWindow(conversation);
      return unowned();
    }
    // #1211: an interrupted turn's write is owed to a matched Stop. A Stop that
    // cannot own it may still review a workspace change on its own, but it never
    // completes the exchange without a review: that would drop the call.
    const unownedMutation = structured && !matched && conversation.observations.holdsPendingMutation(window);
    if (unownedMutation && (window.baseline.kind === "tool" || !qualifying)) return unowned();
    /**
     * #803: whether THIS request's own writer census positively reported `idle`.
     * Only a census that ran and answered idle proves nothing this row started is
     * still landing, and that proof is what every observation fact below is
     * allowed to rest on: a census that never ran (no reported activity, no
     * recognized mutation call, and no owed assessment), that deferred, that could not be verified, that
     * never answered, or that lost to a cancellation establishes nothing.
     */
    let writerCensusIdle = false;
    /** #1214: absent for a turn that owes no assessment, which reads only its subtasks. */
    let readiness: ReviewReadinessController | undefined;
    // #1211: an assessment that became due but was never recorded (a cancelled
    // reviewer, an undelivered verdict) is still owed, whatever this turn did.
    const reviewPending = hasPendingReviewActivity(window);
    // #1209: a retained landing is reviewable work of its own, without a tool call.
    const landedWork = window.reviewHistory.length === 0
      && [window.activeExchange, ...window.exchanges].some(exchange => exchange?.landedWork);
    if (qualifying || mutationAttempt || reviewPending || landedWork) {
      // Background gate: reviewing a workspace this row is still changing would
      // certify a state that is not finished. The controller races the injected
      // census against this request's cancellation, so a host that never answers
      // cannot hold this conversation's serialized chain or dispose. It lives for
      // this one assessment: once work invalidates it, only a later `Stop` may
      // review.
      if (signal.aborted) return { action: "allow" };
      readiness = new ReviewReadinessController(() => attempt.trace.observeBackground(deps.backgroundState(request)), signal);
      const ready = await readiness.check();
      // A census that never answered is not a verified idle state, and nothing
      // this turn produced has been reviewed: allow, and review no workspace.
      if (signal.aborted) return { action: "allow" };
      if (scopeLost()) return unowned();
      if (!ready) {
        attempt.trace.defer();
        return { action: "allow", userMessage: boundedUserMessage([readiness.notice(NATIVE_BACKGROUND_RESUME_GUIDANCE)]) };
      }
      // Only this line proves it: `idle` is a positive observation that nothing
      // this row owns is in flight, and every earlier return above left the flag
      // false on purpose.
      writerCensusIdle = true;
    } else if (deps.subtaskState !== undefined) {
      // #1209: closing this window now would move the baseline past a landing
      // still to come, and nothing would ever review it. Other background work
      // does not hold a turn that owes no assessment, and an idle answer here
      // covers subtasks only, so it never sets `writerCensusIdle`.
      if (signal.aborted) return { action: "allow" };
      const subtasks = new ReviewReadinessController(() => attempt.trace.observeBackground(deps.subtaskState!(request)), signal);
      const settled = await subtasks.check();
      if (signal.aborted) return { action: "allow" };
      if (scopeLost()) return unowned();
      if (!settled) {
        attempt.trace.defer();
        return { action: "allow", userMessage: boundedUserMessage([subtasks.notice(NATIVE_BACKGROUND_RESUME_GUIDANCE)]) };
      }
    }

    // The window's frozen selection, now reconciled above, and frozen here on
    // the first `Stop` of a window that somehow reaches settlement unfrozen.
    const reviewConfig = window.reviewConfig ?? freezeReviewWindowConfig(state, config, reviewerScope());
    // The shared run evaluates the latch and its warning using a private session
    // fact. Commit it only once this request can deliver its outcome. A retained
    // checkpoint still has to verify on retry, even if an earlier no-review
    // settlement latched the session for subsequent windows.
    const session: PrimaryEvidenceSession = { primarySnapshotFallback: state.primarySnapshotFallback };
    const evidencePolicy = !structured ? primaryEvidencePolicy(config)
      : window.baseline.kind === "tool" ? primaryEvidencePolicy(window.baseline.fallback ? captureConfig ?? config : config, session)
      : {
        ...primaryEvidencePolicy(captureConfig ?? config),
        // Keep the armed method and basis; a new checkpoint failure is decided
        // by this Stop's fallback setting, not by the prompt's setting.
        ...(window.baseline.kind === "checkpoint"
          ? { snapshotFailureFallback: effectiveReviewEvidenceSettings(config).snapshotFailureFallback } : {}),
        ...(matched ? { session } : {}),
      };
    const stageFallbackLatch = (): void => {
      if (structured && matched && !signal.aborted && !scopeLost() && session.primarySnapshotFallback) onFallback();
    };
    const qualifyingObservation = matched && writerCensusIdle && conversation.observations.hasReviewablePair(observationCut, window);
    // #316 under #754: the special post-pass fact, from this exchange's
    // admitted observations only — a recognized write whose outcome is unknown,
    // a real change, or an observed outside write. A proved no-op, a read, an
    // unknown command, a status-only edge, missing evidence, and any workspace
    // drift never set it. The shared run consults it only after a passing
    // review; it never captures anything new.
    const qualifyingPassObservation = matched && writerCensusIdle
      && conversation.observations.hasQualifyingPassWrite(observationCut, window);

    // runReview forwards evidence-method warnings through `notify`; for a
    // native row the verdict's userMessage is the only user channel.
    const notices: string[] = [];
    // Without proved capture support, preserve the existing snapshot and
    // context-only paths. Structured lanes admit exact, independently settled
    // observations; the shared run additionally gates its Tools methods on a pair.
    const active = window.activeExchange;
    const lastReview = window.reviewHistory.at(-1);
    const lastExchange = window.exchanges.at(-1);
    const responseBasis = active ?? lastExchange;
    const samePassResponse = lastReview?.verdict === "pass"
      && responseBasis?.causedByReviewSequence === lastReview.sequence
      && responseBasis.causedByReviewVerdict === "pass" && responseBasis.reviewResponseMode === "observation"
      && (active ? window.requestHistory.length === active.requestHistoryStart : lastExchange?.userRequests.length === 0);
    // Keep the interrupted response separate from activity on the new prompt.
    const interruptedPassResponse = matched && active !== undefined && lastReview?.verdict === "pass"
      && active.causedByReviewSequence === lastReview.sequence && active.reviewResponseMode === "observation"
      && conversation.interruptedResponse?.exchange === active;
    const correctionAttemptCount = getCorrectionAttemptCount(window);
    const validatingCorrection = hasUnresolvedReview(window) || correctionAttemptCount > 0;
    const queuedCheckpointFailure = reviewCheckpointFailureFor(window);
    const initialFallback = lastReview === undefined && (window.baseline.kind !== "tool" || queuedCheckpointFailure !== undefined);
    const snapshotOnly = window.baseline.kind === "checkpoint" && !evidencePolicy.snapshotFailureFallback;
    const includeObservations = writerCensusIdle && (structured ? matched : !evidencePolicy.toolOnly
      && (snapshotOnly || (active?.reviewResponseMode === "observation" ? samePassResponse
        : active?.reviewResponseMode !== "deferred"
          && (samePassResponse || initialFallback || validatingCorrection))));
    // Snapshot the ledger before settlement: `runReview` retires the active
    // exchange as it completes, and the reviewed after-baseline that exchange
    // carried is exactly the owned descriptor that would otherwise vanish from
    // state's reach mid-settlement and leak.
    trackOwners(conversation);
    // Sampled BEFORE the reviewer runs, because the checkpoint it reviews is
    // captured at invocation: a write reported while the reviewer is running is
    // not in that checkpoint and must still earn the next Stop a review. The
    // sample is committed only once a transmission is proven deliverable;
    // advancing it earlier would let an abort that lands during rendering
    // consume the only qualifying activity, exactly the failure a cancellation
    // must not cause.
    const settledActivity = activityCount(conversation.sessionId);
    let releasePreparedObservations: (() => void) | undefined;
    try {
      state.reviewInProgress = true;
      let output: ReviewRunOutput;
      // #1216: the shared run throws when it no longer owns the window. That is
      // the cancellation's own consequence, not a second, genuine failure.
      let ownershipDenied = false;
      // #736 U14: whether THIS run acquired a real after-checkpoint, recorded
      // locally and applied in the `finally` below. The reset belongs to a
      // successful CAPTURE, not to a completed review: a run that compared the
      // workspace and then lost its reviewer to the deadline or an abort still
      // proved the snapshot works again, and a later eligible failure must not
      // be silenced by a warning this conversation already spent. It is a local
      // fact rather than a direct write because the checkpoint settlement can be
      // detached: a capture that finishes after this request was cancelled must
      // not reach back and change conversation state. Nothing else moves — no
      // verdict, no activity mark, no published baseline.
      let capturedCheckpoint = false;
      releasePreparedObservations = conversation.observations.prepare(observationCut, window, includeObservations);
      // The shared correction bundle still renders task-origin events when
      // this exchange completes, even if cumulative events are hidden from
      // the eligibility checks. Describe those historical display paths too.
      const originContext = active && validatingCorrection ? window.exchanges[0]?.evidenceEvents : undefined;
      const evidence = includeObservations ? window.evidence : {
        ...window.evidence,
        events: [],
        toolObservationRevision: originContext?.filter((event) => event.candidatePaths.length > 0).length ?? 0,
      };
      const hasDisplayEvents = evidence.events.length > 0 || (originContext?.length ?? 0) > 0;
      // Scoped facts only: the shared run decides what each one makes eligible.
      const nativeToolEvidence = {
        // Past the idle writer gate above, which an attempt always reaches.
        mutationAttempt,
        qualifyingObservation, qualifyingPassObservation,
        ...(interruptedPassResponse ? { interruptedPassResponse: true as const,
          subsequentActivity: conversation.interruptedResponse!.activity !== settledActivity } : {}),
      };
      const reviewInput: ReviewRunInput = {
        observation: attempt.trace.observation(),
        evidencePolicy,
        // An unscoped route's later responses keep their existing checks: handing
        // them this record would demand a pair that route cannot prove.
        ...(structured || mutationAttempt ? { nativeToolEvidence } : {}),
        cwd: deps.workspace,
        checkpointScope: conversation.scope,
        request: `${hasDisplayEvents ? NATIVE_BOUNDED_TOOL_EVIDENCE_NOTE : NATIVE_TOOL_EVIDENCE_NOTE}\n\n${buildRequestContext(state, window, { priorFeedback: "latest" })}`,
        before: window.baseline,
        config: reviewConfig,
        evidence,
        correctionAttemptCount,
        window,
        signal,
        ...(readiness === undefined ? {} : { readiness }),
        // Ownership also makes the shared run stage the exchange, which an
        // unowned mutation needs so that no outcome short of a review commits it.
        preserveUnmatchedExchange: unownedMutation,
        ...(typeof captureScope !== "object" && conflictsWithBoundary === undefined && !unownedMutation ? {} : {
          ownsReviewWindow: () => {
            const owns = !signal.aborted && !scopeLost() && state.reviewWindow === window;
            if (!owns) ownershipDenied = true;
            return owns;
          },
        }),
        ...(deps.admittedPiCommand === undefined ? {} : { admittedPiCommand: deps.admittedPiCommand }),
        onBaselineVerification: deps.observeBaselineVerification,
        // `runReview` reaches this only once the after-checkpoint is captured,
        // before comparing it; a capture that landed after the abort proves
        // nothing (see above), and the injected observer still runs unchanged.
        onCheckpointComparison: () => {
          if (!signal.aborted) capturedCheckpoint = true;
          return deps.observeCheckpointComparison?.();
        },
        // This lane is the caller that can afford an interrupted checkpoint
        // settlement: the race releases the conversation's queue, and the late
        // settlement's after-checkpoint is released rather than published. The
        // cleanup is tracked here so dispose still waits for it — nothing this
        // row captured can outlive the coordinator.
        onDetachedCheckpointSettlement(cleanup: Promise<void>): void {
          pendingReleases.add(cleanup);
          const forget = (): void => { pendingReleases.delete(cleanup); };
          void cleanup.then(forget, forget);
        },
        // #736: the separate name/flag activity gate remains authoritative.
        requireNewToolActivity: true,
        qualifyingToolActivity: qualifying,
        reportedActivity: settledActivity,
        // #1211: only this row's own matched boundary may retry an owed assessment.
        pendingReviewActivity: reviewPending && writerCensusIdle && (!structured || matched),
        // #803: the arm-time capture failure this window recorded. The shared
        // settlement settles it before its ordinary Tools only branch — fallback On
        // makes this window's assessment the typed fallback it is, fallback Off runs
        // no reviewer and captures no substitute — so a turn whose snapshot failed at
        // its prompt is still recognized as a snapshot-failure assessment at its
        // `Stop`.
        // Absent whenever this window's capture succeeded or was never attempted.
        ...(queuedCheckpointFailure === undefined ? {} : { queuedCheckpointFailure }),
        // #736 U15: `runReview`'s review-START progress line is dropped here
        // (see `REVIEW_START_PROGRESS_PREFIXES`); everything else it notifies —
        // the evidence-method warnings — still travels with the verdict, which
        // is this row's only user channel.
        // #803: a failed ephemeral checkpoint release is the exception. It is a
        // CLEANUP fact, not this turn's review disclosure, and the run that emits
        // it can be DETACHED — cancelled after it acquired the after-checkpoint,
        // warning after this settlement already answered, or finishing just before
        // the cancellation return that discards `notices`. So that line goes to the
        // coordinator's pending cleanup channel, which any later deliverable answer
        // carries, instead of the local notices a cancellation drops. It stays a
        // distinct cleanup warning, never folded into a fallback or evidence notice.
        notify: (message) => {
          if (isReviewStartProgress(message)) return;
          if (message.startsWith(EPHEMERAL_CHECKPOINT_RELEASE_WARNING_PREFIX)) {
            recordCleanupNotice(noticeText(message));
            return;
          }
          if (notices.length < 4) notices.push(message);
        },
      };
      try {
        output = await runReview(reviewInput);
        attempt.trace.runEnded(output);
      } catch (error) {
        // A capture failure that still REACHES this lane is one the shared run
        // did not settle: its own typed evidence failures become the fallback or
        // the handled `snapshot_evidence_unavailable` stop below. Either way the
        // window, its baseline, its exchange, and the activity watermark stay put,
        // so the next `Stop` retries even with no new tool call (U6/A4).
        const genuine = error instanceof ReviewEvidenceCaptureFailure
          || (!isProvenCancellation(signal, error) && !ownershipDenied);
        if (genuine) {
          attempt.failure = automaticReviewFailureNotice({
            kind: "failure", phase: "review", error, snapshotFailureFallback: evidencePolicy.snapshotFailureFallback,
          });
        }
        // The row hung up, its turn ended, or dispose ran. The reply is composed
        // in `finish`, which keeps a genuine failure that raced it (#1216).
        if (signal.aborted) return { action: "allow" };
        if (scopeLost()) return unowned();
        return {
          action: "allow",
          userMessage: boundedUserMessage([
            attempt.failure ?? automaticReviewFailureNotice({ kind: "failure", phase: "review", error }),
            ...(error instanceof ReviewEvidenceCaptureFailure ? [] : notices),
          ]),
        };
      } finally {
        if (capturedCheckpoint) conversation.captureFailureNoticed = false;
        state.reviewInProgress = false;
      }

      // Focused-test seam only (see `reviewOutputForTests`); production omits it
      // and maps the run the reviewer actually produced.
      if (deps.reviewOutputForTests !== undefined) output = deps.reviewOutputForTests(output);

      // Cancellation first, and it does NOT consume this turn's activity: the
      // same unreviewed change has to earn a review on the next Stop, so the
      // watermark stays where it was and the baseline survives.
      if (signal.aborted || scopeLost() || output.result?.error === "aborted") {
        // An after-checkpoint this run handed off was never recorded as
        // reviewed; nothing else can reach it, so it is released, not kept.
        if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
        if (signal.aborted || scopeLost()) return { action: "allow" };
        // #1216: aborted, but not by this request. Nothing proves who ended it.
        return { action: "allow", userMessage: boundedUserMessage([
          automaticReviewFailureNotice({ kind: "interrupted", phase: "review" }), ...notices,
        ]) };
      }

      const backgroundNotice = (): string | undefined => readiness?.notice(NATIVE_BACKGROUND_RESUME_GUIDANCE);
      // #1214: background work invalidated this assessment inside the shared run,
      // which reports no change state and no verdict. Nothing is recorded,
      // retired, latched, or spent, so a later `Stop` still owes this review.
      if (output.noReviewReason === "background_deferred") {
        return { action: "allow", userMessage: boundedUserMessage([backgroundNotice(), ...notices]) };
      }

      // Also recognize successful snapshot evidence from a non-checkpoint basis,
      // which reports no checkpoint comparison to observe.
      if (output.evidenceMethod === "snapshot") conversation.captureFailureNoticed = false;
      // #803: `snapshot_evidence_unavailable` is the shared settlement's handled
      // "snapshot evidence is unavailable and no fallback review ran" stop, and a
      // native row must never read it as a completed review of nothing. The shared
      // core reports it with `changed: true` precisely because no change state was
      // established, so it is recognized by its own reason before any change-state
      // branch can read it. Nothing was reviewed, so the window, its baseline, and
      // its unspent activity stay exactly where they are.
      //
      const evidenceUnavailable = output.noReviewReason === "snapshot_evidence_unavailable";
      // A proved Git-loss settlement says the same thing in its typed cause and
      // in its coverage notice. This lane's one user channel states it ONCE.
      const gitLoss = output.evidenceFailure?.operation === "baseline_verification"
        && output.evidenceFailure.reason === "git_metadata_lost";
      // A review that ran, or an outcome that turned one away, says what it could
      // not see: `runReview` puts the truthful "no structured tool observations
      // were collected…" line in `evidenceCoverageNotice`, which for a Pi session
      // reaches the reviewer and the bundle; a native row's only user channel is
      // this verdict. A quiet no-review outcome gains nothing, so an untouched
      // quiet turn stays quiet.
      if (output.evidenceCoverageNotice !== undefined && output.changed) {
        if (gitLoss && !evidenceUnavailable) {
          const warning = `WARNING: Tools only (snapshot-failure fallback). ${output.evidenceCoverageNotice}`;
          const duplicate = notices.findIndex((notice) => notice.startsWith("WARNING: Review evidence method:")
            && notice.includes("(baseline_verification: git_metadata_lost)"));
          if (duplicate === -1) notices.push(warning);
          else notices[duplicate] = warning;
        } else {
          notices.push(output.evidenceCoverageNotice);
        }
      }

      // #803: the handled evidence stop, mapped before any change-state branch can
      // read it. No reviewer ran and no change state exists, so nothing is
      // transmitted, no window is retired, and this turn's activity stays unspent:
      // a later `Stop` of this same window still owes the change a review. The
      // shared run already notified its own warning (kept above), so the native
      // line adds only what only this lane knows — that this row's retry boundary
      // is a later `Stop`, not a prompt recapture — together with the bounded
      // operation/reason cause the shared settlement recorded. It is said on EVERY
      // such `Stop`: the once-per-conversation behavior belongs to arming, where
      // only the future can be described, and never to a completed turn this row
      // failed to review.
      if (evidenceUnavailable) {
        // A failed prospective capture with fallback Off skips one assessment.
        // Consume only its diagnostic at delivery, not the pending tool work.
        // #1209: so does a failed advance after a landing. Its window still has
        // the checkpoint from before the work, so a later Stop can compare it.
        if (output.queuedCheckpointFailureHandled
          && (window.baseline.kind === "checkpoint" || (window.baseline.kind === "tool" && !window.baseline.fallback))
          && !evidencePolicy.toolOnly && (!structured || matched)) onSkippedRebase(window);
        if (structured) return { action: "allow", userMessage: boundedUserMessage([
          ...notices, "This turn stays pending for a later Stop.",
        ]) };
        const warned = gitLoss && output.evidenceCoverageNotice !== undefined
          // The settlement already named the bounded cause; repeating it as a
          // separate diagnostic line would only say it twice. What only this
          // lane knows is the retry boundary.
          ? boundedUserMessage([output.evidenceCoverageNotice, "This turn stays pending for a later Stop.", ...notices])
          : boundedUserMessage([
          evidencePolicy.snapshotFailureFallback ? NATIVE_EVIDENCE_STOP_NOTICE : NATIVE_EVIDENCE_STOP_OFF_NOTICE,
          evidenceFailureDetail(output.evidenceFailure),
          ...notices,
        ]);
        return warned === undefined ? { action: "allow" } : { action: "allow", userMessage: warned };
      }
      // The shared run found this turn eligible but no configured reviewer can
      // run. It left the exchange uncommitted, so nothing is recorded, retired,
      // latched, or spent here: the window, its evidence, and this turn's
      // activity stay pending for a later `Stop` that has a reviewer.
      if (output.noReviewReason === "reviewer_unavailable") {
        return { action: "allow", userMessage: boundedUserMessage([NO_REVIEWER_NOTICE, ...notices]) };
      }
      let backgroundDeferred = false;
      /**
       * Render, make deliverable, and only then record one transmission. The
       * inline limit and the control-character rule are enforced on the
       * reviewer's own text BEFORE its feedback counts as delivered: arming a
       * response exchange for a correction the provider could not carry would
       * make the next turn look like an answered correction that never happened.
       */
      const transmit = async (
        disposition: "sent_for_correction" | "sent_for_observation" | "sent_at_cap" | "sent_review_error",
        action: ReviewTransmissionAction,
      ): Promise<string | undefined> => {
        let rendered: string;
        try {
          rendered = await renderReviewTransmissionMessage({ output, action });
          // Retire the previous exchange's detached checkpoint HERE, before the
          // last cancellation check: this releases files, so it is the other
          // place a cancel can land. Nothing is committed after a check that
          // passed.
          await retireUnreachableOwners(conversation);
        } catch (error) {
          // Nothing was recorded, so the after descriptor this run handed off
          // is still ours; once state reaches it, retain instead of deleting.
          if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
          throw error;
        }
        // #1214: the last await before the commit. Rendering yields, so work that
        // started since the shared run's own check makes this verdict stale.
        const stillReady = readiness === undefined || await readiness.check();
        if (signal.aborted || scopeLost()) {
          attempt.trace.note("unavailable", "ownership");
          if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
          return undefined;
        }
        if (!stillReady) {
          // The run already completed its exchange, so the assessment must still
          // be marked due there: with no verdict recorded, that mark is what makes
          // the next matched `Stop` retry it without any new tool call.
          if (output.settledExchange && !hasPendingReviewActivity(window)) {
            output.settledExchange.reviewDueAtHistoryLength = window.reviewHistory.length;
          }
          backgroundDeferred = true;
          attempt.trace.defer();
          if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
          return undefined;
        }
        const message = noticeText(rendered);
        const reason = Buffer.byteLength(message) <= MAX_NATIVE_REVIEW_REASON_BYTES ? message : overflowReason(output.invocationDir, action);
        // #803: the shared core STAGES a replacement Tools-only basis for a
        // fallback that had to discard an unverifiable checkpoint basis, precisely
        // so this boundary is the moment it becomes visible. Committing it earlier
        // let a delivery cancelled after rendering hand the retry an ordinary
        // Tools-only baseline, which then captures a post-edit checkpoint and
        // closes the interval as `no_initial_changes` over work nobody was ever
        // told about. It is committed with the recorded transmission — and, because
        // the same-kind baseline invariant is asserted while that pass is recorded,
        // immediately BEFORE it, with no await between the last cancellation check
        // and the commit. The superseded descriptor stays in the ownership ledger
        // and is retired there, not forgotten here.
        if (output.evidenceMethod === "tool-only-fallback" && output.reviewedBaseline?.kind === "tool"
          && window.baseline?.kind === "checkpoint") {
          const superseded = window.baseline;
          window.baseline = output.reviewedBaseline;
          // The record the delivered verdict just replaced is still this lane's to
          // release, so it stays on the ledger — but not as work this settlement
          // awaits after its verdict (see `OwnedDescriptor.supersededByCommittedFallback`).
          const identity = reviewCheckpointDescriptorIdentity(superseded.cwd, superseded.descriptor);
          const owner = conversation.owners.get(identity)
            ?? { cwd: superseded.cwd, descriptor: superseded.descriptor };
          owner.supersededByCommittedFallback = true;
          conversation.owners.set(identity, owner);
        }
        recordReviewTransmissionPass({ state, output, source: "automatic", disposition });
        attempt.input?.close();
        attempt.recorded = true;
        if (conversation.storage && window.activeExchange) {
          // Only the latest response exchange can own a Stop. A newer verdict
          // supersedes its predecessor, not an ever-growing archive of messages.
          const undisclosed = state.pendingModelDeliveries.find(d => d.status === "uncertain");
          state.pendingModelDeliveries.length = 0;
          attempt.delivery = queueModelDelivery(state, {
            kind: "review_transmission", channel: "stop_hook", action, message,
            hookTurn: matched ? observationCut.turnId : undefined,
            reviewContext: { windowId: window.id, exchangeSequence: window.activeExchange.sequence },
          });
          if (undisclosed) state.pendingModelDeliveries.push(undisclosed);
        }
        if ((structured ? matched : !evidencePolicy.toolOnly) && window.activeExchange?.baseline) recordResponse(window, window.activeExchange);
        stageFallbackLatch();
        // #803: this is the lane's commit boundary, and the only place its
        // watermark advances — so it is also where the window's queued
        // capture-failure record is consumed. A reviewer returning is NOT the
        // commit boundary: rendering or checkpoint retirement can still fail, and
        // the last cancellation check can still land here, and either way no
        // verdict was recorded and no activity was spent. Clearing earlier would
        // let the retry of that undelivered review forget that its interval had no
        // pre-work snapshot, so once capture recovered it could establish a
        // post-edit basis, answer `no_initial_changes`, and retire the window over
        // work nobody was ever told about. A window that closes without a review
        // needs no explicit clear: the record is keyed by the window object in a
        // WeakMap, so a closed window's record goes with it.
        if (output.queuedCheckpointFailureHandled) clearReviewCheckpointFailure(window);
        // U6: this is the ONLY place the watermark advances — a verdict is now
        // recorded in `window.reviewHistory`, so this turn's activity is spent.
        // Every path that records no verdict leaves `mark` where it is.
        conversation.mark = settledActivity;
        // The exchange now owns the reviewed after-baseline; ledger it now so a
        // later settlement can retire it.
        trackOwners(conversation);
        return reason;
      };

      // Nothing to review (unchanged response turn, no initial change). The
      // evidence-method warnings runReview just collected must still reach the
      // user — losing review coverage is exactly what they disclose — and a
      // completed window must not survive its own review: a later prompt in a
      // window that still carried the old baseline, request history, frozen
      // configuration, and correction count could re-review an already-passed
      // delta or answer a request nobody made. Deferred or otherwise unresolved
      // windows are the exception, and stay open, as do the #736 outcomes below
      // that disclose work nobody has reviewed. (#803's handled evidence stop
      // returned above, so it never reaches this change-state mapping at all.)
      if (!output.changed) {
        // The no-review outcomes map as Pi maps them: `no_new_tool_activity`
        // and a deferred response keep the window, its baseline and its
        // evidence open for a later qualifying turn, while `no_initial_changes`
        // and a pass's `no_new_reviewable_activity` complete the review and
        // close it, so a later prompt never inherits an accepted baseline, the
        // spent request history, or a spent correction budget — with the one
        // exception Pi applies and this now matches: a response exchange that
        // carries a delta or fresh reviewable observations stays open.
        // Qualifying activity reported after the reviewed checkpoint was frozen
        // is work nobody has reviewed, so that window survives too.
        //
        // Both notices are read from the window BEFORE any retire: closing the
        // window is what clears the exchange whose delta decides them, and both
        // travel as a `userMessage` on an allow — a native `userMessage` is the
        // user's channel alone, and neither outcome is ever a `block` reason
        // that would put a user notice in front of the model.
        const unresolvedFeedback = output.noReviewReason === "no_new_tool_activity" && hasUnresolvedReview(window);
        const pass = output.noReviewReason === "no_new_reviewable_activity" ? window.reviewHistory.at(-1) : undefined;
        // A preserved exchange (#1211) was not completed: the last one listed is an earlier turn's.
        const passExchange = output.noReviewReason === "no_new_reviewable_activity" && !unownedMutation
          ? window.exchanges.at(-1) : undefined;
        // The exchange delta is the post-pass comparison, never the window's
        // cumulative workspace diff: an unchanged confirmation is not itself a
        // new safety problem, so it stays quiet.
        const unattributedChanges = pass !== undefined
          && passExchange !== undefined
          && (passExchange.workspaceChanges.length > 0 || passExchange.sideEffectChanges.length > 0);
        // Like Pi, retain fresh reviewable observations as a pending gap even
        // when an incomplete pair cannot authorize another Tools-only reviewer.
        const passExchangeIsUnchanged = passExchange !== undefined
          && passExchange.workspaceChanges.length === 0
          && passExchange.sideEffectChanges.length === 0
          && !(structured && matched && passExchange.evidenceEvents.some(isReviewableToolObservation));
        const newerActivity = activityTracked && activityCount(conversation.sessionId) > settledActivity;
        const unresolved = output.noReviewReason === "unchanged_deferred_response"
          || output.noReviewReason === "no_new_tool_activity"
          || newerActivity
          || unownedMutation
          || hasPendingReviewActivity(window)
          || hasUnresolvedReview(window);
        const keepWindow = unresolved
          || (output.noReviewReason === "no_new_reviewable_activity" && !passExchangeIsUnchanged);
        if (!keepWindow) await retireWindow(conversation);
        // Retiring a window releases files and yields, so this path re-checks
        // cancellation before it commits anything either.
        if (signal.aborted) return { action: "allow" };
        if (scopeLost()) return unowned();
        stageFallbackLatch();
        // U6: no verdict was recorded here — a no-review outcome is not a review —
        // so the watermark stays where it is, as in Pi, where the activity gate
        // still measures from the window's last recorded review. The activity
        // this turn reported therefore still earns a later `Stop` a review, and
        // a window that closed above is re-watermarked by its successor's first
        // baseline.
        const warned = boundedUserMessage([
          ...(unresolvedFeedback ? [NATIVE_UNRESOLVED_FEEDBACK_NOTICE] : []),
          ...(pass !== undefined && unattributedChanges ? [unattributedChangesNotice(pass.sequence)] : []),
          // #754: a Tools-only turn of reads or unclassified tools alone stays
          // quiet; only a positive finding it could not review, or loss of
          // unknown identity, is disclosed as an unreviewed turn. A route with
          // no capture scope can never tell which it was (#1210), so its
          // snapshot-failure turn says so too.
          ...(writerCensusIdle && !qualifyingObservation
            && (structured ? output.evidenceMethod !== "snapshot" : output.evidenceMethod === "tool-only-fallback")
            && (!matched || conversation.observations.hasUnreviewedRisk(observationCut, window))
            || unownedMutation
            ? [matched ? NATIVE_TOOL_OBSERVATIONS_UNAVAILABLE_NOTICE : NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE] : []),
          ...notices,
        ]);
        return warned === undefined ? { action: "allow" } : { action: "allow", userMessage: warned };
      }

      const notice = (base: string): string | undefined => boundedUserMessage([base, ...notices]);
      /** A transmission that could not be delivered re-arms nothing; continue. */
      const hungUp = (): NativeReviewVerdict => backgroundDeferred
        ? { action: "allow", userMessage: boundedUserMessage([backgroundNotice(), ...notices]) }
        : { action: "allow" };

      if (output.result?.verdict === "pass") {
        const transmission = await transmit("sent_for_observation", "passed");
        if (transmission === undefined) return hungUp();
        return {
          action: "block",
          reason: transmission,
          userMessage: notice(`review gate: ${output.result.error === "partial_reviewer_error" ? "passed with reviewer warnings" : "passed"} (${formatTokenUsage(output.result.usage)})${!gitLoss && output.evidenceMethod && output.evidenceMethod !== "snapshot" ? ` — ${evidenceMethodNotice(output.evidenceMethod)}` : ""}`),
        };
      }

      if (output.result?.verdict === "needs_changes") {
        // A scoped write is new correction evidence even when only a child
        // acted and the root activity counter did not move. The cap still applies.
        if (!mutationAttempt && isRepeatedNoProgressFeedback({
          previous: window.lastCorrectionFeedback,
          result: output.result,
          changes: output.changes,
          evidenceEventCount: progressCount(conversation.sessionId),
        })) {
          const transmission = await transmit("sent_at_cap", "deferred");
          if (transmission === undefined) return hungUp();
          return {
            action: "block",
            reason: transmission,
            userMessage: notice([
              `review gate: repeated changes requested with no new correction evidence (${formatTokenUsage(output.result.usage)})`,
              "Reviewer feedback matched the previous blocking feedback, and the correction turn produced no new correction evidence or file-change fingerprint.",
              "Stopping automatic correction to avoid a loop.",
              NATIVE_CONTINUATION_GUIDANCE,
            ].join("\n")),
          };
        }

        // Charge the recorded verdict once, never again on delivery recovery.
        const correctionMarker = createCorrectionFeedbackMarker({
          result: output.result,
          changes: output.changes,
          // The same stand-in count, read live here as Pi reads its event list
          // live, so the next turn's activity is what raises the bar.
          evidenceEventCount: progressCount(conversation.sessionId),
        });
        if (window.correctionCycles >= reviewConfig.maxCorrectionCycles) {
          const transmission = await transmit("sent_at_cap", "deferred");
          if (transmission === undefined) return hungUp();
          window.lastCorrectionFeedback = correctionMarker;
          window.lastCappedFollowUp = buildReviewAuthorizationMessage({
            reviewSequence: output.reviewSequence!,
            bundleDir: output.bundleDir!,
          });
          return {
            action: "block",
            reason: transmission,
            userMessage: notice([
              `review gate: changes requested, automatic correction cap reached (${formatTokenUsage(output.result.usage)})`,
              "Reviewer feedback is ready for the implementing model, but automatic correction is deferred.",
              NATIVE_CAP_CONTINUATION_GUIDANCE,
            ].join("\n")),
          };
        }
        const transmission = await transmit("sent_for_correction", "correction_required");
        if (transmission === undefined) return hungUp();
        window.lastCorrectionFeedback = correctionMarker;
        window.correctionCycles += 1;
        return {
          action: "block",
          reason: transmission,
          userMessage: notice(`review gate: changes requested (${formatTokenUsage(output.result.usage)})`),
        };
      }

      const failed = reviewerFailureNotice(output);
      if (output.result) {
        const transmission = await transmit("sent_review_error", "review_error");
        if (transmission === undefined) return hungUp();
        return { action: "block", reason: transmission, userMessage: notice(failed) };
      }
      // No verdict at all: nothing was transmitted, so the provider may
      // continue — with whatever review-coverage warning was collected.
      return { action: "allow", userMessage: notice(failed) };
    } finally {
      releasePreparedObservations?.();
      // No exit — success, no-change, cancellation, reviewer failure, or a
      // throw — may leave a descriptor this settlement made unreachable behind.
      trackOwners(conversation);
      await retireUnreachableOwners(conversation);
    }
  }

  /**
   * Retire a different conversation's window when this request belongs to a
   * new conversation. Decided BEFORE the incoming id's own checkpoint-path
   * safety is considered: a wire-valid id that cannot be a directory name still
   * ends the previous conversation, and returning early first would leave that
   * window open holding an unreviewed baseline that pins the workspace with no
   * conversation left to ever review it.
   */
  function retirePreviousConversation(sessionId: string): void {
    if (currentSessionId === undefined || currentSessionId === sessionId) return;
    const previous = conversations.get(currentSessionId);
    if (previous) supersedeConversation(previous);
    currentSessionId = undefined;
  }

  /**
   * #736 R-fix: the reconcile notice this conversation's window still owes the
   * user, if it owes one — composed by an earlier `Stop` whose verdict had no
   * user notice to travel with. Tied to the window that produced it, so a window
   * that closed or was replaced never delivers a notice about a selection nobody
   * is reviewing. Read without clearing: only an actual delivery clears it.
   */
  function pendingReconcileNotice(conversation: Conversation | undefined): string | undefined {
    if (conversation === undefined) return undefined;
    const pending = conversation.pendingReconcileNotice;
    if (pending === undefined) return undefined;
    if (conversation.state.reviewWindow !== pending.window) {
      conversation.pendingReconcileNotice = undefined;
      return undefined;
    }
    return pending.notice;
  }

  /** #1216: keep one unreviewed outcome for this conversation's next reply. */
  function oweFailure(conversation: Conversation, kind: AutomaticReviewFailure["kind"], notice: string): void {
    conversation.owedFailures.set(kind, noticeText(`Earlier review attempt: ${notice}`).trim());
  }

  /**
   * Attach a pending disclosure and this request's reconciliation notice to a
   * verdict that can actually deliver it. A request that is already cancelled
   * can never show a notice, so it must not consume the one-time disclosure it
   * would have carried, and a silent cancellation never gains one.
   *
   * #736 U8: the reconcile notice is composed HERE, at the one delivery point,
   * rather than in the individual settlement branches: a branch's own message may
   * already fill the transport's byte bound, and a failure raised after the
   * settlement (a transmission that could not be created) answers from outside
   * it entirely — both would otherwise lose the notice for a window that really
   * did change. The notice is fixed text, so its budget is reserved first and the
   * existing message is shortened only when it has to; the substantive headline
   * stays first. A verdict with no message of its own never carries the notice
   * alone, which is what keeps a quiet allow quiet.
   *
   * #736 R-fix: the notice is read here rather than only from this request's own
   * settlement, because a `Stop` that reconciled its window and then answered a
   * quiet allow could not say it and never gets a second chance — the window's
   * frozen selection is already swapped, so no later `Stop` computes the notice
   * again. Such a notice stays pending on the window (see
   * `Conversation.pendingReconcileNotice`) until a verdict that already carries a
   * user notice, or that runs a review and so always carries one, delivers it.
   * Nothing is consumed by a delivery that could not happen: a cancelled request
   * returns above, and a quiet allow returns below.
   *
   * #736 R-fix (review pass 1) / #803: a cleanup that failed is owed the same
   * way, and any request of any conversation may be the one that finally says it
   * — the request that hit the failure may have been answered by its own deadline,
   * or disconnected, or the release may have run in a detached cleanup after its
   * own conversation was superseded. Unlike the reconcile notice, these lines are
   * said even on an otherwise quiet allow: an artifact no owner can remove is a
   * fact the user has to hear once. They are also the only lines that travel on a
   * `block` verdict whose review itself succeeded: a settlement's own release
   * failure never changes the action, the transmission, or what was recorded.
   * `dispose()` is the one exit with no answer left to carry a line; a cleanup
   * that failed there is neither claimed as a success nor reported.
   *
   * #736 R-fix (review pass 2): both owed lines are composed BEFORE the ordinary
   * message is shortened, and their bytes are reserved out of the transport's
   * bound first, so neither can be trimmed out of the very reply that spent it.
   *
   * #1216: this conversation's own owed failures travel the same way, after the
   * reply's own message and even on a quiet allow, and clear only once shown.
   */
  function deliverable(
    signal: AbortSignal,
    verdict: NativeReviewVerdict,
    reconcileNotice?: string,
    // The conversation this request belongs to, when it reached one. Only a `Stop`
    // can owe the user a reconcile notice, because it describes a reviewer
    // selection a settlement swapped in. A failed cleanup is owed by the lane
    // instead — the cleanup can outlive the conversation whose capture it was — so
    // that one is read from coordinator scope.
    owner?: { readonly conversation: Conversation; readonly settles: boolean },
  ): NativeReviewVerdict {
    if (disposed || signal.aborted) return verdict;
    if (owner?.conversation.recoveryNotice) {
      verdict = { ...verdict, userMessage: boundedUserMessage([owner.conversation.recoveryNotice, verdict.userMessage]) };
      owner.conversation.recoveryNotice = undefined;
    }
    const methodNotice = owner?.conversation.pendingMethodNotice;
    if (owner && methodNotice) {
      verdict = { ...verdict, userMessage: boundedUserMessage([methodNotice, verdict.userMessage]) };
      owner.conversation.pendingMethodNotice = undefined;
    }
    const notice = reconcileNotice ?? (owner?.settles ? pendingReconcileNotice(owner.conversation) : undefined);
    const disclosure = pendingDisclosure;
    const cleanups = pendingCleanupLines();
    const overflow = pendingCleanupOverflow > 0 ? cleanupOverflowNotice(pendingCleanupOverflow) : undefined;
    const owed = owner === undefined ? [] : [...owner.conversation.owedFailures];
    if (disclosure === undefined && cleanups.length === 0 && owed.length === 0 && (verdict.userMessage === undefined || notice === undefined)) return verdict;
    pendingDisclosure = undefined;
    const message = boundedUserMessage([disclosure, verdict.userMessage]);
    // A verdict with no message of its own never carries the reconcile notice
    // alone; a cleanup or owed line makes the answer non-quiet, so both may travel.
    const carried = message === undefined && cleanups.length === 0 && owed.length === 0 ? undefined : notice;
    const suffix = boundedUserMessage([...owed.map(([, line]) => line), ...cleanups, carried]);
    const room = MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES
      - (suffix === undefined ? 0 : Buffer.byteLength(suffix, "utf8") + 1);
    const head = message === undefined || suffix === undefined ? undefined : boundedText(message, Math.max(0, room));
    const userMessage = head === undefined
      ? message ?? suffix
      : head.length === 0
        ? suffix
        : `${head}\n${suffix}`;
    // Spent only when it really travelled: a cleanup line the byte bound trimmed
    // out stays pending for the next answer that can carry it, and the coalesced
    // overflow line clears only once that line itself travelled.
    if (cleanups.length > 0 && userMessage !== undefined) {
      pendingCleanupNotices = pendingCleanupNotices.filter((line) => !userMessage.includes(line));
      if (overflow !== undefined && userMessage.includes(overflow)) pendingCleanupOverflow = 0;
    }
    for (const [kind, line] of owed) if (userMessage?.includes(line)) owner?.conversation.owedFailures.delete(kind);
    if (carried !== undefined
      && userMessage?.includes(carried) === true
      && owner?.conversation.pendingReconcileNotice?.notice === carried) {
      owner.conversation.pendingReconcileNotice = undefined;
    }
    return { ...verdict, userMessage };
  }

  /**
   * Hand one already-routed request to its conversation's serialized chain.
   */
  function handleRequest(
    conversation: Conversation,
    request: NativeObservationRequest,
    signal: AbortSignal,
    captureScope: NativeReviewCaptureScope | undefined,
    conflictsWithLiveTurn: ((protectedTurn?: string, pending?: boolean) => boolean) | undefined,
    trace: NativeReviewTrace,
    deadlineMs = deps.deadlineMs ?? NATIVE_REVIEW_DEADLINE_MS,
  ): Promise<NativeReviewVerdict> {
    const superseded = (): Promise<NativeReviewVerdict> => {
      trace.note("skipped", "superseded");
      return Promise.resolve({ action: "allow" });
    };
    const requestTurn = request.backend === deps.backend
      ? (deps.backend === "claude" ? request.promptId : request.turnId)
      : undefined;
    let turnId = isNativeObservationId(request.sessionId) && isNativeObservationId(requestTurn) ? requestTurn : undefined;
    const unmatchedStop = request.event === "Stop" && captureScope !== undefined && !exactCaptureScope(captureScope);
    const historicalTurn = unmatchedStop && deps.backend === "codex" ? turnId : undefined;
    // An unmatched Stop cannot settle a different provisional turn. With no
    // usable ID, ask the host whether the local owner has actually ended.
    const guardedStop = unmatchedStop && deps.backend === "codex"
      && (historicalTurn !== undefined || conflictsWithLiveTurn !== undefined);
    const conflictsWithBoundary = !guardedStop ? conflictsWithLiveTurn : () => {
      if (conflictsWithLiveTurn?.() === true) return true;
      if (historicalTurn !== undefined) return conversation.observations.ownsOtherTurn(historicalTurn);
      const pending = conversation.observations.pendingPromptTurn();
      const owner = pending ?? conversation.observations.armedTurn();
      return owner !== undefined && conflictsWithLiveTurn?.(owner, pending !== undefined) === true;
    };
    if (conflictsWithBoundary?.()) return superseded();
    const key = turnId === undefined ? undefined : JSON.stringify([request.sessionId, turnId]);
    const seen = key !== undefined && observationScopes.has(key);
    const canClaim = key !== undefined && !seen && observationScopes.size < MAX_NATIVE_OBSERVATION_SCOPES;
    let provedSuccessor = false;
    if (deps.backend === "codex" && request.event === "UserPromptSubmit" && captureScope !== undefined) {
      const provisional = captureScope === "provisional" || captureScope === "unproved";
      const openingTurn = conversation.observations.pendingPromptTurn();
      const replacesOpening = openingTurn !== undefined && openingTurn !== requestTurn;
      provedSuccessor = replacesOpening && canClaim && conflictsWithLiveTurn?.(openingTurn, true) === false;
      if (provisional && replacesOpening && !provedSuccessor) return superseded();
      const armedTurn = conversation.observations.armedTurn();
      if (provisional && armedTurn !== undefined && armedTurn !== requestTurn && conflictsWithLiveTurn?.(armedTurn)) {
        return superseded();
      }
    }
    let steeringCut: NativeObservationCut | undefined;
    const userPrompt = request.event === "UserPromptSubmit" && isUserGuidance(request)
      && !signal.aborted && exactCaptureScope(captureScope);
    const steeredStop = conversation.steeredStop;
    if (userPrompt && turnId !== undefined && (seen || canClaim)) {
      if (conversation.pendingUserTurn === turnId || canClaim) conversation.pendingUserTurn = undefined;
      if (steeredStop?.turnId === turnId || canClaim) conversation.steeredStop = undefined;
      if (deps.backend === "claude") {
        const window = conversation.state.reviewWindow;
        if (seen && conversation.interruptForPrompt?.(turnId) && window && request.prompt) {
          conversation.observations.detachQueuedPredecessor(turnId, window);
          conversation.queuedClaude = { previous: turnId, prompt: request.prompt, window, observations: [] };
        } else if (canClaim) {
          const previous = conversation.observations.armedTurn();
          if (previous) conversation.interruptForPrompt?.(previous);
          conversation.queuedClaude = undefined;
        }
      }
    }
    if (turnId !== undefined && key !== undefined) {
      // Claim only admitted boundaries. An unpaired Stop still claims its ID.
      if (canClaim) {
        observationScopes.add(key);
        // Replay scope is part of the full boundary snapshot, not a repeated
        // array in every high-frequency observation delta.
        conversation.observations.requireFullSnapshot();
      } else if (request.event === "UserPromptSubmit") {
        if (seen && deps.backend === "codex" && captureScope !== undefined) {
          if (typeof captureScope === "object" && exactCaptureScope(captureScope)) {
            steeringCut = steeredStop?.turnId === turnId && userPrompt
              ? conversation.observations.resumeSteeredPrompt(steeredStop, conversation.state.reviewWindow)
              : conversation.observations.preservePrompt(turnId, conversation.state.reviewWindow);
          }
          // Real steering keeps the exact live opening; replays cannot cut it.
          if (steeringCut === undefined) return superseded();
        } else if (seen && deps.backend === "claude" && exactCaptureScope(captureScope)) {
          // #961: Claude fires UserPromptSubmit again, with the SAME root
          // prompt_id, for a message queued into a busy turn; the turn's later
          // tool events and Stop keep that id. When that exact key still owns
          // the open interval of this window's live exchange, it is the same
          // turn, not a new boundary: keep the interval instead of discarding
          // every observation of the turn and all its Stop continuations. Any
          // other repeat (no open interval, another turn, an unproved scope)
          // still takes the ordinary cut below and discloses its gap.
          steeringCut = conversation.observations.preservePrompt(turnId, conversation.state.reviewWindow);
          if (steeringCut) trace.queuedIntoTurn();
        }
        turnId = undefined;
      } else if (!seen) turnId = undefined;
    }
    // A same-thread busy successor can take the opening, not the preceding
    // prompt's partial arm. This grants no exact capture scope.
    if (provedSuccessor) conversation.observations.supersedePendingPrompt();
    const steeringExchange = steeringCut === undefined ? undefined : conversation.state.reviewWindow?.activeExchange;
    // A historical Codex Stop may still review the workspace, but not if a
    // successor takes ownership while the hook waits for its serialized slot.
    const deferredStop = unmatchedStop && (historicalTurn !== undefined || conflictsWithLiveTurn !== undefined)
      ? conversation.observations.deferUnmatchedStop() : undefined;
    const prior = conversation.state.pendingModelDeliveries[0];
    const retryCut = prior?.status === "queued" && request.event === "Stop" && turnId !== undefined
      && turnId === prior.hookTurn && exactCaptureScope(captureScope)
      ? conversation.observations.preservePrompt(turnId, conversation.state.reviewWindow) : undefined;
    const queued = conversation.queuedClaude;
    const successor = queued && !queued.checking && request.event === "Stop" && turnId && canClaim
      && queued.window === conversation.state.reviewWindow && exactCaptureScope(captureScope) ? queued : undefined;
    if (successor) successor.checking = true;
    let observationCut = steeringCut ?? retryCut ?? deferredStop?.receipt ?? conversation.observations.cut(request.event,
      unmatchedStop ? undefined : turnId, request.stopHookActive);
    if (request.event === "UserPromptSubmit") noteInterruptedResponse(conversation, steeringCut !== undefined);
    let skippedBoundary = false;
    let identityLost = false;
    const lostBoundary = (): boolean => skippedBoundary ||= observationCut.opening?.superseded === true
      || conflictsWithBoundary?.() === true
      || (identityLost = conversation.durableWindow === true && !deps.recovery?.verified(conversation.sessionId));
    let commitPrompt: (() => string | undefined) | undefined;
    let pendingCaptureWindow: Conversation["captureWindow"];
    let armedPrompt: ReviewWindow | undefined;
    let pendingFallbackArm: { window: ReviewWindow; commit: () => void } | undefined;
    let latchAtDelivery = false;
    let skippedRebase: ReviewWindow | undefined;
    let response: { window: ReviewWindow; exchange: ActiveReviewExchange } | undefined;
    // The broker's signal ends when the row hangs up; dispose aborts the
    // derived controller instead. The reason object is carried through so a
    // cancellation stays PROVEN to runReview rather than merely observed.
    const controller = new AbortController();
    const phase = request.event === "UserPromptSubmit" ? "prompt" : "review";
    const attempt: ReviewAttempt = { trace, started: false, recorded: false };
    const interruptForPrompt = (turn: string): boolean => {
      if (turn !== observationCut.turnId || controller.signal.aborted || attempt.recorded
        || conversation.closed || disposed || !exactCaptureScope(captureScope) || lostBoundary()) return false;
      attempt.input?.userMessage();
      return attempt.input?.interrupted === true;
    };
    /**
     * #1216: what ended this request first, and whether it still owned its
     * conversation then. A successor that starts while the cancelled work winds
     * down must not hide the loss, and a request that was already foreign must
     * not report one. Supersession and disposal abort without setting this: they
     * have their own disclosures.
     */
    let interruption: { readonly kind: "disconnected" | "interrupted" | "timeout"; readonly owned: boolean } | undefined;
    const interrupt = (kind: NonNullable<typeof interruption>["kind"], reason: unknown): void => {
      if (interruption === undefined) {
        let owned = false;
        try {
          // Not `lostBoundary`, which would latch what is only a sample here.
          owned = !skippedBoundary && observationCut.opening?.superseded !== true && conflictsWithBoundary?.() !== true;
        } catch {
          // An abort listener must never throw into the host; unproved is unowned.
        }
        interruption = { kind, owned };
      }
      controller.abort(reason);
    };
    trace.cancelled = () => !controller.signal.aborted ? undefined
      : controller.signal.reason === "user_input" ? "user"
      : interruption?.kind ?? (disposed ? "shutdown" : conversation.closed ? "session-changed" : "cancelled");
    const relayAbort = (): void => interrupt("disconnected", signal.reason);
    if (signal.aborted) relayAbort();
    else signal.addEventListener("abort", relayAbort, { once: true });
    const turnSignal = typeof captureScope === "object" ? captureScope.signal : undefined;
    const revokeScope = (): void => interrupt("interrupted", turnSignal?.reason);
    if (turnSignal?.aborted) revokeScope();
    else turnSignal?.addEventListener("abort", revokeScope, { once: true });
    const abandonObservationPrompt = (): void => {
      if (request.event !== "UserPromptSubmit") return;
      conversation.observations.abandonPrompt(observationCut);
      if (pendingFallbackArm && pendingFallbackArm.window === conversation.state.reviewWindow && !lostBoundary()) {
        disableWindow(conversation, "aborted");
      }
    };
    if (controller.signal.aborted) abandonObservationPrompt();
    else controller.signal.addEventListener("abort", abandonObservationPrompt, { once: true });
    inFlight.add(controller);
    conversation.controllers.add(controller);

    // The overall deadline. It starts when the request is ACCEPTED, queued
    // behind its conversation's chain included, because what has to stay bounded
    // is how long one held provider hook can be held at all — not merely how
    // long its own reviewer runs. When it fires, the request is cancelled through
    // the SAME path a hang-up takes: runReview's signal aborts, the window keeps
    // its baseline, and this turn's qualifying activity is NOT spent, so the next
    // `Stop` re-reviews the very same change.
    let deadlineTimer: NodeJS.Timeout | undefined;
    let answerDeadline: ((verdict: NativeReviewVerdict) => void) | undefined;
    /** #1216: the deadline already told this request's own hook the outcome. */
    let reported = false;
    /**
     * #736 U8: the reconcile notice this request's settlement computed, if it got
     * that far. A `Stop` that reconciled its window and then stalled past this
     * host's deadline is answered here rather than by that settlement, and the
     * window HAS changed — without this the change would go unreported forever,
     * because the next `Stop` sees an already-reconciled selection. Read, never
     * awaited: the reply is never delayed, and a settlement that computed nothing
     * (including one cancelled before it reached the reconcile) leaves it out.
     */
    const reconciled: { notice?: string } = {};
    /**
     * #736 R-fix: what this request may still owe the user on its conversation's
     * behalf — a reconcile notice an earlier quiet `Stop` of this same window
     * composed and could not deliver (which only a `Stop` carries, because it
     * describes a reviewer selection a settlement swapped in), and a checkpoint
     * cleanup this conversation could not report, which any request may carry.
     */
    const owner = { conversation, settles: request.event === "Stop" };
    /**
     * The timed-out turn's reply, on its OWN promise, separate from the
     * settlement (#736 review pass 1). An abort cannot interrupt a stage that is
     * awaiting the filesystem rather than a process — provider launch discovery
     * is one — so a stalled stage can keep the settlement open past the deadline,
     * and the provider holding this connection must not be kept waiting with it.
     */
    const deadlineAnswer: Promise<NativeReviewVerdict> | undefined = deadlineMs > 0
      ? new Promise<NativeReviewVerdict>((resolve) => {
        answerDeadline = resolve;
      })
      : undefined;
    if (deadlineMs > 0) {
      deadlineTimer = setTimeout(() => {
        deadlineTimer = undefined;
        trace.expire();
        interrupt("timeout", new Error("review gate: automatic review exceeded its time limit"));
        // The provider is still holding this connection open for exactly one
        // answer, and the deadline is this host's own promise that it gets one —
        // delivered now, whether or not the cancelled work ever finishes.
        if (disposed || conversation.closed || (lostBoundary() && !identityLost)) {
          answerDeadline?.({ action: "allow" });
          return;
        }
        // A turn that already ended keeps that cause, even if its cancelled work
        // then ran out the clock. A dead hook is told nothing here; its own
        // settlement still owes the conversation the disconnect.
        const kind = interruption?.kind === "interrupted" && !attempt.recorded ? "interrupted" : "timeout";
        reported = !signal.aborted;
        answerDeadline?.(deliverable(signal, {
          action: "allow",
          userMessage: boundedUserMessage([automaticReviewFailureNotice({ kind, phase, recorded: attempt.recorded })]),
        }, reconciled.notice, owner));
      }, deadlineMs);
      // Never a reason for the host process to stay alive, and never a handle
      // this coordinator leaks past its own request.
      deadlineTimer.unref?.();
    }
    const clearDeadline = (): void => {
      const timer = deadlineTimer;
      if (timer === undefined) return;
      clearTimeout(timer);
      deadlineTimer = undefined;
    };

    /**
     * #736 U19: set by the unreadable-settings branch when THIS request could not
     * read the lane's settings. The warning is deliberately NOT chosen or recorded
     * there: that branch and `finish` are separate promise reactions, so a
     * cancellation can land between them, and a verdict `finish` discards must
     * spend nothing. Both the decision and the record therefore belong to
     * `finish`, after its own cancellation check.
     */
    let configUnreadable = false;
    /** The snapshot-failure setting this request read, for a failure it reports. */
    let fallback: boolean | undefined;
    let stopSummary: { window: ReviewWindow; index: number; exchangeCount: number } | undefined;
    /** #1216: the reply of an aborted request, which may owe the outcome instead. */
    const interruptedAnswer = (verdict: NativeReviewVerdict, stale: boolean): NativeReviewVerdict => {
      const quiet: NativeReviewVerdict = { action: "allow" };
      if (attempt.input?.interrupted && !stale && !disposed && !conversation.closed
        && !signal.aborted && exactCaptureScope(captureScope)) {
        if (deps.backend === "codex") conversation.steeredStop = observationCut;
        return deliverable(signal, { ...quiet, userMessage: attempt.failure ??
          "review gate: automatic review interrupted by a new prompt; outstanding work remains pending." }, reconciled.notice, owner);
      }
      if (disposed || conversation.closed || reported || !attempt.started
        || interruption === undefined || !interruption.owned) return quiet;
      const live = !signal.aborted && !stale;
      // The verdict stands even though its feedback cannot travel any more; only
      // its own line may describe it, never a claim that nothing was recorded.
      if (attempt.recorded && live) {
        return deliverable(signal, { ...quiet, userMessage: verdict.userMessage }, reconciled.notice, owner);
      }
      const kind = attempt.failure !== undefined ? "failure" : attempt.recorded ? "disconnected" : interruption.kind;
      const notice = attempt.failure ?? automaticReviewFailureNotice({ kind, phase });
      if (live) return deliverable(signal, { ...quiet, userMessage: boundedUserMessage([notice]) }, reconciled.notice, owner);
      oweFailure(conversation, kind, notice);
      return quiet;
    };
    const finish = (verdict: NativeReviewVerdict): NativeReviewVerdict => {
      const stale = lostBoundary();
      trace.settle({ recorded: attempt.recorded, failed: attempt.failure !== undefined, superseded: stale });
      const scopeRevoked = typeof captureScope === "object" && !exactCaptureScope(captureScope);
      if (scopeRevoked && request.event === "Stop") conversation.observations.discardRevokedStop(observationCut);
      // Includes revocation during settlement cleanup. Requests are serialized:
      // remove only this Stop's uncommitted summary, not prior live context.
      if ((scopeRevoked || stale) && stopSummary) {
        const { window, index, exchangeCount } = stopSummary;
        if (window.exchanges.length === exchangeCount) window.evidence.finalAssistantSummaries.splice(index, 1);
        stopSummary = undefined;
      }
      // A verdict nobody can see consumed nothing: the disclosure that a
      // previous conversation's window was closed unreviewed stays pending for
      // the next request that can actually carry it. A superseded conversation
      // is always cancelled above, so its late verdict is suppressed here rather
      // than reaching a provider that stopped asking for it. A deadline-cancelled
      // request was already answered above, on `deadlineAnswer`, from the host's
      // own notice — and a late settlement may never commit anything: every
      // committing step below re-checks the aborted signal first.
      if (stale) {
        if (request.event === "UserPromptSubmit") conversation.observations.abandonPrompt(observationCut);
        return controller.signal.aborted ? interruptedAnswer(verdict, true) : { action: "allow" };
      }
      if (!disposed && !conversation.closed && pendingCaptureWindow !== undefined
        && pendingCaptureWindow.window === conversation.state.reviewWindow) {
        conversation.captureWindow = pendingCaptureWindow;
      }
      const recordPrompt = commitPrompt;
      commitPrompt = undefined;
      const continuation = !disposed && !conversation.closed && !scopeRevoked ? recordPrompt?.() : undefined;
      if (controller.signal.aborted) {
        // Even if the relay left, the recorded verdict owns the response
        // interval needed to prove a later retry belongs to this exact turn.
        if (attempt.delivery && response && !scopeRevoked && response.window === conversation.state.reviewWindow) {
          conversation.observations.openResponse(observationCut, response.window, response.exchange);
          attachPeerMessages(conversation);
        }
        return interruptedAnswer(verdict, false);
      }
      if (scopeRevoked) {
        abandonObservationPrompt();
        return deliverable(controller.signal, { action: "allow",
          userMessage: boundedUserMessage([attempt.failure ?? NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE]) }, reconciled.notice, owner);
      }
      if (request.event === "UserPromptSubmit") {
        if (continuation !== undefined) verdict = {
          ...verdict, userMessage: boundedUserMessage([continuation, verdict.userMessage]),
        };
        if (pendingFallbackArm !== undefined) {
          if (verdict.action !== "allow" || pendingFallbackArm.window !== conversation.state.reviewWindow
            || !conversation.observations.canBindPrompt(observationCut)) {
            abandonObservationPrompt();
            return deliverable(controller.signal, { action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE }, reconciled.notice, owner);
          }
          pendingFallbackArm.commit();
          armedPrompt = pendingFallbackArm.window;
          pendingFallbackArm = undefined;
        }
        if (verdict.action === "allow" && armedPrompt !== undefined && armedPrompt === conversation.state.reviewWindow) {
          conversation.observations.openPrompt(observationCut, armedPrompt);
          attachPeerMessages(conversation);
        } else {
          abandonObservationPrompt();
        }
      } else {
        if (skippedRebase && skippedRebase === conversation.state.reviewWindow) clearReviewCheckpointFailure(skippedRebase);
        if (latchAtDelivery && exactCaptureScope(captureScope)) {
          latchPrimarySnapshotFallback(conversation.state);
          conversation.provisionalFallbackTurn = undefined;
        }
        if (verdict.action === "block" && response !== undefined && response.window === conversation.state.reviewWindow) {
          conversation.observations.openResponse(observationCut, response.window, response.exchange);
          attachPeerMessages(conversation);
        }
      }
      // #736 U19: the unreadable-settings warning describes the SETTINGS DOCUMENT,
      // not this turn, so it is warned once per conversation while that stretch
      // lasts, and it is recorded at THIS point — the first one at which it is
      // known that whoever asked can actually be told. The action is the same
      // either way: an unreadable configuration never blocks.
      if (configUnreadable && !configUnreadableWarned.has(conversation.sessionId)) {
        markConfigUnreadableWarned(conversation.sessionId);
        return deliverable(controller.signal, {
          action: "allow",
          userMessage: boundedUserMessage([UNREADABLE_CONFIG_NOTICE]),
        }, reconciled.notice, owner);
      }
      return deliverable(controller.signal, verdict, reconciled.notice, owner);
    };

    // Subscribe at Stop receipt, not after asynchronous settings or storage
    // work. A user message already accepted but not processed is equivalent.
    const receiptWindow = conversation.state.reviewWindow;
    if (request.event === "Stop" && receiptWindow && !retryCut && exactCaptureScope(captureScope)
      && (successor || conversation.observations.matchesStop(observationCut, receiptWindow))) {
      attempt.input = new AutomaticReviewInput(() => controller.abort("user_input"));
      conversation.interruptForPrompt = interruptForPrompt;
      if (conversation.pendingUserTurn !== undefined) interruptForPrompt(conversation.pendingUserTurn);
    }
    trace.queue(conversation.lastQueued);
    // The host only holds this signal once the provider has confirmed the turn.
    if (request.event === "UserPromptSubmit" && canClaim && turnSignal?.aborted === false) trace.confirmedStart();
    conversation.lastQueued = trace;
    const run = conversation.chain
      .catch(() => undefined)
      .then(async (): Promise<NativeReviewVerdict> => {
        trace.admit();
        if (disposed || conversation.closed) return { action: "allow" };
        if (lostBoundary() || (steeringCut !== undefined
          && (conversation.state.reviewWindow?.activeExchange !== steeringExchange || !exactCaptureScope(captureScope)))) {
          skippedBoundary = true;
          return { action: "allow" };
        }
        deferredStop?.admit();
        if (controller.signal.aborted && !(successor && attempt.input?.interrupted)) {
          // This request's own deadline (or a hang-up) was answered from
          // `deadlineAnswer` or by the broker, and the provider already moved on.
          // The slot still records the turn, in request order: a prompt that never
          // armed marks its window so no later prompt certifies this turn's work,
          // and a Stop closes a window that had no baseline to review — otherwise
          // the next prompt joins that dead window and runs unreviewed even though
          // this turn already sent its Stop. An armed window is left alone, so a
          // later settlement can still retry its review. Neither changes the reply
          // the deadline already sent.
          if (request.event === "UserPromptSubmit") {
            attempt.started = abandonUnarmedPrompt(conversation, request);
          } else {
            const window = conversation.state.reviewWindow;
            if (window?.baseline) attempt.started = cancelledReviewEnabled();
            else if (window) await retireWindow(conversation);
          }
          return { action: "allow" };
        }
        let config: ReviewGateConfig | undefined;
        try {
          config = deps.readConfig();
        } catch {
          config = undefined;
        }
        if (config === undefined) {
          // An unreadable configuration never blocks a user's turn — and it never
          // carries a frozen window across the gap either. The window's baseline,
          // its frozen configuration, and the checkpoint pins behind them belong
          // to a settings document that no longer exists, and keeping them alive
          // would let a later Stop review work that happened while the row was
          // not configured at all. Retiring it releases those artifacts now; the
          // turn's change is still unreviewed, and the next armed prompt captures
          // a fresh baseline under whatever settings exist then.
          if (conversation.state.reviewWindow) await retireWindow(conversation);
          // #736 U19: this request found the lane's settings unreadable. Nothing is
          // warned or recorded here — `finish` owns that, after its cancellation
          // check — and the action is unchanged either way: an unreadable
          // configuration never blocks.
          configUnreadable = true;
          trace.note("unavailable", "read-failed");
          return { action: "allow" };
        }
        // Settings read successfully again, so this unreadable stretch is over for
        // EVERY conversation and the next failure earns the warning again
        // (#736 U19).
        configUnreadableWarned.clear();
        const primaryEnabled = primaryReviewEnabled(config);
        if (!primaryEnabled) {
          awaitingArm.length = 0;
          // Off is off: no reviewer, no notice, and no window left holding
          // checkpoint pins for a conversation nobody is reviewing. The
          // release is deliberately not memoized for this path: the toggle
          // can come back On, and the next window this conversation opens
          // owns artifacts that still have to be releasable.
          conversation.owedFailures.clear();
          trace.note("skipped", "disabled");
          if (conversation.state.reviewWindow) await retireWindow(conversation);
          return { action: "allow" };
        }
        fallback = effectiveReviewEvidenceSettings(config).snapshotFailureFallback;
        attempt.started = request.event === "UserPromptSubmit" || conversation.state.reviewWindow?.baseline !== undefined;
        // Changes made outside this owner have no save signal. Apply them at
        // the first hook that observes the new preference, even on a Stop.
        const armed = conversation.state.reviewWindow;
        if (armed?.baseline && configuredToolOnly(conversation, armed) !== effectiveReviewEvidenceSettings(config).primaryToolOnly) {
          // If capture or release is cancelled before ordinary prompt arming,
          // finish still records owned guidance, without authorizing a correction.
          if (request.event === "UserPromptSubmit" && isUserGuidance(request)) {
            commitPrompt = () => {
              rememberUserRequest(conversation.state, request.prompt);
              return undefined;
            };
          }
          const messages = await applyEvidenceMethod(conversation, config, controller.signal, lostBoundary);
          conversation.pendingMethodNotice = boundedUserMessage([conversation.pendingMethodNotice, ...messages]);
          if (controller.signal.aborted || lostBoundary()) return { action: "allow" };
          commitPrompt = undefined;
        }
        if (successor && turnId) {
          const confirmed = await deps.confirmQueuedReviewPrompt?.(conversation.sessionId, successor.previous, turnId,
            successor.prompt).catch(() => false);
          // A third message can interrupt this Stop during the identity read.
          // Seal the confirmed batch before C's serialized prompt arm, without
          // consuming the new pending successor or starting a reviewer.
          const superseded = attempt.input?.interrupted && conversation.queuedClaude?.previous === turnId;
          if (lostBoundary() || signal.aborted || disposed || conversation.closed
            || (!superseded && (controller.signal.aborted || conversation.queuedClaude !== successor))
            || conversation.state.reviewWindow !== successor.window || !exactCaptureScope(captureScope)) return { action: "allow" };
          if (!superseded) conversation.queuedClaude = undefined;
          if (confirmed) trace.confirmedSuccessor(successor.previous);
          else {
            trace.note("deferred", "identity-change");
            // No interval owns these events. Keep the disclosure on the window
            // itself; an interval-scoped gap would disappear before the next arm.
            const loss = successor.observations.length
              ? "Buffered tool observations were discarded because Claude's queued prompt could not be verified. Tools only cannot reconstruct those actions from workspace changes."
              : undefined;
            if (loss) recordToolEventObservability(successor.window.evidence, "Native review", { mode: "structured", description: loss });
            return { action: "allow", userMessage: boundedUserMessage([
              "review gate: queued prompt identity could not be confirmed; outstanding work remains pending.", loss]) };
          }
          const observations = conversation.observations;
          const opening = observations.cut("UserPromptSubmit", turnId);
          observations.openPrompt(opening, successor.window);
          attachPeerMessages(conversation);
          for (const event of successor.observations) {
            if (event.turnId === turnId) observations.note(successor.window, event, false);
          }
          observationCut = observations.cut("Stop", turnId, request.stopHookActive);
          if (superseded) observations.detachQueuedPredecessor(turnId, successor.window);
          if (controller.signal.aborted) return { action: "allow" };
        }
        const delivery = conversation.state.pendingModelDeliveries[0];
        if (delivery?.status === "uncertain" || delivery?.status === "dispatching") {
          reconcileDeliveryReceipt(delivery, false);
          // Keep the record through settlement and both saves. An interrupted
          // hook must not silently consume a pending disclosure.
        } else if (delivery?.status === "queued") {
          const window = conversation.state.reviewWindow;
          const context = delivery.reviewContext;
          if (retryCut && prior === delivery && window && context?.windowId === window.id && delivery.action
            && context.exchangeSequence === window.activeExchange?.sequence && exactCaptureScope(captureScope)) {
            attempt.recorded = true;
            let reason = delivery.message;
            if (Buffer.byteLength(reason) > MAX_NATIVE_REVIEW_REASON_BYTES) {
              // The original bundle was transient. Never dereference a saved
              // path or send the provider a pointer to a deleted transmission.
              const dir = await mkdtemp(join(tmpdir(), "pi-review-gate-"));
              conversation.state.ownedBundleDirs.add(dir);
              await writeFile(join(dir, "implementing-model-transmission.md"), reason, { flag: "wx", mode: 0o600 });
              reason = overflowReason(dir, delivery.action);
            }
            attempt.delivery = delivery;
            return { action: "block", reason, userMessage: "review gate: recovered pending review feedback; original evidence paths may have expired" };
          }
          if (request.event === "UserPromptSubmit" || !window || window.id !== context?.windowId
            || window.activeExchange?.sequence !== context.exchangeSequence) delivery.status = "cancelled";
          conversation.recoveryNotice = boundedUserMessage([conversation.recoveryNotice,
            "review gate: earlier feedback was not sent; this hook could not verify its original review and turn."]);
        }
        if (request.event === "UserPromptSubmit") {
          if (conversation.provisionalFallbackTurn !== undefined && captureScope === "provisional"
            && observationCut.turnId !== undefined && observationCut.turnId !== conversation.provisionalFallbackTurn) {
            // The provider may end a turn without Stop. A fresh prompt on
            // the owned thread must not inherit the unconfirmed tool basis.
            await retireWindow(conversation);
            if (lostBoundary()) return { action: "allow" };
            if (controller.signal.aborted) {
              abandonUnarmedPrompt(conversation, request);
              return { action: "allow" };
            }
          }
          const options = config;
          const recordPrompt = () => {
            // Provider callbacks still arm review. They are neither human
            // guidance in the bundle nor authorization to resume correction.
            if (!isUserGuidance(request)) return undefined;
            rememberUserRequest(conversation.state, request.prompt);
            // #736 U16: a hosted row has no slash commands, so the user's next
            // prompt into a capped window is `/review-continue`. The follow-up is
            // not re-sent: authorization is separate from feedback handoff.
            // Only the notice travels, on an allow.
            return continueCappedCorrection(conversation.state, options)?.notice;
          };
          // A guarded Codex arm can be replaced while awaiting publication.
          // Commit its text and any capped continuation only on an owned finish.
          if (conflictsWithLiveTurn !== undefined) commitPrompt = recordPrompt;
          const continuation = commitPrompt === undefined ? recordPrompt() : undefined;
          const blocked = await armConversation(conversation, config, controller.signal, observationCut, captureScope, lostBoundary,
            (capture) => { pendingCaptureWindow = capture; },
            (window, commit) => { pendingFallbackArm = { window, commit }; }, trace);
          if ((exactCaptureScope(captureScope) || captureScope === "provisional"
            || (pendingCaptureWindow === undefined && conversation.captureWindow === undefined && !primaryEvidencePolicy(config).toolOnly))
            && (conversation.provisionalFallbackTurn === undefined || conversation.provisionalFallbackTurn === observationCut.turnId)
            && activeExchangeHasBaseline(conversation.state)) {
            armedPrompt = conversation.state.reviewWindow;
          }
          if (blocked === undefined) {
            return continuation === undefined
              ? { action: "allow" }
              : { action: "allow", userMessage: boundedUserMessage([continuation]) };
          }
          return continuation === undefined
            ? blocked
            : { ...blocked, userMessage: boundedUserMessage([continuation, blocked.userMessage]) };
        }
        // Live deferrals and ordinary retries keep the provider's claim, as
        // Pi does. Track exact-scope appends so revocation can undo only its own.
        const window = conversation.state.reviewWindow;
        if (window && request.lastAssistantMessage !== undefined) {
          const index = window.evidence.finalAssistantSummaries.length;
          rememberFinalAssistantSummaryText(window.evidence, request.lastAssistantMessage);
          if ((typeof captureScope === "object" || conflictsWithBoundary !== undefined)
            && window.evidence.finalAssistantSummaries.length > index) {
            stopSummary = { window, index, exchangeCount: window.exchanges.length };
          }
        }
        if (conversation.storage && !await persist(conversation)) conversation.recoveryNotice = reviewStateSaveNotice(conversation.saveError);
        if (controller.signal.aborted || lostBoundary()) return { action: "allow" };
        return await settleConversation(conversation, request, config, controller.signal, reconciled, observationCut, captureScope,
          conflictsWithBoundary === undefined && !conversation.storage ? undefined : lostBoundary, (window, exchange) => { response = { window, exchange }; },
          () => { latchAtDelivery = true; }, window => { skippedRebase = window; }, attempt);
      })
      .then(finish)
      .catch((error: unknown) => {
        // Never throw at the broker: an unreviewed turn is always the
        // provider's to continue.
        const notice = automaticReviewFailureNotice({ kind: "failure", phase, error, recorded: attempt.recorded, snapshotFailureFallback: fallback,
          ...(phase === "prompt" ? { retryAt: "a later turn" as const } : {}) });
        if (!isProvenCancellation(controller.signal, error)) attempt.failure = notice;
        return finish({ action: "allow", userMessage: boundedUserMessage([notice]) });
      }).then(async (verdict): Promise<NativeReviewVerdict> => {
        if (!conversation.storage || conversation.closed) return verdict;
        const saved = await persist(conversation);
        const delivery = attempt.delivery;
        // Publish the claim before exposing feedback to the broker. Both saves
        // yield, so apply the same cancellation and identity fences after both.
        if (delivery && verdict.action === "block" && saved && !controller.signal.aborted && !lostBoundary() && !conversation.closed) {
          beginDeliveryAttempt(delivery);
          const claimed = await persist(conversation);
          if (!claimed || controller.signal.aborted || lostBoundary() || conversation.closed || disposed || reported
            || (typeof captureScope === "object" && !exactCaptureScope(captureScope))) {
            delivery.status = "queued";
            delivery.dispatchStartedAt = undefined;
            if (claimed && !await persist(conversation, conversation.closed)) conversation.recoveryNotice = reviewStateSaveNotice(conversation.saveError);
          }
        }
        if (conversation.closed || disposed || reported) return { action: "allow" };
        if (lostBoundary() && !identityLost) return { action: "allow" };
        if (signal.aborted) {
          if (attempt.started && !conversation.owedFailures.has("disconnected") && !attempt.failure) {
            oweFailure(conversation, "disconnected", automaticReviewFailureNotice({ kind: "disconnected", phase }));
          }
          return { action: "allow" };
        }
        if (identityLost) return { action: "allow", userMessage: attempt.failure ?? (attempt.recorded
          ? "review gate: conversation identity was lost after recording the review; feedback was not delivered on this hook"
          : automaticReviewFailureNotice({ kind: "interrupted", phase })) };
        if (controller.signal.aborted) return verdict.action === "allow" ? verdict : { action: "allow" };
        if (delivery && verdict.action === "block" && typeof captureScope === "object" && !exactCaptureScope(captureScope)) return { action: "allow" };
        const pending = conversation.state.pendingModelDeliveries;
        if (pending.some(d => d.status === "uncertain")) {
          verdict = { ...verdict, userMessage: boundedUserMessage([
            "review gate: earlier feedback handoff is uncertain; it will not be replayed. Check the prior review before continuing.", verdict.userMessage]) };
          conversation.state.pendingModelDeliveries = pending.filter(d => d.status !== "uncertain");
          saveActivity(conversation);
        }
        if (delivery && verdict.action === "block") {
          if (delivery.status !== "dispatching") return { action: "allow", userMessage: boundedUserMessage([
            reviewStateSaveNotice(conversation.saveError), "Review feedback was not sent.", verdict.userMessage]) };
          trackNativeReviewHandoff(verdict, outcome => {
            trace.handoff(outcome);
            if (conversation.state.pendingModelDeliveries[0] !== delivery) return;
            if (outcome === "not-written") delivery.status = "queued";
            else reconcileDeliveryReceipt(delivery, outcome === "handed-off");
            if (delivery.status === "delivered") delivery.message = "";
            saveActivity(conversation);
          });
        }
        return saved ? verdict : { ...verdict, userMessage: boundedUserMessage([
          reviewStateSaveNotice(conversation.saveError), verdict.userMessage]) };
      });

    // The chain carries the settled verdict so a second request for this
    // conversation cannot observe half-applied window state, and so a
    // deadline-cancelled request's late work can never overlap the window a later
    // request is using. The CALLER is answered separately: `deadlineAnswer` wins
    // the race the moment the host's own deadline fires, which is what keeps a
    // stalled stage from holding the provider's hook past that deadline.
    conversation.chain = run;
    const forget = (): void => {
      if (conversation.lastQueued === trace) conversation.lastQueued = undefined;
      if (conversation.interruptForPrompt === interruptForPrompt) conversation.interruptForPrompt = undefined;
      clearDeadline();
      signal.removeEventListener("abort", relayAbort);
      turnSignal?.removeEventListener("abort", revokeScope);
      controller.signal.removeEventListener("abort", abandonObservationPrompt);
      inFlight.delete(controller);
      conversation.controllers.delete(controller);
    };
    void run.then(forget, forget);
    return deadlineAnswer === undefined ? run : Promise.race([run, deadlineAnswer]);
  }

  /** Identity and record verification happen before the first synchronous turn
   * cut. Charge that work against the same held-hook deadline as settlement. */
  async function resumeRequest(c: Conversation, recovery: NativeReviewRecovery, request: NativeObservationRequest,
    signal: AbortSignal, captureScope: NativeReviewCaptureScope | undefined,
    conflicts: Parameters<typeof handleRequest>[4], trace: NativeReviewTrace): Promise<NativeReviewVerdict> {
    const budget = deps.deadlineMs ?? NATIVE_REVIEW_DEADLINE_MS;
    const end = performance.now() + budget;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => {
      if (budget > 0) timer = setTimeout(() => resolve(false), budget).unref();
    });
    try {
      c.openingStore ??= recover(c, recovery).finally(() => { c.openingStore = undefined; });
      const ready = await Promise.race([c.openingStore.then(() => true), timeout]);
      if (c.closed || disposed || signal.aborted) {
        trace.note("cancelled", disposed ? "shutdown" : "session-changed");
        return { action: "allow" };
      }
      const remaining = budget > 0 ? end - performance.now() : budget;
      if (!ready || (budget > 0 && remaining <= 0)) {
        trace.expire();
        return { action: "allow",
          userMessage: automaticReviewFailureNotice({ kind: "timeout", phase: request.event === "Stop" ? "review" : "prompt" }) };
      }
      if (c.durableWindow && !recovery.verified(c.sessionId)) throw new Error("review identity lost");
      return handleRequest(c, request, signal, captureScope, conflicts, trace, remaining);
    } catch {
      trace.note("failed", "recovery");
      return { action: "allow", userMessage: "review gate: conversation or saved review could not be verified; this turn was not reviewed. Recovery will be retried on the next hook." };
    } finally { clearTimeout(timer); }
  }

  async function detach(c: Conversation): Promise<void> {
    await c.openingStore?.catch(() => undefined);
    try {
      c.observations.close(true);
      await releaseConversation(c);
    } finally {
      // Incremental writes use the store's own tail rather than the request
      // chain. Drain them before dropping the single-owner lease.
      await c.storage?.store.drain();
      c.storage?.release();
    }
  }

  function dispatchRequest(trace: NativeReviewTrace,
    ...[request, signal, captureScope, conflictsWithLiveTurn]: Parameters<NativeReviewCoordinator["onReviewRequest"]>): Promise<NativeReviewVerdict> {
    try {
      // Authentication owns the row, not every turn on it. A stale held
      // boundary must not even claim an ID or cut the live turn's intake.
      if (conflictsWithLiveTurn?.()) {
        trace.note("skipped", "superseded");
        return Promise.resolve({ action: "allow" });
      }
      if (disposed) {
        trace.note("unavailable", "shutdown");
        // #736 U19: the host session ending is a fact about this coordinator,
        // so it is said once; every later request answers the same quiet allow.
        if (disposedNoticed) return Promise.resolve(deliverable(signal, { action: "allow" }));
        disposedNoticed = true;
        return Promise.resolve(deliverable(signal, { action: "allow", userMessage: boundedUserMessage([DISPOSED_NOTICE]) }));
      }
      if (currentSessionId !== undefined && currentSessionId !== request.sessionId
        && deps.recovery?.verified(currentSessionId) && !deps.recovery.verified(request.sessionId)) {
        trace.note("rejected", "identity-change");
        return Promise.resolve({ action: "allow", userMessage: "review gate: hook did not match the active provider conversation; this turn was not reviewed" });
      }
      retirePreviousConversation(request.sessionId);
      // A conversation id is a directory name here (raw checkpoint store), so
      // an unsafe one never captures and never opens a window at all.
      if (!isSafeCheckpointSessionId(request.sessionId)) {
        trace.note("unavailable", "invalid");
        // #736 U19: an id that cannot be a checkpoint directory is not going to
        // become one, so this is said once per coordinator and every later
        // request of any id answers the same quiet allow.
        if (unsafeSessionNoticed) {
          return Promise.resolve(deliverable(signal, { action: "allow" }));
        }
        unsafeSessionNoticed = true;
        return Promise.resolve(deliverable(signal, { action: "allow", userMessage: boundedUserMessage([UNSAFE_SESSION_NOTICE]) }));
      }
      const c = route(request.sessionId);
      if (deps.recovery && !c.storage && !c.runLocal) {
        return resumeRequest(c, deps.recovery, request, signal, captureScope, conflictsWithLiveTurn, trace);
      }
      if (c.durableWindow && !deps.recovery?.verified(c.sessionId)) {
        trace.note("rejected", "identity-change");
        return Promise.resolve({ action: "allow",
          userMessage: "review gate: conversation identity is unconfirmed; the pending review was not resumed" });
      }
      return handleRequest(c, request, signal, captureScope, conflictsWithLiveTurn, trace);
    } catch (error) {
      trace.note("failed", "error");
      return Promise.resolve({
        action: "allow",
        userMessage: boundedUserMessage([automaticReviewFailureNotice({
          kind: "failure", phase: request.event === "UserPromptSubmit" ? "prompt" : "review", error,
        })]),
      });
    }
  }

  const unsubscribeEvidenceSettings = deps.subscribeEvidenceSettings?.(onEvidenceSettingsSaved);
  return {
    onEvidenceSettingsSaved,
    parentReview,
    notePeerMessage(sessionId, text, current) {
      if (disposed || !current()) return;
      const config = deps.readConfig();
      if (!config || !primaryReviewEnabled(config)) return;
      const message = incomingPeerEvidence(text);
      const c = conversations.get(sessionId);
      if (c && !c.closed && sessionId === currentSessionId && admitPeerMessage(c, message, false)) return;
      awaitingArm.push({ sessionId, message, current });
    },
    noteAcceptedUserSteer(sessionId, turnId) {
      if (deps.backend === "codex" && currentSessionId === sessionId) {
        const conversation = conversations.get(sessionId);
        if (!conversation || conversation.closed || disposed) return;
        logAcceptedSteer(deps, sessionId, turnId);
        if (conversation.interruptForPrompt) conversation.interruptForPrompt(turnId);
        else if (conversation.observations.armedTurn() === turnId) conversation.pendingUserTurn = turnId;
      }
    },
    onReviewRequest(...hook) {
      const [request, signal] = hook;
      const trace = new NativeReviewTrace(deps, request);
      const reply = dispatchRequest(trace, ...hook);
      // Observed beside the reply, never in front of it.
      void reply.then(verdict => trace.answer(verdict, signal.aborted), () => trace.answer(undefined, signal.aborted));
      return reply;
    },

    noteToolObservation(observation) {
      if (disposed || currentSessionId === undefined || observation.sessionId !== currentSessionId) return;
      const conversation = conversations.get(currentSessionId);
      if (conversation === undefined || conversation.closed) return;
      // Provider status can temporarily lose proof before a matching event
      // restores it. Keep intake on this exact live conversation; publication
      // and review still require proof, and no other conversation can use it.
      // readConfig synchronously reads and validates persisted settings. Keep it
      // at the held boundaries, not on the high-frequency observation path:
      // Off/unreadable retires the window before the next Stop can promote it.
      const unclaimedTurn = isNativeObservationId(observation.turnId)
        && !observationScopes.has(JSON.stringify([currentSessionId, observation.turnId]));
      const queued = conversation.queuedClaude;
      if (unclaimedTurn && queued && !queued.checking && queued.window === conversation.state.reviewWindow) {
        queued.observations.push(observation);
        return;
      }
      const delta = conversation.observations.note(conversation.state.reviewWindow, observation, unclaimedTurn);
      saveIntakeActivity(conversation, delta);
    },

    noteToolObservationGap(sessionId, turnId) {
      if (disposed || currentSessionId === undefined || sessionId !== currentSessionId
        || (turnId !== undefined && !isNativeObservationId(turnId))) return;
      const conversation = conversations.get(currentSessionId);
      if (conversation === undefined || conversation.closed) return;
      const delta = conversation.observations.noteGap(conversation.state.reviewWindow, turnId);
      saveIntakeActivity(conversation, delta);
    },

    noteToolActivity(sessionId, activity) {
      activityTracked = true;
      if (disposed) return;
      const conversation = conversations.get(sessionId);
      toolActivity.set(sessionId, activityCount(sessionId) + 1);
      if (activity.completion !== undefined
        && !isCorrectionProgress({ toolName: activity.toolName, isError: activity.completion === "failed" })) {
        discoveryActivity.set(sessionId, discoveryCount(sessionId) + 1);
      }
      saveIntakeActivity(conversation);
    },

    get activityTracked(): boolean {
      return activityTracked;
    },

    async dispose() {
      disposed = true;
      awaitingArm.length = 0;
      unsubscribeEvidenceSettings?.();
      const shutdown = new Error("review gate: the host session ended");
      for (const controller of inFlight) controller.abort(shutdown);
      const owned = [...conversations.values()];
      for (const conversation of owned) {
        conversation.closed = true;
        if (!conversation.storage) conversation.observations.close(true);
      }
      conversations.clear();
      // Every in-flight review settles on its own chain before its artifacts go.
      await Promise.all(owned.map((conversation) => conversation.chain.catch(() => undefined)));
      let unreviewedConversations = 0;
      for (const conversation of owned) {
        if (conversation.state.reviewWindow?.baseline) unreviewedConversations += 1;
        await detach(conversation);
      }
      // A superseded conversation's release may still be in flight; it owns
      // descriptors too, and nothing this module created is left behind.
      await Promise.all([...pendingReleases]);
      toolActivity.clear();
      discoveryActivity.clear();
      observationScopes.clear();
      return { unreviewedConversations };
    },
  };
}
