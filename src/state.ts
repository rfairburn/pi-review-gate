import type { ChangedFile, WorkspaceSnapshot } from "./capture";
import type { CorrectionFeedbackMarker } from "./correction-feedback";
import type { GitCheckpointDescriptor } from "./git-checkpoint";
import type { ReviewCheckpointDescriptor, ReviewCheckpointScope } from "./review-checkpoint";
import {
  createEvidenceState,
  armEvidenceExchangeWindow,
  evidenceEventsSince,
  recordAcceptedReviewerQuestion as recordAcceptedQuestionEvidence,
  type AcceptedReviewerQuestion,
  type EvidenceEvent,
  type EvidenceState,
} from "./evidence";
import type { ReviewerSession } from "./adapters/types";
import type { ReviewResult } from "./schema";
import type { TokenUsage } from "./usage";
import {
  automaticReviewEnabled,
  configWithReviewers,
  frozenReviewerSelection,
  rememberDuplicateReviewerSelections,
  rememberUnresolvedReviewerSelections,
  resolveReviewers,
  type ReviewGateConfig,
} from "./config";
import { reviewCheckpointDescriptorIdentity, reviewerSelectionDigest } from "./session-state";

export type ReviewFeedbackSource = "automatic" | "manual";
export type ReviewFeedbackDisposition =
  | "sent_for_correction"
  | "sent_for_observation"
  | "sent_at_cap"
  | "sent_review_error"
  | "held_then_sent";

/**
 * Typed review baseline. A window (and its active exchange) is reviewed
 * against one unified durable checkpoint. Snapshot and legacy Git variants
 * remain typed only while the primary adapter is being replaced; new parent
 * snapshot-backed review windows use `checkpoint`. Tool-only windows use an
 * explicit `tool` basis, never a fabricated empty snapshot. A window never
 * mixes baseline kinds; a recovery replaces both window/exchange bases together.
 */
export type ReviewBaseline =
  | { kind: "tool"; cwd: string; capturedAt: string; fallback?: true }
  /** `exchangeUnmeasured`: earlier responses are not in this snapshot, so it cannot show one response's own delta (#1286). */
  | { kind: "snapshot"; snapshot: WorkspaceSnapshot; exchangeUnmeasured?: true }
  | { kind: "git"; descriptor: GitCheckpointDescriptor; cwd: string; capturedAt: string }
  | { kind: "checkpoint"; descriptor: ReviewCheckpointDescriptor; cwd: string; capturedAt: string; toolOnlyHistory?: true };

/** The Git checkpoint variant of a typed review baseline. */
export type GitCheckpointBaseline = Extract<ReviewBaseline, { kind: "git" }>;
export type UnifiedReviewBaseline = Extract<ReviewBaseline, { kind: "checkpoint" }>;

/** Wrap a completed workspace capture as the snapshot variant of a typed review baseline. */
export function snapshotReviewBaseline(snapshot: WorkspaceSnapshot): ReviewBaseline {
  return { kind: "snapshot", snapshot };
}

/**
 * Discriminate a typed review baseline from a raw workspace snapshot at the
 * value level (review inputs accept both). A snapshot never carries a `kind`
 * discriminator, so only the explicit typed variants match.
 */
export function isReviewBaseline(value: unknown): value is ReviewBaseline {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "snapshot" || kind === "git" || kind === "checkpoint" || kind === "tool";
}

/**
 * Narrow a typed review baseline to its workspace snapshot for consumers that
 * require a snapshot (delegated execution bookkeeping and other paths not yet
 * wired for Git baselines). Rather than comparing against an empty
 * pseudo-snapshot or silently dropping the Git state, this throws a clear
 * fail-closed error.
 */
export function snapshotOfReviewBaseline(baseline: ReviewBaseline | undefined): WorkspaceSnapshot | undefined {
  if (baseline === undefined) return undefined;
  if (baseline.kind !== "snapshot") {
    throw new Error(
      `review gate: this consumer requires a workspace-snapshot baseline but the review window holds a ${baseline.kind === "tool" ? "tool-only evidence" : baseline.kind === "git" ? "Git checkpoint" : "unified checkpoint"} baseline; refusing to fall back to a synthetic snapshot`,
    );
  }
  return baseline.snapshot;
}

export interface ReviewWindow {
  id: number;
  startedAt: string;
  requestHistory: UserRequestContext[];
  correctionCycles: number;
  lastCappedFollowUp?: string;
  lastCorrectionFeedback?: CorrectionFeedbackMarker;
  baseline?: ReviewBaseline;
  evidence: EvidenceState;
  reviewHistory: ReviewFeedbackContext[];
  exchanges: ReviewExchangeContext[];
  activeExchange?: ActiveReviewExchange;
  /**
   * #758: the forward-only boundary of a Git-loss replacement basis that was
   * adopted with no live exchange to complete. The boundary normally lives on
   * the completed gap exchange as `activityCutoff`; with no exchange to close
   * there is nothing to mark, so the window carries the last allocated exchange
   * sequence at adoption (`0` when the window had none). This marks snapshot
   * coverage, not which tool calls count since the last review. It never
   * relabels a previously measured exchange's classification or patch, and
   * a recorded snapshot pass retires it together with the exchange markers.
   */
  forwardOnlyGap?: number;
  nextExchangeSequence: number;
  bundleDir?: string;
  nextReviewSequence: number;
  reviewerSessions: Map<string, ReviewerSession>;
  retainBundleAfterClose: boolean;
  nextExchangeRequestIndex: number;
  reviewConfig?: ReviewGateConfig;
  /** Correction cap this window was frozen with before a restart. The next
   * freeze applies it over the live setting, so the window keeps the budget
   * its earlier corrections were counted against. */
  restoredMaxCorrectionCycles?: number;
}

export interface ActiveReviewExchange {
  /** Unlike the request history offset, this survives a checkpoint advance. */
  passResponseUserJoined?: true;
  /** A subsequent prompt arrived before a tool-active pass response settled. */
  interruptedPassNextSequence?: number;
  subsequentDiscoveryActivity?: true;
  /** A confirmed landing whose paths were not absorbed into the baseline. */
  landedWork?: true;
  /** Tool activity without retaining discovery arguments or results. */
  discoveryActivity?: true;
  sequence: number;
  startedAt: string;
  /** Same-kind invariant: when both this and the window baseline are set, they hold the same baseline kind. */
  baseline?: ReviewBaseline;
  evidenceEventStart: number;
  assistantSummaryStart: number;
  requestHistoryStart: number;
  causedByReviewSequence?: number;
  causedByReviewVerdict?: ReviewResult["verdict"];
  reviewResponseMode?: "correction" | "observation" | "deferred";
}

export interface ReviewExchangeContext {
  /** Window-relative change identity survives both a different response
   * baseline and sidecar persistence that strips file contents. */
  windowChangeDigest?: string;
  quietPassResponse?: true;
  /** Hosted tool count at settlement, separate from the verdict watermark. */
  reportedActivity?: number;
  /** History length when an automatic assessment became due. Only a
   * recorded review spends it, not completing the exchange or starting a reviewer. */
  reviewDueAtHistoryLength?: number;
  landedWork?: true;
  discoveryActivity?: true;
  /** Tool-active workspace change awaiting the end of a review pause. */
  pausedToolDelta?: true;
  sequence: number;
  startedAt: string;
  endedAt: string;
  workspaceChanges: ChangedFile[];
  sideEffectChanges: ChangedFile[];
  workspacePatch: string;
  sideEffectPatch: string;
  evidenceEvents: EvidenceEvent[];
  assistantSummaries: string[];
  userRequests: UserRequestContext[];
  causedByReviewSequence?: number;
  causedByReviewVerdict?: ReviewResult["verdict"];
  reviewResponseMode?: "correction" | "observation" | "deferred";
  /** #758: boundary for forward-only snapshot coverage, not tool eligibility. */
  activityCutoff?: true;
  /** Affirmative tool capture from a committed Git-loss gap, not a verdict. */
  capturedGapPassActivity?: true;
  actingUsage?: TokenUsage;
}

export interface ReviewGateState {
  nextReviewWindowId: number;
  reviewWindow?: ReviewWindow;
  lastQuestionWindow?: ReviewWindow;
  /** Runtime-only ownership registry used to remove superseded bundles at application shutdown. */
  ownedBundleDirs: Set<string>;
  pendingAcceptedReviewerQuestions: AcceptedReviewerQuestion[];
  reviewsPaused: boolean;
  reviewInProgress: boolean;
  /**
   * Runtime-only exact ownership token of the active automatic review run
   * (native session cards). Never persisted or restored; it is released with
   * exactly its own run and a reset cannot release a newer incarnation's run.
   */
  reviewActivityToken?: string;
  queuedUserInputsDuringReview: string[];
  pendingModelDeliveries: PendingModelDelivery[];
  /**
   * Runtime-only trusted raw-checkpoint scope for the live Pi session (#301):
   * the live session id plus Pi's resolved agent-data directory. Set from the
   * live session context at session_start; never persisted or restored.
   */
  checkpointScope?: ReviewCheckpointScope;
  /**
   * Runtime-only (#465): an eligible Primary snapshot capture failed with
   * fallback On, so Primary acts as Tools only for the rest of this session.
   * Never persisted, restored, or written to configuration; reset at session
   * boundaries with the rest of the session state.
   */
  primarySnapshotFallback?: boolean;
}

export interface PendingModelDelivery {
  deliveryId: string;
  kind: "review_transmission" | "review_authorization" | "reviewer_answer" | "queued_user_input";
  channel: "follow_up" | "steer" | "stop_hook";
  /** Provider-owned Stop identity. Absence never authorizes a recovered send. */
  hookTurn?: string;
  message: string;
  status: "queued" | "dispatching" | "delivered" | "uncertain" | "cancelled";
  invocationDir?: string;
  action?: "correction_required" | "passed" | "deferred" | "review_error";
  createdAt: string;
  dispatchStartedAt?: string;
  deliveredAt?: string;
  diagnostic?: string;
  /** #758: the review context a guarded automatic transmission belongs to. The
   * live ownership callback cannot survive a restart, so a recovered dispatch
   * re-checks this identity against the restored window before anything is sent. */
  reviewContext?: { windowId: number; exchangeSequence: number };
  /** The capped review a genuine user prompt answers when that prompt is held
   * after the cap. Release may resume correction only while the same window
   * still holds this review's capped feedback. */
  cappedUserPrompt?: { windowId: number; reviewSequence: number };
}

export interface UserRequestContext {
  sequence: number;
  phase: "initial" | "mid_run";
  text: string;
}

export interface ReviewFeedbackContext {
  sequence: number;
  source: ReviewFeedbackSource;
  disposition: ReviewFeedbackDisposition;
  verdict: ReviewResult["verdict"];
  reviewerResults: ReviewResult[];
}

export function createState(): ReviewGateState {
  return {
    nextReviewWindowId: 1,
    ownedBundleDirs: new Set(),
    pendingAcceptedReviewerQuestions: [],
    reviewsPaused: false,
    reviewInProgress: false,
    queuedUserInputsDuringReview: [],
    pendingModelDeliveries: [],
  };
}

function appendUserRequest(state: ReviewGateState, text: string): void {
  const window = state.reviewWindow ?? openReviewWindow(state);
  // The first new request ends the automatic response's own activity, even
  // when it steers a running turn. A subsequent interruption cannot move it.
  const active = window.activeExchange;
  if (active?.causedByReviewVerdict === "pass" && !active.passResponseUserJoined) {
    active.passResponseUserJoined = true;
    if (active.requestHistoryStart === window.requestHistory.length && (active.discoveryActivity
      || window.evidence.events.some(event => event.exchangeSequence === active.sequence && event.phase === "tool_call"))) {
      active.interruptedPassNextSequence = window.evidence.nextSequence;
    }
  }
  if (window.requestHistory.length === 0) {
    window.requestHistory.push({
      sequence: 1,
      phase: "initial",
      text,
    });
  } else {
    window.requestHistory.push({
      sequence: window.requestHistory.length + 1,
      phase: "mid_run",
      text,
    });
  }
}

export function rememberUserRequest(state: ReviewGateState, request: string): void {
  const text = request.trim();
  if (!text) return;
  appendUserRequest(state, text);
}

/** Records a hosted startup prompt verbatim, including its requested whitespace. */
export function rememberUserRequestVerbatim(state: ReviewGateState, request: string): void {
  if (!request) return;
  appendUserRequest(state, request);
}

export function beginAgentRun(state: ReviewGateState): "new" | "continuation" {
  const window = state.reviewWindow ?? openReviewWindow(state);
  if (!window.activeExchange) {
    const feedback = [...window.reviewHistory].reverse().find((item) => reviewResponseMode(item.disposition) !== undefined);
    window.activeExchange = {
      sequence: window.nextExchangeSequence++,
      startedAt: new Date().toISOString(),
      evidenceEventStart: armEvidenceExchangeWindow(window.evidence),
      assistantSummaryStart: window.evidence.finalAssistantSummaries.length,
      requestHistoryStart: window.nextExchangeRequestIndex,
      ...(feedback?.verdict === "pass" && window.requestHistory.length > window.nextExchangeRequestIndex
        ? { passResponseUserJoined: true as const } : {}),
      causedByReviewSequence: feedback?.sequence,
      causedByReviewVerdict: feedback?.verdict,
      reviewResponseMode: feedback ? reviewResponseMode(feedback.disposition) : undefined,
    };
  }
  return window.baseline ? "continuation" : "new";
}

/**
 * Same-kind invariant guard for snapshot-input mutation helpers: a window
 * that already holds a Git checkpoint baseline (restored from a v3 sidecar)
 * must never be layered with a workspace-snapshot baseline — mixing kinds in
 * one window would make the next restore fail closed. Refuse explicitly.
 */
function assertNoGitBaselineConflict(window: ReviewWindow, context: string): void {
  if ((window.baseline && window.baseline.kind !== "snapshot")
    || (window.activeExchange?.baseline && window.activeExchange.baseline.kind !== "snapshot")) {
    throw new Error(
      `review gate: ${context}: the review window already holds a checkpoint baseline; refusing to mix baseline kinds with a workspace-snapshot baseline`,
    );
  }
}

/**
 * Same-kind invariant for typed-baseline mutation helpers: a window that
 * already holds one baseline kind must never be layered with the other —
 * mixing kinds in one window would make the next restore fail closed.
 */
function assertNoMixedBaselineKind(window: ReviewWindow, incoming: ReviewBaseline, context: string): void {
  for (const existing of [window.baseline, window.activeExchange?.baseline]) {
    if (existing && existing.kind !== incoming.kind) {
      throw new Error(
        `review gate: ${context}: the review window already holds a ${existing.kind} baseline; refusing to mix baseline kinds with an ${incoming.kind} baseline`,
      );
    }
  }
}

export function setReviewWindowCheckpointBaseline(state: ReviewGateState, baseline: UnifiedReviewBaseline | Extract<ReviewBaseline, { kind: "tool" }>): void {
  const window = state.reviewWindow ?? openReviewWindow(state);
  assertNoMixedBaselineKind(window, baseline, "setReviewWindowCheckpointBaseline");
  window.baseline ??= baseline;
  if (window.activeExchange && !window.activeExchange.baseline) {
    window.activeExchange.baseline = window.baseline;
  }
}

export function setReviewWindowBaseline(state: ReviewGateState, baseline: WorkspaceSnapshot): void {
  const window = state.reviewWindow ?? openReviewWindow(state);
  assertNoGitBaselineConflict(window, "setReviewWindowBaseline");
  window.baseline ??= snapshotReviewBaseline(baseline);
  if (window.activeExchange && !window.activeExchange.baseline) {
    window.activeExchange.baseline = snapshotReviewBaseline(baseline);
  }
}

/**
 * Arm the feedback/response exchange with the reviewed after-baseline.
 * Accepts either variant of a typed review baseline (or a raw completed
 * snapshot, wrapped here): for a Git checkpoint review this is the single
 * frozen after-checkpoint descriptor the review settled against, and storing
 * it on the exchange is what transfers ownership of its pin to the persisted
 * window state (a later lifecycle slice owns save-before-release).
 */
export function armReviewResponseExchange(state: ReviewGateState, reviewedBaseline: WorkspaceSnapshot | ReviewBaseline,
  authorizedFeedback?: ReviewFeedbackContext): void {
  beginAgentRun(state);
  const window = state.reviewWindow;
  const active = state.reviewWindow?.activeExchange;
  if (!active || !window) {
    return;
  }
  const baseline = isReviewBaseline(reviewedBaseline) ? reviewedBaseline : snapshotReviewBaseline(reviewedBaseline);
  assertNoMixedBaselineKind(window, baseline, "armReviewResponseExchange");
  active.baseline ??= baseline;
  const feedback = authorizedFeedback ?? [...window.reviewHistory].reverse().find((item) => reviewResponseMode(item.disposition) !== undefined);
  if (feedback) {
    active.causedByReviewSequence = feedback.sequence;
    active.causedByReviewVerdict = feedback.verdict;
    active.reviewResponseMode = reviewResponseMode(feedback.disposition);
  }
}

export function activeExchangeHasBaseline(state: ReviewGateState): boolean {
  return Boolean(state.reviewWindow?.activeExchange?.baseline);
}

export function activeExchangeBaseline(state: ReviewGateState): ReviewBaseline | undefined {
  return state.reviewWindow?.activeExchange?.baseline;
}

export function freezeReviewWindowConfig(state: ReviewGateState, config: ReviewGateConfig, scopedModels: string[] = []): ReviewGateConfig {
  const window = state.reviewWindow ?? openReviewWindow(state);
  return freezeWindowConfig(window, config, scopedModels);
}

function freezeWindowConfig(window: ReviewWindow, config: ReviewGateConfig, scopedModels: string[] = []): ReviewGateConfig {
  if (window.reviewConfig) {
    return window.reviewConfig;
  }
  const resolution = resolveReviewers(config, scopedModels);
  // Unresolvable or duplicated selections are not a hard selection error:
  // they produce explicit bounded outcomes at run time while every resolvable
  // reviewer still runs. The frozen config materializes only the resolvable
  // subset, so the unresolved selections are remembered beside it.
  const frozen = configWithReviewers(
    config,
    frozenReviewerSelection(config, resolution),
    automaticReviewEnabled(config, scopedModels),
  );
  if (window.restoredMaxCorrectionCycles !== undefined) frozen.maxCorrectionCycles = window.restoredMaxCorrectionCycles;
  rememberUnresolvedReviewerSelections(frozen, resolution.unknownIds);
  rememberDuplicateReviewerSelections(frozen, resolution.duplicateEnabledIds);
  window.reviewConfig = frozen;
  return window.reviewConfig;
}

/**
 * Reconcile an already-frozen review window to the current reviewer selection
 * after an in-session settings change. Only the reviewer selection (and its
 * enabled flag) is replaced: evidence-affecting frozen settings (snapshot and
 * patch limits, timeouts) and every captured baseline, evidence event, and
 * completed history entry are preserved untouched. The previous frozen config
 * object is never mutated, so an invocation that already started under it
 * keeps the exact selection it began with.
 */
export function reconcileWindowReviewerSelection(
  window: ReviewWindow,
  config: ReviewGateConfig,
  scopedModels: string[] = [],
): boolean {
  if (!window.reviewConfig) {
    // Not frozen yet: the next freeze already uses the current configuration.
    return false;
  }
  const resolution = resolveReviewers(config, scopedModels);
  const reconciled = configWithReviewers(
    window.reviewConfig,
    frozenReviewerSelection(config, resolution),
    automaticReviewEnabled(config, scopedModels),
  );
  rememberUnresolvedReviewerSelections(reconciled, resolution.unknownIds);
  rememberDuplicateReviewerSelections(reconciled, resolution.duplicateEnabledIds);
  window.reviewConfig = reconciled;
  return true;
}

export interface RestoredReviewConfigReconciliation {
  /** Number of persisted windows re-frozen against the current configuration. */
  windows: number;
  /** Number of reviewers the effective reconciled configuration resolves to. */
  reviewers: number;
  /** True when the persisted state was saved under a different review configuration, or its saved selection is absent and therefore unverifiable (treated as changed). */
  configurationChanged: boolean;
}

/**
 * Reconcile restored review windows onto the current reviewer configuration.
 *
 * Persisted windows never carry their frozen reviewer configuration; they are
 * re-frozen against the live settings here. The one frozen setting they do
 * carry is the correction cap, which stays in force over the live setting so a
 * restart neither extends nor shortens the window's remaining budget; sidecars
 * without it fall back to the live setting. When the persisted digest differs
 * from the reconciled one, the settings changed between save and restore: the
 * preserved baseline, evidence, and completed history are kept untouched and
 * reviewed with the current configuration instead of being blocked or
 * cleared. Old-only sidecars whose persisted windows lack a selection digest
 * never reach this point: the store rejects them during restore before any
 * state is applied (no upgrade-on-read). If a missing digest does reach the
 * comparison anyway, it fails closed as changed rather than assuming a
 * match.
 */
export function reconcileRestoredReviewWindows(
  state: ReviewGateState,
  restored: { reviewerSelectionDigest?: string },
  config: ReviewGateConfig,
  scopedModels: string[] = [],
): RestoredReviewConfigReconciliation {
  let windows = 0;
  for (const window of [state.reviewWindow, state.lastQuestionWindow]) {
    if (!window) continue;
    freezeWindowConfig(window, config, scopedModels);
    windows += 1;
  }
  const effective = state.reviewWindow?.reviewConfig ?? state.lastQuestionWindow?.reviewConfig;
  let configurationChanged = false;
  if (effective !== undefined) {
    // The store rejects restored state whose persisted windows lack a
    // selection digest, so this comparison is total on every production
    // path; a missing digest here fails closed as changed.
    configurationChanged = restored.reviewerSelectionDigest !== reviewerSelectionDigest(effective);
  }
  return {
    windows,
    reviewers: effective ? resolveReviewers(effective).reviewers.length : 0,
    configurationChanged,
  };
}

export function checkpointReviewWindow(state: ReviewGateState, snapshot: WorkspaceSnapshot): void {
  const window = state.reviewWindow;
  if (!window) {
    return;
  }
  assertNoGitBaselineConflict(window, "checkpointReviewWindow");
  window.baseline = snapshotReviewBaseline(snapshot);
  if (window.activeExchange) {
    window.activeExchange.baseline = snapshotReviewBaseline(snapshot);
    window.activeExchange.evidenceEventStart = armEvidenceExchangeWindow(window.evidence);
    window.activeExchange.assistantSummaryStart = window.evidence.finalAssistantSummaries.length;
    window.activeExchange.requestHistoryStart = window.requestHistory.length;
  }
}

interface ExchangeCompletionInput {
  workspaceChanges: ChangedFile[];
  sideEffectChanges: ChangedFile[];
  workspacePatch: string;
  sideEffectPatch: string;
  actingUsage?: TokenUsage;
  activityCutoff?: true;
}

export function completeActiveExchange(window: ReviewWindow, input: ExchangeCompletionInput): ReviewExchangeContext | undefined {
  return prepareActiveExchangeCompletion(window, input)?.commit();
}

/**
 * Build the completed-exchange record for the active exchange WITHOUT mutating
 * the window. A settlement that may still be cancelled or refused — the staged
 * Git-loss transition — uses this so no provisional completion is ever visible
 * to session persistence or to another owner, and commits that exact record
 * only after its own ownership recheck. `commit()` refuses if the active
 * exchange is no longer the one this record was prepared from.
 */
export function prepareActiveExchangeCompletion(
  window: ReviewWindow,
  input: ExchangeCompletionInput,
): { exchange: ReviewExchangeContext; commit(): ReviewExchangeContext } | undefined {
  const active = window.activeExchange;
  if (!active) {
    return undefined;
  }
  const requestEnd = window.requestHistory.length;
  const exchange: ReviewExchangeContext = {
    sequence: active.sequence,
    startedAt: active.startedAt,
    endedAt: new Date().toISOString(),
    workspaceChanges: input.workspaceChanges,
    sideEffectChanges: input.sideEffectChanges,
    workspacePatch: input.workspacePatch,
    sideEffectPatch: input.sideEffectPatch,
    ...(active.discoveryActivity ? { discoveryActivity: true as const } : {}),
    ...(active.landedWork ? { landedWork: true as const } : {}),
    evidenceEvents: evidenceEventsSince(window.evidence, active.evidenceEventStart),
    assistantSummaries: window.evidence.finalAssistantSummaries.slice(active.assistantSummaryStart),
    userRequests: window.requestHistory.slice(active.requestHistoryStart, requestEnd).map((request) => ({ ...request })),
    causedByReviewSequence: active.causedByReviewSequence,
    causedByReviewVerdict: active.causedByReviewVerdict,
    reviewResponseMode: active.reviewResponseMode,
    activityCutoff: input.activityCutoff,
    actingUsage: input.actingUsage,
  };
  return {
    exchange,
    commit() {
      if (window.activeExchange !== active) throw new Error("review gate: exchange ownership changed before completion");
      window.exchanges.push(exchange);
      window.nextExchangeRequestIndex = requestEnd;
      window.activeExchange = undefined;
      return exchange;
    },
  };
}

export function hasPendingReviewActivity(window: ReviewWindow): boolean {
  return window.exchanges.some(exchange => exchange.reviewDueAtHistoryLength === window.reviewHistory.length);
}

// An intervening reviewer error reports no decision on the capped findings.
// Keep the original sequence for held prompts and the resumed correction.
function capBehindErrors(window: ReviewWindow): ReviewFeedbackContext | undefined {
  for (let i = window.reviewHistory.length - 1; i >= 0; i--) {
    const item = window.reviewHistory[i]!;
    if (item.verdict === "error") continue;
    return item.disposition === "held_then_sent" || (item.disposition === "sent_at_cap" && window.lastCappedFollowUp)
      ? item : undefined;
  }
  return undefined;
}

export function pendingCapSequence(window: ReviewWindow | undefined): number | undefined {
  return window?.lastCappedFollowUp ? capBehindErrors(window)?.sequence : undefined;
}

export function hasUnresolvedReview(window: ReviewWindow | undefined): boolean {
  if (!window) {
    return false;
  }
  return window.reviewHistory.at(-1)?.verdict === "needs_changes" || capBehindErrors(window) !== undefined;
}

/** Keep the same-root replacement until a recorded snapshot pass retires its
 * cutoff. `causedByReviewSequence` identifies the review that opened an exchange,
 * not the one that assessed it, so a Tools-only pass must not end this: only the
 * recorded snapshot pass removes the cutoff, and its own review sequence then
 * supplies the activity boundary. An unchanged settlement records no such pass,
 * so closing the window there would arm a fresh baseline and silently absorb
 * everything written after the settlement. */
export function keepsForwardOnlyRawBasis(window: ReviewWindow, cwd: string): boolean {
  const basis = window.baseline;
  if (!(basis?.kind === "checkpoint" && basis.descriptor.kind === "raw" && basis.cwd === cwd)) return false;
  // The boundary sits on the completed gap exchange when there was one, and on
  // the window itself when the settlement had no live exchange to complete.
  return window.forwardOnlyGap !== undefined
    || window.exchanges.some((exchange) => exchange.activityCutoff === true);
}

export function closeReviewWindow(state: ReviewGateState, preserveForReviewerQuestions = false): void {
  rememberOwnedBundle(state, state.lastQuestionWindow);
  if (!preserveForReviewerQuestions) rememberOwnedBundle(state, state.reviewWindow);
  state.lastQuestionWindow = preserveForReviewerQuestions ? state.reviewWindow : undefined;
  state.reviewWindow = undefined;
}

export function clearReviewState(state: ReviewGateState): void {
  rememberOwnedBundle(state, state.reviewWindow);
  rememberOwnedBundle(state, state.lastQuestionWindow);
  for (const delivery of state.pendingModelDeliveries) {
    if (delivery.status !== "queued") continue;
    delivery.status = "cancelled";
    delivery.diagnostic = "The review state was explicitly cleared before this queued delivery was released.";
  }
  state.reviewWindow = undefined;
  state.lastQuestionWindow = undefined;
  state.pendingAcceptedReviewerQuestions.splice(0);
  state.queuedUserInputsDuringReview.splice(0);
  // #465: /review-clear is a user reset boundary for the session fallback; the
  // next prompt's ordinary capture follows the configured preference again.
  state.primarySnapshotFallback = undefined;
}

export function getReviewerQuestionWindow(state: ReviewGateState): ReviewWindow | undefined {
  return state.reviewWindow ?? state.lastQuestionWindow;
}

export function getCorrectionAttemptCount(window: ReviewWindow | undefined): number {
  return window?.reviewHistory.filter((feedback) =>
    feedback.disposition === "sent_for_correction" || feedback.disposition === "held_then_sent"
  ).length ?? 0;
}

export function recordAcceptedReviewerQuestion(
  state: ReviewGateState,
  contextWindow: ReviewWindow | undefined,
  input: { question: string; acceptedAnswer: string },
): AcceptedReviewerQuestion {
  const window = contextWindow ?? state.reviewWindow ?? openReviewWindow(state);
  const accepted = recordAcceptedQuestionEvidence(window.evidence, input);
  if (!state.reviewWindow && window === state.lastQuestionWindow) {
    state.pendingAcceptedReviewerQuestions = window.evidence.acceptedReviewerQuestions.map((entry) => ({ ...entry }));
  }
  return accepted;
}

export function recordReviewerFeedback(
  state: ReviewGateState,
  input: {
    result: ReviewResult;
    reviewerResults?: ReviewResult[];
    reviewSequence?: number;
    source: ReviewFeedbackSource;
    disposition: ReviewFeedbackDisposition;
    /** Display labels of the configuration that actually ran this review. */
    displayLabels?: Record<string, string>;
  },
): void {
  const window = state.reviewWindow;
  if (!window) {
    return;
  }
  window.reviewHistory.push({
    sequence: input.reviewSequence ?? window.reviewHistory.length + 1,
    source: input.source,
    disposition: input.disposition,
    verdict: input.result.verdict,
    reviewerResults: (input.reviewerResults ?? [input.result]).map((result) => {
      const cloned = cloneReviewResult(result);
      // Snapshot the label of the configuration that actually ran this
      // reviewer so completed history stays attributable after the window's
      // configuration is reconciled to newer settings. Unknown ids keep an
      // honest missing label rather than an invented one.
      if (cloned.displayLabel === undefined) {
        const label = input.displayLabels?.[result.reviewerId];
        if (typeof label === "string" && label.length > 0) cloned.displayLabel = label;
      }
      return cloned;
    }),
  });
}

export function recordReviewerFeedbackAndArmExchange(
  state: ReviewGateState,
  input: {
    result: ReviewResult;
    reviewerResults?: ReviewResult[];
    reviewSequence?: number;
    source: ReviewFeedbackSource;
    disposition: ReviewFeedbackDisposition;
    /** The reviewed after-baseline (snapshot or Git checkpoint) the response exchange reviews against. */
    reviewedBaseline: WorkspaceSnapshot | ReviewBaseline;
    /** True only when the recorded review actually compared workspace snapshots. */
    snapshotCompared?: boolean;
    displayLabels?: Record<string, string>;
  },
): void {
  recordReviewerFeedback(state, input);
  armReviewResponseExchange(state, input.reviewedBaseline);
  const window = state.reviewWindow;
  // A pass or new findings supersede an earlier cap. A reviewer failure
  // cannot resolve those findings or consume the user's continuation.
  if (window && input.result.verdict !== "error") window.lastCappedFollowUp = undefined;
  const basis = window?.baseline;
  if (window && input.snapshotCompared && input.result.verdict === "pass"
    && basis?.kind === "checkpoint" && basis.descriptor.kind === "raw") {
    // The recorded snapshot pass now separates earlier activity from its response.
    // Keep the loss note and gap artifacts; retire only the snapshot boundary.
    for (const exchange of window.exchanges) delete exchange.activityCutoff;
    delete window.forwardOnlyGap;
  }
}

export function markCappedFeedbackSent(
  state: ReviewGateState,
): ReviewFeedbackContext | undefined {
  const history = state.reviewWindow?.reviewHistory;
  if (!history) {
    return;
  }
  const feedback = [...history].reverse().find((item) =>
    item.disposition === "sent_at_cap"
  );
  if (feedback) {
    feedback.disposition = "held_then_sent";
  }
  return feedback;
}

/**
 * Resume a top-level correction that was deferred at its cap: the capped
 * feedback becomes sent, the marker is consumed, the correction budget starts
 * over, and the response exchange becomes a correction response. The caller
 * must already have established genuine user authorization; automated input and
 * subtask caps never reach this. Only a cap deferral sets `lastCappedFollowUp`,
 * so a repeated-no-progress deferral resumes nothing here.
 *
 * Without `responseBaseline` the exchange keeps its own retained basis. With
 * one, the exchange is rebased onto it. If arming fails, the authorization is
 * undone so a retry can still continue, and the error is rethrown; the caller
 * owns any checkpoint it captured that never entered window state.
 *
 * Returns undefined, changing nothing, when no capped feedback is held.
 */
export function continueCappedCorrection(
  state: ReviewGateState,
  config: ReviewGateConfig,
  responseBaseline?: ReviewBaseline,
): { followUp: string; notice: string; feedback: ReviewFeedbackContext | undefined } | undefined {
  const window = state.reviewWindow;
  const followUp = window?.lastCappedFollowUp;
  if (!window || !followUp) return undefined;
  // The window's own frozen budget is what its reviews were measured against,
  // not whatever settings say now.
  const { maxCorrectionCycles } = window.reviewConfig ?? config;
  const previousCycles = window.correctionCycles;
  const feedback = markCappedFeedbackSent(state);
  window.lastCappedFollowUp = undefined;
  window.correctionCycles = 0;
  try {
    // The cap transmission armed this exchange as a deferred response. Arming
    // again re-reads the feedback just marked sent and refreshes that mode.
    const basis = responseBaseline ?? window.activeExchange?.baseline ?? window.baseline;
    if (basis !== undefined) armReviewResponseExchange(state, basis, feedback);
    if (responseBaseline !== undefined) {
      if (!window.activeExchange) throw new Error("review gate: response exchange was not armed");
      // Arming keeps a basis the exchange already holds; the authorized
      // response is measured from the newly supplied one instead.
      window.activeExchange.baseline = responseBaseline;
    }
  } catch (error) {
    if (feedback) feedback.disposition = "sent_at_cap";
    window.lastCappedFollowUp = followUp;
    window.correctionCycles = previousCycles;
    throw error;
  }
  return {
    followUp,
    notice: `review gate: continuing review; correction budget reset to ${maxCorrectionCycles}`,
    feedback,
  };
}

export function buildRequestContext(
  state: ReviewGateState,
  window = state.reviewWindow,
  options: { priorFeedback?: "all" | "latest" } = {},
): string {
  if (!window) {
    return "No active review window or original request captured.";
  }

  const lines = [
    `Review window: ${window.id}`,
    `Review window started: ${window.startedAt}`,
    "",
    ...renderUserRequestContext(window),
  ];
  if (window.reviewHistory.length > 0) {
    lines.push(
      "",
      "Historical prior review feedback from this same review window:",
      "These findings describe earlier workspace states. Do not assume they remain unresolved; reconcile each one against the current workspace.",
    );
    const feedbackHistory = options.priorFeedback === "latest"
      ? window.reviewHistory.slice(-1)
      : window.reviewHistory;
    if (options.priorFeedback === "latest" && feedbackHistory[0]?.verdict === "error") {
      const cap = capBehindErrors(window);
      if (cap) feedbackHistory.unshift(cap);
    }
    for (const feedback of feedbackHistory) {
      lines.push(
        "",
        `Review ${feedback.sequence} (${feedback.source}; ${feedback.verdict}; ${formatDisposition(feedback.disposition)}):`,
      );
      if (feedback.reviewerResults.length > 0) {
        lines.push("Complete individual reviewer results delivered to the implementing model:");
        for (const reviewer of feedback.reviewerResults) {
          // Historical entries render with the label snapshotted at record
          // time, or their raw reviewer id when no identity was ever run or
          // persisted: synthesized outcomes (unavailable selections, gate
          // errors) ran no reviewer configuration, and superseded-format
          // sidecars never recorded one. Current configuration labels are
          // never consulted: a replaced reviewer that kept its id must not
          // re-label completed results.
          const displayLabel = reviewer.displayLabel ?? reviewer.reviewerId;
          lines.push(`- ${displayLabel} (${reviewer.verdict}): ${reviewer.summary}`);
          if (reviewer.guidance) {
            lines.push(`  Guidance: ${reviewer.guidance}`);
          }
          for (const finding of reviewer.findings) {
            const location = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
            lines.push(`  - ${finding.severity} ${location}: ${finding.issue} ${finding.recommendation}`);
          }
        }
      }
    }
  }

  return lines.join("\n");
}

function openReviewWindow(state: ReviewGateState): ReviewWindow {
  const carriedQuestions = state.pendingAcceptedReviewerQuestions.splice(0);
  rememberOwnedBundle(state, state.lastQuestionWindow);
  state.lastQuestionWindow = undefined;
  const evidence = createEvidenceState();
  evidence.acceptedReviewerQuestions.push(...carriedQuestions.map((entry, index) => ({
    ...entry,
    sequence: index + 1,
  })));
  const window: ReviewWindow = {
    id: state.nextReviewWindowId++,
    startedAt: new Date().toISOString(),
    requestHistory: [],
    correctionCycles: 0,
    evidence,
    reviewHistory: [],
    exchanges: [],
    nextExchangeSequence: 1,
    nextReviewSequence: 1,
    reviewerSessions: new Map(),
    retainBundleAfterClose: false,
    nextExchangeRequestIndex: 0,
  };
  state.reviewWindow = window;
  return window;
}

/** Enumerate live checkpoint owners once per descriptor (including exchange-only owners).
 * Callers must persist the state after a mutation before releasing any owner
 * no longer listed here; synchronous state mutations never release pins. */
export function ownedReviewCheckpointDescriptors(state: ReviewGateState): Array<{ cwd: string; descriptor: ReviewCheckpointDescriptor }> {
  const owned = new Map<string, { cwd: string; descriptor: ReviewCheckpointDescriptor }>();
  for (const window of [state.reviewWindow, state.lastQuestionWindow]) {
    for (const baseline of [window?.baseline, window?.activeExchange?.baseline]) {
      if (baseline?.kind !== "checkpoint") continue;
      const identity = reviewCheckpointDescriptorIdentity(baseline.cwd, baseline.descriptor);
      owned.set(identity, { cwd: baseline.cwd, descriptor: baseline.descriptor });
    }
  }
  return [...owned.values()];
}

function rememberOwnedBundle(state: ReviewGateState, window: ReviewWindow | undefined): void {
  if (window?.bundleDir) state.ownedBundleDirs.add(window.bundleDir);
}

function renderUserRequestContext(window: ReviewWindow): string[] {
  if (window.requestHistory.length === 0) {
    return ["No original request captured."];
  }
  if (window.requestHistory.length === 1) {
    return [window.requestHistory[0]?.text || "No original request captured."];
  }

  const initial = window.requestHistory.find((item) => item.phase === "initial") ?? window.requestHistory[0];
  const midRun = window.requestHistory.filter((item) => item !== initial);
  return [
    "Initial user request:",
    initial?.text ?? "No original request captured.",
    "",
    "Additional user guidance during the same review window:",
    ...midRun.map((item) => `${item.sequence}. ${item.text}`),
  ];
}

function formatDisposition(disposition: ReviewFeedbackDisposition): string {
  if (disposition === "sent_for_observation") {
    return "passing review prepared for the implementing model";
  }
  if (disposition === "sent_at_cap") {
    return "feedback prepared with correction deferred at the cap";
  }
  if (disposition === "sent_review_error") {
    return "review failure details prepared for the implementing model";
  }
  if (disposition === "sent_for_correction") {
    return "feedback prepared for correction";
  }
  if (disposition === "held_then_sent") {
    return "feedback held at the correction cap, then sent for correction";
  }
  return "reported without automatic correction";
}

function reviewResponseMode(
  disposition: ReviewFeedbackDisposition,
): ActiveReviewExchange["reviewResponseMode"] {
  if (disposition === "sent_for_correction" || disposition === "held_then_sent") {
    return "correction";
  }
  if (disposition === "sent_for_observation") {
    return "observation";
  }
  if (disposition === "sent_at_cap" || disposition === "sent_review_error") {
    return "deferred";
  }
  return undefined;
}

function cloneReviewResult(result: ReviewResult): ReviewResult {
  return {
    ...result,
    findings: result.findings.map((finding) => ({ ...finding })),
    usage: result.usage ? { ...result.usage } : undefined,
  };
}
