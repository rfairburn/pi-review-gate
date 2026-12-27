import { randomUUID } from "node:crypto";
import { automaticPrimaryReviewEnabled, type ReviewGateConfig } from "../config";
import { createCorrectionFeedbackMarker, isRepeatedNoProgressFeedback } from "../correction-feedback";
import { isCleanupUnconfirmed } from "../checkpoint/errors";
import { incomingPeerEvidence, isDiscoveryTool, rememberFinalAssistantSummary } from "../evidence";
import { SESSION_PEER_CUSTOM_TYPE } from "../session-host/session-peer-pi";
import { closePrimaryOperationBoundary, primaryEvidencePolicy, evidenceMethodNotice, isReviewableToolObservation, latchPrimarySnapshotFallback, toolReviewBaseline } from "../review-evidence";
import { clearReviewCheckpointFailure, describeReviewCheckpointFailure, initialReviewCheckpointFailure, isLocalReviewWarning, rememberReviewCheckpointFailure, reviewCheckpointFailureFor } from "../review-checkpoint-failure";
import { BackgroundProcessReadiness } from "../background-process-readiness";
import { type BackgroundShellController, type BackgroundShellLifecycleEvent } from "../background-shell";
import {
  createStatusTracker,
  extractContext,
  extractSignal,
  sendNotice,
  sendSteeringPrompt,
  sendTriggeredFollowUp,
  type StatusTracker,
} from "../pi";
import { collectPausedReviewExchange, ReviewerQuestionSupersededError, runReview, type PausedExchangeInput, type PausedExchangeOutcome, type ReviewRunOutput } from "../review";
import { captureReviewCheckpoint, releaseReviewCheckpoint } from "../review-checkpoint";
import { nameBlockers, ReviewReadinessController, withPendingResults, type ReviewReadiness } from "../review-readiness";
import { type ReviewCancellationCoordinator } from "../review-cancellation";
import { buildReviewAuthorizationMessage } from "../transmission";
import { recordReviewTransmissionPass, renderReviewTransmissionMessage, type ReviewTransmissionPass } from "../review-transmission-pass";
import {
  activeExchangeHasBaseline,
  beginAgentRun,
  buildRequestContext,
  closeReviewWindow,
  freezeReviewWindowConfig,
  getCorrectionAttemptCount,
  hasUnresolvedReview,
  keepsForwardOnlyRawBasis,
  rememberUserRequest,
  setReviewWindowCheckpointBaseline,
  type PendingModelDelivery,
  type ReviewGateState,
  type ReviewWindow,
} from "../state";
import { combineTokenUsage, extractPiUsageFromMessages, formatTokenUsage, type TokenUsage } from "../usage";
import { findTriggeringCustomMessage, type ScheduledOrchestratorTurnTracker } from "../scheduling/orchestrator-turn";
import { sendNoticeUnlessItThrows, sendNoticeWhileSessionActive } from "./diagnostics";
import { deliverAutomaticTransmission, queueAutomaticTransmission, releaseQueuedUserInputs } from "./pending-delivery";
import { automaticReviewFailureNotice, reviewerFailureNotice } from "../review-failure";
import { createReviewAbortController, type ReviewAbortHandle } from "./review-abort";
import { AutomaticReviewInput } from "../review-user-input";
import { reviewStateSaveNotice } from "../replace-file";
import { beginOwnedReviewActivity, endOwnedReviewActivity, registerReviewActivitySource } from "./review-activity";
import { describeCapture, observeReviewPhase, type ReviewObservation, type ReviewPhaseResult } from "../review-observation";
import { logApplicationEvent } from "../session-host/application-events";
import type { PromptTiming } from "./prompt-timing";

// Owned-work observation for native session cards: the review source is
// registered at module load so a session with no active automatic review can
// still report a known zero. The registry stays inert (no IO, no observation)
// until the authenticated session-host reporter opts in.
registerReviewActivitySource();

const orchestratorBackgroundCompletionPrompt = [
  "[pi-review-background-ready] ShellStart work that previously blocked review reached an idle transition.",
  "Automatic review was deliberately deferred while they were active.",
  "Re-check ShellList because a newer job may have started after this event was queued.",
  "Inspect the completed results and workspace, address any failure, and finish the original request when current background readiness permits.",
  "Do not claim success from process exit alone; verify the requested outcome before completing this turn.",
].join(" ");

/** #1214: a job started and stopped while a review was running, so nothing else resumes the session. */
const orchestratorBackgroundChangedPrompt = [
  "[pi-review-background-ready] Background work changed while automatic review was running, so that review was discarded without a verdict. That work is now idle.",
  "Re-check ShellList because a newer job may have started after this event was queued.",
  "Inspect the completed results and workspace, address any failure, and finish the original request. Automatic review runs again when this turn ends.",
].join(" ");

/** #1214: a notification can be lost, and a user-interrupted task sends none. */
const missingWakeGuidance = "Task and shell notifications normally resume this session, and readiness is checked again when that turn ends. If none arrives after the work stops, send a message to continue or use /review-now to review the current workspace.";

/** Live background-subtask readiness rows as reported by the execution manager. */
interface ExecutionReadinessTask {
  readonly taskId: string;
  readonly kind: string;
  readonly title: string;
  readonly state: string;
}

export interface ReviewTurnBackgroundReadiness {
  revision: number;
  running: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  unverifiable: string[];
}

export interface ReviewTurnDependencies {
  /** Host object for notices, follow-ups, and steering prompts. */
  pi: unknown;
  /** Canonical review-gate state (windows, evidence, delivery records). */
  state: ReviewGateState;
  /** Live config object (mutated in place by settings saves). */
  config: ReviewGateConfig;
  /** Current scoped-model choices, updated at the root's hook points. */
  scopedModels: () => string[];
  isSessionActive: () => boolean;
  /** Root-owned cwd update point for a hook argument list (no recapture elsewhere). */
  observeCwd: (args: unknown[]) => void;
  /** Live cwd fact, read at each original use point. */
  cwd: () => string;
  /** Root-owned scoped-model/UI-context sync for the execution manager. */
  syncExecutionContext: (args: unknown[]) => void;
  checkpointRestartBlocked: () => string | undefined;
  effectiveReviewConfig: () => ReviewGateConfig;
  applyPendingEvidenceSettings?: () => Promise<void>;
  /** `required` rejects when no local warning transport exists (#491). */
  warnEvidenceMethod?: (message: string, required?: boolean) => Promise<void>;
  /** Ordinary save (may resolve without writing). */
  persist: () => Promise<void>;
  /** Durable-boolean save for the automatic-delivery uncertainty gate. */
  persistAutomaticDelivery: () => Promise<boolean>;
  /** Live background-shell controller binding (undefined on hosts without it). */
  backgroundShell: () => BackgroundShellController | undefined;
  reviewReadiness: () => ReadonlyArray<ExecutionReadinessTask>;
  /**
   * #1214: advances whenever subtask work is admitted, so a task that started
   * and finished between two checks is still seen. Undefined means an admission
   * is in progress. Hosts without the counter omit the method.
   */
  reviewActivityRevision?: () => number | undefined;
  pendingReviewWakes?: () => readonly string[];
  /** Reassert the captured deferred-tool authorization boundary. */
  reapplyDeferredTools: () => void;
  cancellation: ReviewCancellationCoordinator;
  /** Timing evidence only; absent, no prompt or review phase is recorded. */
  prompts?: PromptTiming;
  orchestratorTurns: Pick<ScheduledOrchestratorTurnTracker,
    "hasRunsInFlight" | "noteMessageObserved" | "noteMessageArmingFailed">;
}

export interface ReviewTurnCoordinator {
  /** Shared fail-closed run-arming body (before_agent_start and message_start). */
  armAgentRun(args: unknown[]): Promise<"armed" | "blocked">;
  /** Scheduled trigger-message observation handler body. */
  onMessageStart(args: unknown[]): Promise<void>;
  /** agent_end accrual handler body (never finalizes). */
  onAgentEnd(args: unknown[]): Promise<void>;
  /** Automatic review settlement handler body (agent_settled only). */
  onAgentSettled(args: unknown[], isCurrentSession?: () => boolean): Promise<void>;
  trackEvidenceCapture(operation: Promise<void>): Promise<void>;
  drainEvidenceCaptures(): Promise<void>;
  /** Fallback ShellStart readiness observation when no shell controller exists. */
  observeBackgroundToolResult(toolName: string, result: unknown): void;
  currentBackgroundReadiness(): ReviewTurnBackgroundReadiness;
  /** #1214: active work for a manual review's warning; `readOnly` cannot change the workspace. */
  workspaceActivity(): { writers: string[]; readOnly: string[]; revision: string };
  /** Construction-time background-lifecycle subscription (exact original slot). */
  attachBackgroundLifecycle(): void;
  /** Session-start background-state reset and guarded re-subscription. */
  resetForSessionStart(): void;
  /** Resolves with a retired #491 review-disabled window only when the pause
   * ended one; the waiting question alone settles it (#803). */
  prepareReviewerQuestion(commandName: string, ctx: unknown): Promise<ReviewGateState["reviewWindow"]>;
  isSettlementInputHoldActive(): boolean;
  /**
   * #1220: confirmed, owned user input (typed and submitted, or explicitly
   * queued) reached the extension while an automatic settlement held input.
   * It prevents or interrupts only that unfinished automatic review; a verdict
   * already recorded keeps its feedback. The caller still holds the input for
   * one ordered release; the provider run and deliveries are never cancelled.
   */
  noteUserInput(): void;
  triggeringFailure(): string | undefined;
  clearTriggeringFailure(): void;
  /** Shutdown: abort the active review and await its settlement. */
  shutdownReview(): Promise<void>;
  /** Shutdown: clear the active status tracker. */
  clearStatusTracker(): Promise<void>;
  /** Shutdown: reset review/background state and release question waiters. */
  resetForShutdown(): void;
}

export function isToolError(value: unknown): boolean {
  return typeof value === "object" && value !== null && "isError" in value && Boolean((value as { isError?: unknown }).isError);
}

function commandContextIsIdle(ctx: unknown): boolean {
  if (typeof ctx === "object" && ctx !== null && "isIdle" in ctx && typeof ctx.isIdle === "function") {
    return Boolean(ctx.isIdle());
  }
  return true;
}

const USER_INPUT_INTERRUPTED_NOTICE = "review gate: automatic review interrupted by new user input; no verdict was recorded. "
  + "The outstanding work stays pending and is reviewed together with the next turn.";
const USER_INPUT_PREVENTED_NOTICE = "review gate: automatic review not started because new user input arrived; "
  + "the outstanding work stays pending and is reviewed together with the next turn.";

export function createReviewTurnCoordinator(deps: ReviewTurnDependencies): ReviewTurnCoordinator {
  let activeReviewAbort: ReviewAbortHandle | undefined;
  let activeReviewSettled: Promise<void> | undefined;
  let activeStatusTracker: StatusTracker | undefined;
  let agentRunActive = false;
  /**
   * #1079: advanced each time an agent run arms. A settlement captures it at
   * entry; a later value means a newer run started and now shares the window's
   * active exchange, so a paused settlement defers its completion to that run.
   */
  let agentRunGeneration = 0;
  let agentSettlementInputHold: symbol | undefined;
  /** #1220: the held settlement's assessment, present exactly while its hold is. */
  let activeAutomaticInput: AutomaticReviewInput | undefined;
  // Records accumulated from each low-level run's agent_end until Pi confirms
  // via agent_settled that no automatic retry, compaction retry, or queued
  // continuation remains. Finalization must not happen at agent_end: Pi can
  // still mutate the workspace after it (e.g. a retried provider overload),
  // so closing or reviewing the window there would race the real outcome.
  let pendingSettlementUsage: TokenUsage | undefined;
  /**
   * #1079: acting usage of paused settlements, and of automatic reviews, that
   * left their exchange uncompleted, bound to that exchange. Kept apart from
   * the per-run accumulator so only the settlement that commits the same
   * exchange takes it:
   * an aborted run's early return, a later window, or a completion by another
   * path never inherits it.
   */
  let carriedSettlementUsage = new WeakMap<object, TokenUsage>();
  /** #1079: carry usage for an exchange that is still the window's live one. */
  const carryUsageFor = (exchange: object | undefined, window: ReviewWindow, usage: TokenUsage | undefined): void => {
    if (exchange === undefined || usage === undefined || window.activeExchange !== exchange) return;
    carriedSettlementUsage.set(exchange, combineTokenUsage(carriedSettlementUsage.get(exchange), usage) ?? usage);
  };
  /** #1079: take usage carried for exactly this exchange; carries for others are untouched. */
  const takeCarriedUsageFor = (exchange: object | undefined): TokenUsage | undefined => {
    if (exchange === undefined) return undefined;
    const carried = carriedSettlementUsage.get(exchange);
    carriedSettlementUsage.delete(exchange);
    return carried;
  };
  let pendingSettlementAborted = false;
  let pendingSettlementPausedForQuestion = false;
  let reviewerQuestionPausePending = false;
  /**
   * A message_start-triggered run cannot be cancelled by this host after the
   * message is admitted. If review/auth re-arming fails, fail closed at the
   * native tool boundary for the rest of this session and refuse later
   * scheduled orchestrator turns rather than allowing an unreviewed change.
   */
  let triggeringMessageReviewFailure: string | undefined;
  /**
   * #491/#803 runtime-only: the window whose non-cancelled baseline capture failed with
   * fallback explicitly Off after its review-disabled warning was shown. Later
   * arming of that same window (for example a queued triggering message before
   * settlement) never captures, so earlier unreviewed work cannot be certified
   * by a later baseline; settlement closes it without review. Never persisted.
   */
  let reviewDisabledWindow: ReviewGateState["reviewWindow"];
  let backgroundCompletionMonitor: Promise<void> | undefined;
  let backgroundMonitorGeneration = 0;
  let backgroundReviewDeferred = false;
  let pendingNativeCompletionRevision: number | undefined;
  let unsubscribeBackgroundLifecycle: (() => void) | undefined;
  const pendingEvidenceCaptures = new Set<Promise<void>>();
  const orchestratorBackgroundReadiness = new BackgroundProcessReadiness();
  const reviewerQuestionPauseWaiters = new Set<(error?: Error, disabledWindow?: ReviewGateState["reviewWindow"]) => void>();

  const trackEvidenceCapture = async (operation: Promise<void>): Promise<void> => {
    pendingEvidenceCaptures.add(operation);
    try {
      await operation;
    } finally {
      pendingEvidenceCaptures.delete(operation);
    }
  };

  const drainEvidenceCaptures = async (): Promise<void> => {
    while (pendingEvidenceCaptures.size > 0) {
      await Promise.allSettled([...pendingEvidenceCaptures]);
    }
  };

  const releaseReviewerQuestionPauseWaiters = (error?: Error, disabledWindow?: ReviewGateState["reviewWindow"]) => {
    for (const resolve of reviewerQuestionPauseWaiters) {
      resolve(error, disabledWindow);
    }
    reviewerQuestionPauseWaiters.clear();
  };

  const currentBackgroundReadiness = (): ReviewTurnBackgroundReadiness => {
    const shell = deps.backgroundShell();
    if (!shell) return orchestratorBackgroundReadiness.snapshot();
    const snapshot = shell.snapshot();
    return { revision: snapshot.revision, running: snapshot.running, unverifiable: [] as string[] };
  };

  const pendingShellExitWakes = () => deps.backgroundShell()?.pendingExitWakes() ?? [];
  const pendingTaskWakes = () => deps.pendingReviewWakes?.() ?? [];

  const activityRevision = (background: ReviewTurnBackgroundReadiness): string =>
    `${background.revision}:${deps.reviewActivityRevision ? deps.reviewActivityRevision() ?? "pending" : "none"}:${agentRunGeneration}`;

  /** #1214: the Pi facts one automatic review is admitted and re-checked against. */
  const currentWork = (): ReviewReadiness => {
    const background = currentBackgroundReadiness();
    const tasks = deps.reviewReadiness();
    const exitWakes = pendingShellExitWakes();
    const revision = activityRevision(background);
    if (background.unverifiable.length > 0) {
      return { state: "unknown", detail: `ShellStart readiness: ${nameBlockers(background.unverifiable)}`, revision };
    }
    const blockers = [
      background.running.length > 0
        ? `${background.running.length} background process group(s) remain active (${nameBlockers(background.running.map((job) => `${job.id}: ${job.label}`))})`
        : undefined,
      tasks.length > 0
        ? `${tasks.length} background subtask(s) remain active (${nameBlockers(tasks.map((task) => `${task.taskId}: ${task.kind} · ${task.title} [${task.state}]`))})`
        : undefined,
      exitWakes.length > 0
        ? `${exitWakes.length} finished background job(s) still have an exit notification the model has not received (${nameBlockers(exitWakes.map((job) => `${job.id}: ${job.label}`))})`
        : undefined,
      // A wake that lands during a review starts a run on the same window.
      // That run can edit files, and its own settlement reviews the result.
      agentRunActive ? "a newer agent turn is still running" : undefined,
    ].filter((value): value is string => value !== undefined);
    if (blockers.length > 0) {
      return {
        state: "running",
        count: background.running.length + tasks.length + exitWakes.length + (agentRunActive ? 1 : 0),
        detail: blockers.join(" and "),
        revision,
      };
    }
    if (deps.reviewActivityRevision && deps.reviewActivityRevision() === undefined) {
      return { state: "unknown", detail: "a background subtask is still being admitted or finishing its notification", revision };
    }
    return { state: "idle", revision };
  };

  const observeReviewReadiness = () => withPendingResults(currentWork(), pendingTaskWakes());

  const workspaceActivity = (): { writers: string[]; readOnly: string[]; revision: string } => {
    const background = currentBackgroundReadiness();
    const tasks = deps.reviewReadiness();
    const describe = (task: ExecutionReadinessTask): string => `${task.kind} subtask ${task.taskId}: ${task.title} [${task.state}]`;
    return {
      writers: [
        ...background.running.map((job) => `shell job ${job.id}: ${job.label}`),
        ...background.unverifiable.map((detail) => `unverified shell job: ${detail}`),
        ...tasks.filter((task) => task.kind !== "research").map(describe),
        ...pendingTaskWakes().map(id => `pending continuation for subtask ${id}`),
        ...pendingShellExitWakes().map(job => `pending continuation for shell job ${job.id}`),
        ...(deps.reviewActivityRevision && deps.reviewActivityRevision() === undefined
          ? ["a background subtask that is starting or finishing"] : []),
        ...(agentRunActive ? ["the current agent turn"] : []),
      ],
      readOnly: tasks.filter((task) => task.kind === "research").map(describe),
      revision: activityRevision(background),
    };
  };

  const sendBackgroundReady = async (noticeTarget: unknown, prompt: string): Promise<void> => {
    if (await sendTriggeredFollowUp(deps.pi, prompt)) return;
    await sendNotice(noticeTarget, "review gate: background work completed, but the orchestrator could not be resumed automatically; review remains deferred until the next turn");
  };

  /**
   * #1214: make sure a review discarded after admission is resumed once. Runs
   * after reviewInProgress is cleared and samples synchronously, so a job that
   * settles later reaches the ordinary lifecycle wake and one that already
   * settled is resumed here.
   */
  const resumeDiscardedReview = async (input: {
    noticeTarget: unknown;
    window: ReviewWindow;
    shellRevision: number;
    runGeneration: number;
    releasedInput: boolean;
  }): Promise<void> => {
    const background = currentBackgroundReadiness();
    if (background.running.length > 0) {
      backgroundReviewDeferred = true;
      if (!deps.backgroundShell()) scheduleBackgroundCompletion(input.noticeTarget);
      return;
    }
    // Subtasks and pending shell exits send their own notification, released
    // user input starts a turn, and an active run settles into its own review.
    if (background.unverifiable.length > 0 || deps.reviewReadiness().length > 0
      || pendingShellExitWakes().length > 0 || pendingTaskWakes().length > 0 || agentRunActive || input.releasedInput) return;
    if (agentRunGeneration !== input.runGeneration) {
      // A newer run that already settled reviews the exchange it shares. When
      // this review completed that exchange first, nothing else covers it.
      if (input.window.activeExchange) return;
    } else if (background.revision === input.shellRevision) return;
    if (!deps.backgroundShell()) {
      scheduleBackgroundCompletion(input.noticeTarget);
      return;
    }
    await sendBackgroundReady(input.noticeTarget, orchestratorBackgroundChangedPrompt);
  };

  const scheduleBackgroundCompletion = (noticeTarget: unknown) => {
    if (backgroundCompletionMonitor) return;
    const generation = backgroundMonitorGeneration;
    backgroundCompletionMonitor = (async () => {
      while (deps.isSessionActive() && generation === backgroundMonitorGeneration) {
        const readiness = currentBackgroundReadiness();
        if (readiness.unverifiable.length > 0 || readiness.running.length === 0) break;
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
      }
      if (!deps.isSessionActive() || generation !== backgroundMonitorGeneration) return;
      const readiness = currentBackgroundReadiness();
      if (readiness.unverifiable.length > 0) {
        await sendNotice(
          noticeTarget,
          `review gate: review remains blocked because ShellStart background readiness could not be verified: ${readiness.unverifiable.join("; ")}`,
        );
        return;
      }
      if (deps.reviewReadiness().length > 0 || pendingTaskWakes().length > 0) return;
      const idleRevision = readiness.revision;
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 250));
      const confirmed = currentBackgroundReadiness();
      if (
        !deps.isSessionActive()
        || generation !== backgroundMonitorGeneration
        || confirmed.revision !== idleRevision
        || confirmed.running.length > 0
        || confirmed.unverifiable.length > 0
        // #452: a resume notification is not held for the primary model's own
        // active run. It steers at that run's next supported boundary, so only
        // real readiness, review-window, and transaction eligibility gate it.
        || deps.state.reviewInProgress
        || !deps.state.reviewWindow
        || deps.reviewReadiness().length > 0 || pendingTaskWakes().length > 0
      ) return;
      await sendBackgroundReady(noticeTarget, orchestratorBackgroundCompletionPrompt);
    })().finally(() => {
      backgroundCompletionMonitor = undefined;
    });
  };

  const handleBackgroundLifecycle = (event: BackgroundShellLifecycleEvent) => {
    if (event.type === "started") {
      pendingNativeCompletionRevision = undefined;
      return;
    }
    if (
      !deps.isSessionActive()
      || !backgroundReviewDeferred
      || event.running.length > 0
      || event.exitWakeScheduled
    ) return;

    const revision = event.revision;
    pendingNativeCompletionRevision = revision;
    queueMicrotask(() => {
      void (async () => {
        if (!deps.isSessionActive() || pendingNativeCompletionRevision !== revision) return;
        const current = deps.backgroundShell()?.snapshot();
        if (!current || current.revision !== revision || current.running.length > 0) return;
        if (!deps.state.reviewWindow || deps.state.reviewInProgress || deps.reviewReadiness().length > 0
          || pendingTaskWakes().length > 0 || pendingShellExitWakes().length > 0) return;
        await sendBackgroundReady(deps.pi, orchestratorBackgroundCompletionPrompt);
      })();
    });
  };

  /**
   * Issue #222 (corrected lifecycle): the shared fail-closed run-arming body
   * for every agent run this extension observes. The review gate's
   * before_agent_start calls it for every normal user turn; the scheduled
   * custom-message observation (message_start) calls it for the idle and
   * queued scheduled runs whose submit path on Pi <= 1.1 hosts bypasses
   * before_agent_start entirely. #388: Pi 1.2 emits before_agent_start
   * (messageType "custom") for an idle custom-message run before its
   * agent_start, so that run arms here first and its message_start arming is
   * the idempotent re-assertion; attribution still happens only at
   * message_start. Idempotent for an already-armed run (a busy queued turn
   * shares the exchange window the running cycle armed) and capturing a fresh
   * checkpoint baseline for an idle run. It cannot modify the system prompt
   * (message_start has no prompt result): the model-facing injection stays on
   * the before_agent_start path, and only for user-prompt runs.
   */
  const armAgentRun = async (args: unknown[]): Promise<"armed" | "blocked"> => {
    // Pi may auto-activate tools registered after session_start. Reassert the
    // captured boundary immediately before every new agent request.
    deps.reapplyDeferredTools();
    if (deps.checkpointRestartBlocked()) return "blocked";
    agentRunActive = true;
    agentRunGeneration += 1;
    deps.observeCwd(args);
    deps.syncExecutionContext(args);
    await deps.applyPendingEvidenceSettings?.();
    const prior = deps.state.reviewWindow;
    if (prior?.activeExchange) closePrimaryOperationBoundary(prior.evidence, prior.activeExchange.sequence);
    beginAgentRun(deps.state);
    if (activeExchangeHasBaseline(deps.state)) return "armed";
    const armingWindow = deps.state.reviewWindow;
    const existing = armingWindow?.baseline;
    // #491/#803: this window already continues unreviewed; never capture for
    // it. A baseline-less window with a queued failure was admitted with
    // fallback Off either here or by the settings transition applied above
    // (for example after input opened the window but before it armed).
    if (!existing && armingWindow && (armingWindow === reviewDisabledWindow || reviewCheckpointFailureFor(armingWindow) !== undefined)) {
      reviewDisabledWindow = armingWindow;
      return "armed";
    }
    const policy = primaryEvidencePolicy(deps.config, deps.state);
    if (!existing && policy.toolOnly) {
      // A session-latched fallback (#465) acts as Tools only: no capture retry.
      setReviewWindowCheckpointBaseline(deps.state, toolReviewBaseline(deps.cwd(), policy.sessionFallback === true));
      freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels());
      await deps.persist();
      return "armed";
    }
    if (existing && existing.kind !== "checkpoint") {
      // Restored legacy windows retain their own typed baseline and settle
      // through their existing fail-closed path until that window closes.
      if (deps.state.reviewWindow?.activeExchange) deps.state.reviewWindow.activeExchange.baseline = existing;
      freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels());
      await deps.persist();
      return "armed";
    }
    const signal = extractSignal(args);
    signal?.throwIfAborted();
    // Typed handling of only this capture: a rejection is a capture outcome,
    // never a broad catch of persistence or state invariants below.
    let captured: Awaited<ReturnType<typeof captureReviewCheckpoint>> | undefined;
    let captureRejection: { error: unknown } | undefined;
    if (!existing) {
      try {
        captured = await observeReviewPhase({
          observation: deps.prompts?.arming(), event: "review.capture", reason: "initial", signal,
          describe: (value) => describeCapture(value, signal),
        }, () => captureReviewCheckpoint(deps.cwd(), `window-${deps.state.reviewWindow?.id ?? 0}-${randomUUID()}`, {
          scope: deps.state.checkpointScope, signal, reviewCaptureTimeoutMs: deps.config.reviewCaptureTimeoutMs,
        }));
      } catch (error) {
        // Proven cancellation keeps its own identity; nothing is recorded.
        if (signal?.aborted) throw error;
        captureRejection = { error };
      }
    }
    if (captureRejection || (captured && captured.status !== "ok")) {
      const { detail, warning } = initialReviewCheckpointFailure(captureRejection ? captureRejection.error : captured,
        policy.snapshotFailureFallback, deps.state.primarySnapshotFallback !== true);
      // Cancellation is a lifecycle outcome, never a fallback or a disabled
      // review: the start stays blocked and nothing is latched or recorded.
      if (signal?.aborted) throw new Error(`review gate: ${detail}`);
      // #803: every non-cancelled initial capture failure class (acquisition,
      // storage, publication, verification, unsupported, rejection) is handled
      // here. The capture itself keeps its publication/verification guards; a
      // failed capture simply never yields a usable baseline.
      const window = deps.state.reviewWindow;
      if (policy.snapshotFailureFallback) {
        // Failed mandatory notification leaves initialization unarmed, so a
        // later start retries it instead of reusing an undisclosed fallback.
        // The local warning precedes the session latch (#465): Tools only then
        // applies for the rest of this session without further capture.
        await deps.warnEvidenceMethod?.(warning);
        signal?.throwIfAborted();
        latchPrimarySnapshotFallback(deps.state);
        setReviewWindowCheckpointBaseline(deps.state, toolReviewBaseline(deps.cwd(), true));
        // Queue the originating failure for this window's actual first-turn
        // fallback settlement. A later session latch alone never queues one.
        if (deps.state.reviewWindow) rememberReviewCheckpointFailure(deps.state.reviewWindow, detail);
        freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels());
        await deps.persist();
        return "armed";
      }
      if (deps.warnEvidenceMethod) {
        // #491: explicit fallback Off. The work continues honestly unreviewed:
        // no baseline (and no Tools only substitute) is set, so settlement
        // closes this window without running a reviewer or recording a verdict.
        // Nothing is latched for the session, so the next fresh prompt (a new
        // window) tries a snapshot again. The mandatory warning must succeed
        // first; its failure or cancellation stays blocking and records nothing.
        // Required delivery: a missing local transport rejects instead of a
        // silent no-op, so undisclosed unreviewed work is never admitted.
        await deps.warnEvidenceMethod(warning, true);
        signal?.throwIfAborted();
        reviewDisabledWindow = window;
        if (window) rememberReviewCheckpointFailure(window, detail);
        return "armed";
      }
      throw new Error(`review gate: ${detail}`);
    }
    const baseline = existing ?? (captured?.status === "ok"
      ? { kind: "checkpoint" as const, descriptor: captured.value, cwd: deps.cwd(), capturedAt: new Date().toISOString() }
      : undefined);
    if (!baseline) throw new Error("review gate: checkpoint capture unavailable");
    // Once the descriptor enters state, retain it on save failure: a future
    // successful save can still recover the referenced checkpoint.
    try {
      setReviewWindowCheckpointBaseline(deps.state, baseline);
      freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels());
      await deps.persist();
    } catch (error) {
      if (captured?.status === "ok" && deps.state.reviewWindow?.baseline !== baseline && deps.state.reviewWindow?.activeExchange?.baseline !== baseline) {
        // Releasing the unused arming checkpoint is warning-only: its failure
        // never replaces the original setup failure, which stays blocking.
        let releaseFailure: string | undefined;
        try {
          const released = await releaseReviewCheckpoint(deps.cwd(), captured.value, { scope: deps.state.checkpointScope });
          if (released.status !== "ok") releaseFailure = describeReviewCheckpointFailure("unused baseline release", released);
        } catch (releaseError) {
          releaseFailure = describeReviewCheckpointFailure("unused baseline release", releaseError);
        }
        if (releaseFailure) {
          await deps.warnEvidenceMethod?.(`WARNING: review gate: baseline setup failed; orphan release failed: ${releaseFailure}`).catch(() => undefined);
        }
      }
      throw error;
    }
    return "armed";
  };

  const onMessageStart = async (args: unknown[]): Promise<void> => {
    // Use the consumed custom message, not a matching prefix in user text or
    // the earlier sendMessage attempt (which can be refused or queued).
    const incoming = (args[0] as { message?: { role?: string; customType?: string; content?: unknown } })?.message;
    if (incoming?.role === "custom" && incoming.customType === SESSION_PEER_CUSTOM_TYPE && typeof incoming.content === "string") {
      const window = deps.state.reviewWindow;
      if (window?.activeExchange?.baseline && deps.orchestratorTurns.hasRunsInFlight()) {
        window.evidence.events.push({ ...incomingPeerEvidence(incoming.content),
          sequence: window.evidence.nextSequence++, exchangeSequence: window.activeExchange.sequence });
        await deps.persist();
      }
      return;
    }
    const message = findTriggeringCustomMessage(args);
    if (!message) return;
    const occurrenceId = message.customType === "pi-review-scheduled-orchestrator-turn"
      ? message.details?.occurrenceId
      : undefined;
    if (!deps.orchestratorTurns.hasRunsInFlight()) {
      // Real Pi emits agent_start before consuming a trigger-turn custom
      // message. If that contract is absent at runtime, do not arm or
      // attribute the message as though a real consuming run existed.
      triggeringMessageReviewFailure ??= "a triggering custom message arrived without an observable agent run";
      deps.orchestratorTurns.noteMessageArmingFailed(occurrenceId);
      await sendNoticeUnlessItThrows(extractContext(args) ?? deps.pi,
        "review gate: a triggering custom message could not be correlated with an agent run; all Pi tool calls are blocked for this session, and scheduled orchestrator turns are disabled until a new session");
      return;
    }
    // Attribute FIRST (cheap and synchronous): a send promise may reject
    // while the async review baseline is being persisted. This identity is
    // the host's exact message_start, never an unrelated before_agent_start.
    const observed = occurrenceId !== undefined && deps.orchestratorTurns.noteMessageObserved(occurrenceId);
    try {
      // The scheduled instructions are the request the reviewer must
      // evaluate, not merely an unattributed custom message in the session.
      // A busy follow-up adds them to the current exchange; an idle custom
      // turn opens a new review window before its baseline is captured.
      if (observed) {
        if (!message.content?.trim()) throw new Error("scheduled request text is unavailable");
        rememberUserRequest(deps.state, message.content);
      }
      // Fail-closed arming: this model request starts work this extension
      // initiated outside the normal prompt path. For a busy queued turn the
      // run already has an armed exchange baseline (shared window, no
      // re-capture); for an idle run this captures the baseline HERE, before
      // that message's model request.
      const armed = await armAgentRun(args);
      if (armed === "blocked") {
        throw new Error("the review gate's checkpoint restart is blocked");
      }
      if (observed) await deps.persist();
    } catch (error) {
      // Pi may continue the provider request after a message_start handler
      // fails. Do not count this occurrence, block every native tool call
      // before execution, and refuse later scheduled turns until a new
      // session restores a trustworthy review/auth boundary.
      triggeringMessageReviewFailure ??= "a triggering custom message could not reassert its review baseline and deferred-tool authorization";
      deps.orchestratorTurns.noteMessageArmingFailed(occurrenceId);
      console.warn(`review gate: ${triggeringMessageReviewFailure}: ${error instanceof Error ? error.message : String(error)}`);
      await sendNoticeUnlessItThrows(extractContext(args) ?? deps.pi,
        "review gate: a triggering custom message could not reassert the review baseline and deferred-tool authorization; all Pi tool calls are blocked for this session, and scheduled orchestrator turns are disabled until a new session");
    }
  };

  const onAgentEnd = async (args: unknown[]): Promise<void> => {
    try {
      // Pi emits agent_end for every low-level run and may still auto-retry,
      // auto-compact and retry, or continue with queued follow-up messages
      // afterwards. This hook therefore only records what the finished run
      // produced; review finalization happens once at agent_settled, where Pi
      // guarantees no automatic continuation remains (docs/extensions.md).
      // Detecting "this end is retryable" from provider error strings would be
      // brittle — the lifecycle boundary is the source of truth.
      deps.observeCwd(args);
      const signal = extractSignal(args);
      const window = deps.state.reviewWindow;
      if (window) {
        rememberFinalAssistantSummary(window.evidence, args);
      }
      pendingSettlementUsage = combineTokenUsage(pendingSettlementUsage, extractPiUsageFromMessages(args));
      if (signal?.aborted) {
        pendingSettlementAborted = true;
      }

      // The consultation can be identified here, but cannot be reviewed or
      // released until agent_settled has run the browser ownership barrier.
      const pauseForReviewerQuestion = reviewerQuestionPausePending;
      reviewerQuestionPausePending = false;
      if (pauseForReviewerQuestion) pendingSettlementPausedForQuestion = true;
    } finally {
      await deps.persist();
    }
  };

  const onAgentSettled = async (args: unknown[], isCurrentSession = deps.isSessionActive): Promise<void> => {
    const observation = deps.prompts?.beginReview();
    const startedAt = performance.now();
    // What this settlement did with the review. The reviewers' own answer is
    // `review.settle`, and is not repeated here.
    let disposition: ReviewPhaseResult = { outcome: "unknown", reason: "other" };
    try {
      await settleAgentRun(args, isCurrentSession, observation, (outcome, reason, level) => {
        disposition = { outcome, reason, ...(level ? { level } : {}) };
      });
    } finally {
      if (observation) {
        deps.prompts?.reviewCompleted(observation);
        logApplicationEvent({ ...observation, event: "review.complete", durationMs: performance.now() - startedAt, ...disposition });
      }
    }
  };

  const settleAgentRun = async (
    args: unknown[], isCurrentSession: () => boolean, observation: ReviewObservation | undefined,
    settledAs: (outcome: ReviewPhaseResult["outcome"], reason: ReviewPhaseResult["reason"], level?: ReviewPhaseResult["level"]) => void,
  ): Promise<void> => {
    // #1079: captured before any await, so a run armed after this point is newer.
    const settlementRunGeneration = agentRunGeneration;
    const noticeTarget = extractContext(args) ?? deps.pi;
    let recorded = false;
    let reviewControl: ReviewAbortHandle | undefined;
    let reviewInput: AutomaticReviewInput | undefined;
    // Ownership belongs to this actual run, not replaceable session metadata.
    let ownedReviewToken: string | undefined;
    /**
     * #1079: every paused settlement waits for another owner of its window
     * while this session is current, and defers to a newer run that shares its
     * exchange. When the exchange is left uncompleted (deferred, evidence
     * unavailable, or a wait abandoned) and the session is still current, this
     * turn's acting usage is carried, bound to that exchange, to the settlement
     * that commits it. That settlement may already be waiting for this one's
     * claim, past the point where it consumed its own usage, so it takes carried
     * usage at its commit, and only when the exchange it commits is the one the
     * usage was carried for; usage carried for any other exchange is never taken.
     */
    const settlePausedExchange = async (input: Omit<PausedExchangeInput, "isActive" | "deferCompletion" | "takeCarriedUsage">): Promise<PausedExchangeOutcome> => {
      // The exchange this turn worked in, bound before any wait: usage is only
      // ever carried for it, never for a newer exchange armed meanwhile.
      const entryExchange = input.window.activeExchange;
      const outcome = await collectPausedReviewExchange({
        ...input,
        observation,
        isActive: isCurrentSession,
        deferCompletion: () => agentRunGeneration !== settlementRunGeneration,
        takeCarriedUsage: () => {
          return isCurrentSession() ? takeCarriedUsageFor(input.window.activeExchange) : undefined;
        },
      });
      if (outcome !== undefined && isCurrentSession()) carryUsageFor(entryExchange, input.window, input.actingUsage);
      return outcome;
    };
    const settlement = Symbol();
    const ownsReviewActivity = (): boolean => isCurrentSession() && ownedReviewToken !== undefined
      && deps.state.reviewActivityToken === ownedReviewToken;
    const releaseInputIfOwned = async (): Promise<void> => {
      if (ownsReviewActivity()) {
        await releaseQueuedUserInputs(deps.pi, deps.state, isCurrentSession, () => deps.persist(), deps.config, deps.prompts);
      }
    };
    try {
      // agent_settled is the only point where Pi guarantees that no automatic
      // retry, compaction retry, or queued continuation remains for this turn,
      // so the review window may be finalized here and only here. Consume this
      // cycle's accumulated records first: running a review can queue follow-up
      // runs, whose before_agent_start resets the accumulators.
      const actingUsage = pendingSettlementUsage;
      const runAborted = pendingSettlementAborted;
      const pausedForReviewerQuestion = pendingSettlementPausedForQuestion;
      pendingSettlementUsage = undefined;
      pendingSettlementAborted = false;
      pendingSettlementPausedForQuestion = false;
      agentRunActive = false;
      deps.observeCwd(args);
      if (deps.checkpointRestartBlocked()) {
        settledAs("blocked", "not-ready", "error");
        await sendNoticeUnlessItThrows(noticeTarget,
          `review gate: review blocked (${deps.checkpointRestartBlocked()}); repair and restart before review`);
        return;
      }
      const prospectiveWindow = deps.state.reviewWindow;
      // Issue #175: automatic primary review is a stored per-layer toggle. It
      // suppresses the settlement-time automatic review only; manual
      // /review-now and /ask-reviewer stay gated by the selected reviewers and
      // the master setting. The hold must track whether an automatic review
      // will actually run, so queued user input is never stranded behind a
      // review that was switched off.
      const primaryEnabled = automaticPrimaryReviewEnabled(deps.config, "pi");
      agentSettlementInputHold = (
        prospectiveWindow?.baseline
        && !runAborted
        && !pausedForReviewerQuestion
        && !deps.state.reviewsPaused
        && primaryEnabled
      ) ? settlement : undefined;
      // #1220: one assessment per held settlement. Input confirmed before the
      // reviewer starts prevents it; input during the run interrupts it.
      if (agentSettlementInputHold === settlement) {
        reviewInput = activeAutomaticInput = new AutomaticReviewInput(() => reviewControl?.interruptForUserInput());
      }
      // Reviews settle model work, not the live browser. Page scripts and
      // authenticated broker traffic may continue throughout a review.
      if (pausedForReviewerQuestion) {
        // /ask-reviewer waits for this exact model settlement boundary, without
        // closing or suspending the browser. Web effects may continue.
        settledAs("skipped", "question");
        const window = deps.state.reviewWindow;
        const pausePolicy = primaryEvidencePolicy(deps.config, deps.state);
        if (window && window === reviewDisabledWindow && !window.baseline
          && !pausePolicy.toolOnly && !pausePolicy.snapshotFailureFallback
          && reviewCheckpointFailureFor(window) !== undefined) {
          // #491/#803: this settlement ends the review-disabled window exactly
          // as the ordinary path below does, so the next fresh prompt opens a
          // new window and retries capture. Only the waiting question receives
          // the retired window, to settle its queued failure as fallback Off;
          // it is never reused for new input or kept as a question window.
          reviewDisabledWindow = undefined;
          closeReviewWindow(deps.state);
          releaseReviewerQuestionPauseWaiters(undefined, window);
          return;
        }
        try {
          if (window?.baseline && !runAborted) {
            // #803: a pause settles the queued failure through the shared
            // typed path but never consumes it; the review settlement does.
            const outcome = await settlePausedExchange({
              queuedCheckpointFailure: reviewCheckpointFailureFor(window),
              notify: deps.warnEvidenceMethod,
              evidencePolicy: primaryEvidencePolicy(deps.config, deps.state),
              cwd: deps.cwd(),
              checkpointScope: deps.state.checkpointScope,
              config: window.reviewConfig ?? deps.config,
              evidence: window.evidence,
              actingUsage,
              window,
            });
            if (agentRunGeneration !== settlementRunGeneration || (outcome !== undefined && "deferredReason" in outcome)) {
              // #1079: a newer run started before this pause settled, so the
              // workspace is not at a stable boundary. The question is refused,
              // not asked against a moving workspace, whatever the settlement
              // returned: another owner may have completed the exchange and
              // left it nothing to settle (#1138).
              settledAs("deferred", "superseded");
              releaseReviewerQuestionPauseWaiters(new ReviewerQuestionSupersededError());
              return;
            }
          }
          releaseReviewerQuestionPauseWaiters();
        } catch (error) {
          releaseReviewerQuestionPauseWaiters(error instanceof Error ? error : new Error("Reviewer consultation settlement failed."));
          throw error;
        }
        return;
      }
      const window = deps.state.reviewWindow;
      if (!window) {
        settledAs("skipped", "missing", "debug");
        return;
      }
      if (window === reviewDisabledWindow) {
        reviewDisabledWindow = undefined;
        if (!window.baseline) {
          // #491: explicit-Off review-disabled turn. Close without review on
          // every settlement path (no background deferral or reviewer), so the
          // next fresh prompt opens a new window and tries a snapshot again.
          settledAs("unavailable", "capture", "warn");
          clearReviewCheckpointFailure(window);
          closeReviewWindow(deps.state);
          return;
        }
      }
      if (!primaryEnabled) {
        settledAs(runAborted ? "aborted" : "skipped", runAborted ? "interrupted" : "disabled");
        // Automatic primary review is off (issue #175): no reviewer runs at
        // settlement. Nothing is deferred on background readiness — there is no
        // automatic review for active background work to block — and the window
        // stays open so the baseline, exchanges, evidence, and history keep
        // accumulating across quick turns for a manual /review-now. The turn's
        // exchange is settled without any verdict, so no synthetic PASS ever
        // enters the persisted review history.
        // A background-completion wake armed by an earlier deferral while
        // automatic review was on may still resume the model after the toggle:
        // it finishes the original request, and this same off path settles that
        // resumed turn without running reviewers.
        backgroundReviewDeferred = false;
        pendingNativeCompletionRevision = undefined;
        if (!window.baseline) {
          closeReviewWindow(deps.state);
          return;
        }
        if (!deps.config.enabled) {
          // Master setting off keeps its existing settlement semantics: the
          // window is preserved for reviewer questions but not kept open.
          closeReviewWindow(deps.state, true);
          return;
        }
        if (runAborted) {
          // A user abort of the run supersedes automatic review; the window and
          // its baseline survive for the next turn, exactly as before.
          deps.state.reviewInProgress = false;
          deps.state.queuedUserInputsDuringReview = [];
          return;
        }
        await settlePausedExchange({
          queuedCheckpointFailure: reviewCheckpointFailureFor(window),
          notify: deps.warnEvidenceMethod,
          evidencePolicy: primaryEvidencePolicy(deps.config, deps.state),
          cwd: deps.cwd(),
          checkpointScope: deps.state.checkpointScope,
          config: window.reviewConfig ?? freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels()),
          evidence: window.evidence,
          actingUsage,
          window,
        });
        await deps.persist();
        return;
      }
      // #1214: one readiness observation covers this whole review attempt. Work
      // that starts later, even if it stops again, invalidates the attempt.
      const readiness = new ReviewReadinessController(observeReviewReadiness);
      const admittedBackground = currentBackgroundReadiness();
      // Set before the check yields, so a job that settles meanwhile still wakes.
      if (admittedBackground.running.length > 0) backgroundReviewDeferred = true;
      const ready = await readiness.check();
      if (!isCurrentSession()) { settledAs("stale", "session-changed"); return; }
      if (!ready) {
        settledAs("deferred", "not-ready");
        await sendNotice(noticeTarget, readiness.notice(missingWakeGuidance));
        if (admittedBackground.running.length > 0 && !deps.backgroundShell()) {
          scheduleBackgroundCompletion(noticeTarget);
        }
        await deps.persist();
        // #1220: no review starts, so input that redirected this settlement is
        // not kept waiting for a later one.
        if (reviewInput?.interrupted && !deps.state.reviewInProgress && deps.state.reviewActivityToken === undefined) {
          await releaseQueuedUserInputs(deps.pi, deps.state, isCurrentSession, () => deps.persist(), deps.config, deps.prompts);
        }
        return;
      }
      if (deps.state.reviewWindow !== window) { settledAs("stale", "replaced"); return; }
      backgroundReviewDeferred = false;
      pendingNativeCompletionRevision = undefined;
      if (!window.baseline) {
        settledAs("unavailable", "missing");
        closeReviewWindow(deps.state);
        return;
      }
      // #193 slice D: pass the typed baseline through. A Git checkpoint
      // variant settles inside runReview through one frozen after-checkpoint
      // (frozen-to-frozen compare, changed-only delta); a legacy snapshot keeps
      // the existing settle semantics.
      const reviewBefore = window.baseline;
      const reviewConfig = window.reviewConfig ?? freezeReviewWindowConfig(deps.state, deps.config, deps.scopedModels());
      if (!reviewConfig.enabled && !deps.config.enabled) {
        settledAs("skipped", "disabled");
        closeReviewWindow(deps.state, true);
        return;
      }
      if (runAborted) {
        // A user abort of the run supersedes automatic review; the window and
        // its baseline survive for the next turn, exactly as before.
        deps.state.reviewInProgress = false;
        deps.state.queuedUserInputsDuringReview = [];
        settledAs("aborted", "interrupted");
        return;
      }
      if (deps.state.reviewsPaused) {
        settledAs("skipped", "disabled");
        await settlePausedExchange({
          queuedCheckpointFailure: reviewCheckpointFailureFor(window),
          notify: deps.warnEvidenceMethod,
          evidencePolicy: primaryEvidencePolicy(deps.config, deps.state),
          cwd: deps.cwd(),
          checkpointScope: deps.state.checkpointScope,
          config: reviewConfig,
          evidence: window.evidence,
          actingUsage,
          window,
        });
        return;
      }

      if (reviewInput?.interrupted) {
        // #1220: the user already redirected this settlement. No reviewer
        // starts and nothing is recorded; the window keeps its baseline and
        // evidence, so the held input's turn is reviewed with this work.
        settledAs("skipped", "user");
        reviewInput.close();
        if (!deps.state.reviewInProgress && deps.state.reviewActivityToken === undefined) {
          await sendNoticeWhileSessionActive(noticeTarget, USER_INPUT_PREVENTED_NOTICE, isCurrentSession);
          await releaseQueuedUserInputs(deps.pi, deps.state, isCurrentSession, () => deps.persist(), deps.config, deps.prompts);
        }
        return;
      }

      // Capture alongside ownership, before evidence draining or persistence
      // can yield to a settings apply. A deferred choice belongs to a later review.
      const reviewEvidencePolicy = primaryEvidencePolicy(deps.config, deps.state);
      deps.state.reviewInProgress = true;
      ownedReviewToken = beginOwnedReviewActivity();
      deps.state.reviewActivityToken = ownedReviewToken;
      let settleReview!: () => void;
      const reviewSettled = new Promise<void>((resolvePromise) => { settleReview = resolvePromise; });
      activeReviewSettled = reviewSettled;
      // Assigned before finally resolves settled: /review-cancel may resume
      // immediately at that boundary, before the completion branch below.
      let output: ReviewRunOutput | undefined;
      // The terminal-input listener must be installed before any await so Escape
      // (and /review-cancel) can abort while evidence drains or state persists;
      // the handler itself gates on reviewInProgress.
      const reviewAbort = createReviewAbortController({
        signal: undefined,
        noticeTarget,
        state: deps.state,
        isSessionActive: () => deps.isSessionActive(),
        cancellation: deps.cancellation,
        settled: reviewSettled,
        describe: () => "the automatic review",
        getResult: () => output?.result,
      });
      reviewControl = activeReviewAbort = reviewAbort;
      try {
        // Finish any already-mutated transition whose persistence/warning failed.
        // New policy mutations are deferred while this review owns the window.
        await deps.applyPendingEvidenceSettings?.();
        await drainEvidenceCaptures();
        await deps.persist();
      } catch (error) {
        // Any failure after listener/coordinator registration must still
        // unregister, settle the review, and clear active references so session
        // shutdown and /review-cancel never observe stale state.
        deps.state.reviewInProgress = false;
        reviewAbort.cleanup();
        if (activeReviewAbort === reviewAbort) activeReviewAbort = undefined;
        settleReview();
        if (activeReviewSettled === reviewSettled) activeReviewSettled = undefined;
        throw error;
      }
      if (!deps.isSessionActive()) {
        settledAs("stale", "session-changed");
        deps.state.reviewInProgress = false;
        reviewAbort.cleanup();
        if (activeReviewAbort === reviewAbort) activeReviewAbort = undefined;
        settleReview();
        if (activeReviewSettled === reviewSettled) activeReviewSettled = undefined;
        return;
      }
      // No run signal exists at settlement time (the last low-level run has
      // already finished); cancellation still flows through escape terminal
      // input, /review-cancel, and session shutdown.
      const statusTracker = createStatusTracker(noticeTarget, "review-gate", "reviewing changes");
      activeStatusTracker = statusTracker;
      // #758: this run's verdict belongs to the exchange generation it started
      // from. An automatic Git-loss settlement can commit its gap and then await
      // its reviewer, and a manual review can record and arm a newer exchange on
      // this same window during that await. Recording against the CURRENT window
      // would relabel that newer exchange as the response to a verdict that never
      // reviewed it, so the transmission boundary re-proves the generation.
      const boundExchange = window.activeExchange;
      const boundCount = window.exchanges.length;
      const boundNextSequence = window.nextExchangeSequence;
      // #1079: usage an earlier paused settlement carried for this exchange is
      // recorded by the review that completes it. It is taken at that
      // completion, because a paused settlement this review waits for carries
      // its usage only once it defers (#1138). When the review leaves the
      // exchange uncompleted, any usage it took and this turn's own are carried
      // on, as soon as the review settles: before any later await, so a paused
      // settlement woken by the review's claim release cannot commit first.
      let takenUsage: TokenUsage | undefined;
      const takeCarriedUsage = (): TokenUsage | undefined => {
        if (isCurrentSession()) takenUsage = combineTokenUsage(takenUsage, takeCarriedUsageFor(boundExchange));
        return takenUsage;
      };
      const carryUncompletedUsage = (): void => {
        if (isCurrentSession()) carryUsageFor(boundExchange, window, combineTokenUsage(takenUsage, actingUsage));
      };
      const queuedCheckpointFailure = reviewCheckpointFailureFor(window);
      try {
        output = await runReview({
          observation,
          evidencePolicy: reviewEvidencePolicy,
          readiness,
          // #758: automatic Primary settlement is a supported Pi Primary flow,
          // so a proven loss of the window's live-armed Git before-state may
          // settle as the bounded forward-only gap. Other callers, including the
          // native lane, never adopt a replacement basis: for them a proven loss
          // stays the ordinary #803 typed evidence outcome.
          allowGitBaselineReplacement: true,
          // #1138: a collision here would escape agent_settled as an uncaught
          // extension error, so this review waits for the window's owner. A run
          // that starts during the wait shares the exchange and reviews it.
          waitForWindowOwner: {
            isActive: isCurrentSession,
            deferAfterWait: () => agentRunGeneration !== settlementRunGeneration,
          },
          ownsReviewWindow: () => isCurrentSession() && deps.state.reviewWindow === window,
          // #758: a replacement basis is only sound once this turn's tracked
          // writers stopped, and readiness is a LIVE fact — a group or subtask can
          // start while the settlement's capture and warning are pending. With any
          // still running or unverifiable, adoption defers and the window keeps its
          // proved-lost basis and its exchange, exactly as the manual flow does.
          allowGitBaselineAdoption: () => {
            const background = currentBackgroundReadiness();
            return background.running.length === 0
              && background.unverifiable.length === 0
              && deps.reviewReadiness().length === 0;
          },
          cwd: deps.cwd(),
          checkpointScope: deps.state.checkpointScope,
          request: buildRequestContext(deps.state, deps.state.reviewWindow, { priorFeedback: "latest" }),
          before: reviewBefore,
          config: reviewConfig,
          evidence: window.evidence,
          correctionAttemptCount: getCorrectionAttemptCount(window),
          actingUsage,
          takeCarriedUsage,
          window,
          signal: reviewAbort.signal,
          notify: (message) => isLocalReviewWarning(message) && deps.warnEvidenceMethod && deps.isSessionActive()
            ? deps.warnEvidenceMethod(message)
            : sendNoticeWhileSessionActive(noticeTarget, message, () => deps.isSessionActive()),
          onUpdate: (message) => statusTracker.update(message),
          onInvocationPrepared: () => deps.persist(),
          requireNewToolActivity: true,
          // #803: the window's queued originating failure settles through the
          // shared typed path inside this owned review lifecycle.
          queuedCheckpointFailure,
        }).finally(carryUncompletedUsage);
      } catch (error) {
        if (!isCurrentSession()) {
          settledAs("stale", "session-changed");
          return;
        }
        await releaseInputIfOwned();
        throw error;
      } finally {
        await statusTracker.clear({ immediate: reviewAbort.signal.aborted, signal: reviewAbort.signal });
        if (activeStatusTracker === statusTracker) {
          activeStatusTracker = undefined;
        }
        reviewAbort.cleanup();
        if (activeReviewAbort === reviewAbort) {
          activeReviewAbort = undefined;
        }
        settleReview();
        if (activeReviewSettled === reviewSettled) {
          activeReviewSettled = undefined;
        }
        // A resumed conversation may need the active review artifacts.
      }

      if (!isCurrentSession()) {
        settledAs("stale", "session-changed");
        await output.releaseReviewedBaseline?.();
        return;
      }
      // Until a later boundary says otherwise, the run ended with no verdict to record.
      settledAs("skipped", "settlement");
      // A cancellation that landed during status cleanup wins over every
      // no-change, no-invocation and consumption path below.
      const cancelled = reviewAbort.signal.aborted || output.result?.error === "aborted";
      // #758: the generation this run settled against authorizes everything that
      // follows — closing the window as well as recording a verdict. An unchanged
      // settlement records no verdict at all, so it needs this guard too: closing
      // after newer work armed another exchange would retire a baseline for work
      // this run never compared.
      const settledExchange = output.settledExchange;
      const ownsSettledExchange = (): boolean => isCurrentSession() && deps.state.reviewWindow === window
        && window.nextExchangeSequence === boundNextSequence
        && (settledExchange === undefined
          ? window.activeExchange === boundExchange && window.exchanges.length === boundCount
          : window.activeExchange === undefined && window.exchanges.at(-1) === settledExchange);
      /**
       * #1214: drop this attempt without a verdict. The window, its evidence and
       * its due marker are untouched, so the next settlement reviews the same
       * work against a fresh capture.
       */
      const discardForBackground = async (notify = true): Promise<void> => {
        settledAs("deferred", "not-ready");
        await output?.releaseReviewedBaseline?.();
        if (!isCurrentSession()) return;
        const releasedInput = deps.state.queuedUserInputsDuringReview.length > 0;
        await releaseInputIfOwned();
        if (!isCurrentSession() || deps.state.reviewWindow !== window) return;
        // The retried review must disclose this window's evidence gap again.
        if (queuedCheckpointFailure !== undefined) rememberReviewCheckpointFailure(window, queuedCheckpointFailure);
        await resumeDiscardedReview({
          noticeTarget, window, releasedInput,
          shellRevision: admittedBackground.revision,
          runGeneration: settlementRunGeneration,
        });
        if (notify) {
          // A newer turn that armed its own exchange is reviewed when it settles.
          await sendNoticeWhileSessionActive(noticeTarget, window.nextExchangeSequence !== boundNextSequence
            ? "review gate: automatic review result was not recorded because its exchange changed"
            : readiness.notice(missingWakeGuidance), () => deps.isSessionActive());
        }
      };
      // An unchanged outcome closes the window, so it needs the same live check
      // as a verdict. Outcomes that never compared the workspace keep their own
      // reporting below and change nothing.
      const comparedWorkspace = output.noReviewReason !== "superseded_by_newer_run"
        && output.noReviewReason !== "window_changed_while_waiting"
        && output.noReviewReason !== "snapshot_evidence_unavailable"
        && output.noReviewReason !== "git_loss_gap_without_review"
        && output.noReviewReason !== "git_loss_adoption_deferred";
      // An outcome whose exchange was already replaced keeps its own guards below.
      if (!cancelled && (output.noReviewReason === "background_deferred"
        || (comparedWorkspace && ownsSettledExchange() && !await readiness.check()))) {
        await discardForBackground();
        return;
      }
      if (!isCurrentSession()) {
        settledAs("stale", "session-changed");
        await output.releaseReviewedBaseline?.();
        return;
      }
      // #803: only a non-cancelled outcome that handled the queued originating
      // failure consumes it; a cancellation or failure keeps it queued.
      if (output.queuedCheckpointFailureHandled && !cancelled && ownsSettledExchange()) clearReviewCheckpointFailure(window);

      if (!output.changed && !cancelled) {
        if (!ownsSettledExchange()) {
          settledAs("stale", "replaced");
          // Newer work owns this window now. Nothing is closed, cleared, or
          // consumed; queued input is released only while this turn still owns
          // review activity.
          await releaseInputIfOwned();
          return;
        }
        if (output.noReviewReason === "reviewer_unavailable") {
          await sendNoticeWhileSessionActive(
            noticeTarget,
            "review gate: automatic review deferred because no configured reviewer is currently available; the preserved review window stays open until a reviewer can run; use /review-settings",
            () => deps.isSessionActive(),
          );
          await releaseInputIfOwned();
          return;
        }
        // An unchanged settlement records no snapshot pass, so it never retires
        // the replacement basis a proven Git before-state loss left behind.
        const keepReplacement = keepsForwardOnlyRawBasis(window, deps.cwd());
        if (output.noReviewReason === "no_new_reviewable_activity") {
          // Keep the actual review identity/artifacts, not a fabricated verdict
          // over the later workspace. Warn only when the completed response
          // exchange detected a post-pass delta; an unchanged confirmation is
          // not itself a new safety problem. The exchange delta is the
          // post-pass comparison, never the window's cumulative workspace diff.
          const pass = window.reviewHistory.at(-1)!;
          // The delta belongs to the exchange THIS run settled, never to a newer
          // completion that appeared while this run was in status cleanup.
          const exchange = settledExchange ?? window.exchanges.at(-1);
          const unattributedChanges = Boolean(exchange
            && (exchange.workspaceChanges.length > 0 || exchange.sideEffectChanges.length > 0));
          if (unattributedChanges) {
            await sendNoticeWhileSessionActive(
              noticeTarget,
              `WARNING: review gate: Unattributed changes were detected after review ${pass.sequence} passed. They could not be attributed to the running model and were not subject to further review.`,
              () => deps.isSessionActive(),
            );
          }
          if (exchange && exchange.workspaceChanges.length === 0 && exchange.sideEffectChanges.length === 0
            && !exchange.evidenceEvents.some(isReviewableToolObservation) && !keepReplacement && ownsSettledExchange()) {
            // Preserve ordinary unchanged-response ownership. Drift or fresh
            // incomplete observations stay available for explicit review.
            closeReviewWindow(deps.state, true);
          }
          await releaseInputIfOwned();
          return;
        }
        if (output.noReviewReason === "unchanged_deferred_response") {
          await releaseInputIfOwned();
          return;
        }
        if (output.noReviewReason === "no_new_tool_activity") {
          // #461: keep the window, its evidence and history open for a later
          // qualifying turn or /review-now; never settle or accept feedback here.
          if (hasUnresolvedReview(window)) {
            await sendNoticeWhileSessionActive(
              noticeTarget,
              "review gate: automatic review skipped because no new qualifying tool call was recorded since the last review; the earlier requested changes remain unresolved. Use /review-now to review the current workspace.",
              () => deps.isSessionActive(),
            );
          }
          await releaseInputIfOwned();
          return;
        }
        if (!keepReplacement && ownsSettledExchange()) closeReviewWindow(deps.state, true);
        await releaseInputIfOwned();
        return;
      }

      if (cancelled) {
        // Nothing records the handed-off after descriptor on this exit.
        await output.releaseReviewedBaseline?.();
        if (reviewAbort.getReason() === "user_input") {
          // #1220: interrupted, not cancelled. No verdict is recorded, the
          // window keeps the outstanding evidence, and the held input is
          // released once, in order.
          settledAs("aborted", "user");
          if (isCurrentSession()) await sendNoticeUnlessItThrows(noticeTarget, USER_INPUT_INTERRUPTED_NOTICE);
          await releaseInputIfOwned();
          return;
        }
        if (reviewAbort.getReason() !== "escape" && reviewAbort.getReason() !== "manual") {
          // A reviewer returning aborted is not proof that the user cancelled.
          settledAs("aborted", "interrupted", "warn");
          if (isCurrentSession()) await sendNoticeUnlessItThrows(noticeTarget, automaticReviewFailureNotice({ kind: "interrupted" }));
          await releaseInputIfOwned();
          return;
        }
        settledAs("cancelled", "user");
        await reviewAbort.notifyCancellation();
        if (!ownsReviewActivity()) return;
        deps.state.reviewInProgress = false;
        // Count the queued user inputs that are deliberately dropped with this
        // cancellation so the notice below never invents or leaks content. The
        // ledger is the source of truth for what is cleared: every reachable
        // current entry carries its durable delivery record, old-only entries
        // without one are still counted (never silently dropped), and ledger
        // occurrences whose only record is an in-flight delivery
        // (dispatching/uncertain) may still land and are never counted as
        // definitely dropped. The count is computed before the deliveries below
        // are cancelled and the queued-input ledger is cleared.
        const inFlightByMessage = new Map<string, number>();
        for (const delivery of deps.state.pendingModelDeliveries) {
          if (delivery.kind === "queued_user_input" && (delivery.status === "dispatching" || delivery.status === "uncertain")) {
            inFlightByMessage.set(delivery.message, (inFlightByMessage.get(delivery.message) ?? 0) + 1);
          }
        }
        let droppedInputCount = 0;
        for (const message of deps.state.queuedUserInputsDuringReview) {
          const inFlight = inFlightByMessage.get(message) ?? 0;
          if (inFlight > 0) {
            inFlightByMessage.set(message, inFlight - 1);
            continue;
          }
          droppedInputCount += 1;
        }
        for (const delivery of deps.state.pendingModelDeliveries) {
          if (delivery.kind === "queued_user_input" && delivery.status === "queued") {
            delivery.status = "cancelled";
            delivery.diagnostic = "The review was explicitly cancelled before this queued input was released.";
            deps.prompts?.released(delivery, "cancelled");
          }
        }
        deps.state.queuedUserInputsDuringReview.splice(0);
        // Make the cancellation durable immediately: cancelled deliveries must
        // never be re-dispatched by a later restore, and the cleared ledger must
        // not be resurrected.
        await deps.persist();
        if (droppedInputCount > 0) {
          // Explicit count-only notice: dropped input is never resent
          // automatically and its content is never echoed.
          await sendNoticeWhileSessionActive(
            noticeTarget,
            `review gate: ${droppedInputCount} queued user input(s) were dropped when the review was cancelled and will not be sent automatically; resend them if still needed`,
            isCurrentSession,
          );
        }
        return;
      }

      if (output.noReviewReason === "superseded_by_newer_run" || output.noReviewReason === "window_changed_while_waiting") {
        // #1138: this review waited for the window's owner and then had no
        // exchange of its own to review. No verdict was recorded and the window
        // stays open. A newer run's settlement reviews the shared exchange;
        // without one nothing else is scheduled to, so the user is told.
        if (output.noReviewReason === "window_changed_while_waiting" && deps.state.reviewWindow === window) {
          await sendNoticeWhileSessionActive(
            noticeTarget,
            "review gate: automatic review skipped because the review window changed while it waited for another review or settlement to finish; no verdict was recorded for this turn and the window stays open. Use /review-now to review the current workspace.",
            () => deps.isSessionActive(),
          );
        }
        await releaseInputIfOwned();
        return;
      }

      if (output.noReviewReason === "snapshot_evidence_unavailable"
        || output.noReviewReason === "git_loss_gap_without_review"
        // A tracked writer kept this settlement from replacing the lost Git
        // before-state. No reviewer ran, so this is the same no-verdict exit:
        // never a "reviewer failed" report, and the window stays open for retry.
        || output.noReviewReason === "git_loss_adoption_deferred") {
        // The shared settlement already warned. No verdict was recorded, and an
        // unmeasured interval is not an unchanged response. Keep the window,
        // its obligations and any forward-only basis open; queued user input is
        // released.
        if (output.noReviewReason === "git_loss_adoption_deferred") {
          // The settlement already named the tracked work; only arm the resume.
          await discardForBackground(false);
          return;
        }
        await releaseInputIfOwned();
        return;
      }

      // The response exchange this run's recorded verdict armed authorizes
      // delivery. Recording yields to persistence, and a newer review can
      // complete and replace that exchange during the notification and dispatch
      // awaits, so delivery is re-authorized at each boundary.
      let responseExchange: typeof window.activeExchange;
      const ownsResponseExchange = (): boolean => isCurrentSession() && responseExchange !== undefined
        && deps.state.reviewWindow === window && window.activeExchange === responseExchange;
      const transmit = async (
        details: ReviewTransmissionPass, onRecorded?: () => void,
      ): Promise<PendingModelDelivery | undefined> => {
        try {
          const message = await renderReviewTransmissionMessage(details);
          const ready = await readiness.check();
          if (!ready && ownsSettledExchange()) {
            await discardForBackground();
            return undefined;
          }
          if (!isCurrentSession()) {
            settledAs("stale", "session-changed");
            await details.output.releaseReviewedBaseline?.();
            return undefined;
          }
          // The readiness check is the last await. Everything after it is synchronous: the
          // exchange check, the recording, and the caller's correction
          // bookkeeping commit together, or nothing changes at all.
          if (!ownsSettledExchange()) {
            // A refused verdict records nothing, arms nothing, and delivers
            // nothing. Its reviewed baseline was never reachable from state, so
            // this run still owns its release; queued input is not held hostage
            // to a verdict that no longer belongs to the window.
            settledAs("stale", "replaced");
            await details.output.releaseReviewedBaseline?.();
            await sendNoticeWhileSessionActive(noticeTarget,
              "review gate: automatic review result was not recorded because its exchange changed",
              () => deps.isSessionActive());
            await releaseInputIfOwned();
            return undefined;
          }
          if (reviewInput?.interrupted) {
            // #1220: input confirmed after the reviewer returned but before the
            // verdict recorded still interrupts. Nothing is recorded or sent.
            settledAs("aborted", "user");
            await details.output.releaseReviewedBaseline?.();
            if (isCurrentSession()) await sendNoticeUnlessItThrows(noticeTarget, USER_INPUT_INTERRUPTED_NOTICE);
            await releaseInputIfOwned();
            return undefined;
          }
          // Synchronously with recording: later input no longer interrupts and
          // is released after this verdict's feedback.
          reviewInput?.close();
          recordReviewTransmissionPass(details);
          recorded = true;
          settledAs("succeeded", "completion");
          responseExchange = window.activeExchange;
          onRecorded?.();
          // Publish the pending message with the verdict, not after the UI notice.
          const queued = output.invocationDir && responseExchange
            ? queueAutomaticTransmission(deps.state, output.invocationDir, details.action, message,
              { windowId: window.id, exchangeSequence: responseExchange.sequence })
            : undefined;
          // The new after descriptor is reachable from state; save before
          // retiring the previous response baseline. On save failure retain both.
          await deps.persist();
          if (!ownsResponseExchange()) {
            // The feedback is recorded and its response basis is live, but this
            // run no longer owns the exchange that response belongs to. The
            // obsolete message is never sent into a newer context.
            await sendNoticeWhileSessionActive(noticeTarget,
              "review gate: automatic review feedback was recorded but not sent because its response exchange changed",
              () => deps.isSessionActive());
            await releaseInputIfOwned();
            return undefined;
          }
          return queued;
        } catch (error) {
          // A transmission that fails before recording feedback never hands off
          // the after descriptor. Once reachable from state, retain on any save
          // failure rather than deleting an in-memory or persisted reference.
          if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
          throw error;
        }
      };
      const deliver = (delivery: PendingModelDelivery): Promise<void> =>
        deliverAutomaticTransmission(deps.pi, noticeTarget, delivery,
          isCurrentSession, deps.persistAutomaticDelivery, ownsResponseExchange);
      if (output.result?.verdict === "pass") {
        const transmission = await transmit({
          state: deps.state,
          output,
          source: "automatic",
          disposition: "sent_for_observation",
          action: "passed",
        });
        if (transmission === undefined) return;
        await sendNoticeWhileSessionActive(
          noticeTarget,
          `review gate: ${output.result.error === "partial_reviewer_error" ? "passed with reviewer warnings" : "passed"} (${formatTokenUsage(output.result.usage)})${output.evidenceMethod && output.evidenceMethod !== "snapshot" ? ` — ${evidenceMethodNotice(output.evidenceMethod)}` : ""}`,
          () => deps.isSessionActive(),
        );
        await deliver(transmission);
        await releaseInputIfOwned();
        return;
      }

      if (output.result?.verdict === "needs_changes") {
        // Retain successful discovery for inspection without treating it as
        // correction progress. Failed discovery results counted previously.
        const evidenceEventCount = window.evidence.events.reduce((count, event) =>
          count + Number(event.phase !== "peer_message" && (!isDiscoveryTool(event.toolName) || event.isError === true)), 0);
        if (isRepeatedNoProgressFeedback({
          previous: window.lastCorrectionFeedback,
          result: output.result,
          changes: output.changes,
          evidenceEventCount,
        })) {
          const transmission = await transmit({
            state: deps.state,
            output,
            source: "automatic",
            disposition: "sent_at_cap",
            action: "deferred",
          });
          if (transmission === undefined) return;
          await sendNoticeWhileSessionActive(
            noticeTarget,
            [
              `review gate: repeated changes requested with no new correction evidence (${formatTokenUsage(output.result.usage)})`,
              "Reviewer feedback matched the previous blocking feedback, and the correction turn produced no new correction evidence or file-change fingerprint.",
              "Stopping automatic correction to avoid a loop.",
            ].join("\n"),
            () => deps.isSessionActive(),
          );
          await deliver(transmission);
          await releaseInputIfOwned();
          return;
        }

        const correctionFeedback = createCorrectionFeedbackMarker({
          result: output.result,
          changes: output.changes,
          evidenceEventCount,
        });
        if (window.correctionCycles >= reviewConfig.maxCorrectionCycles) {
          const deferredTransmission = await transmit({
            state: deps.state,
            output,
            source: "automatic",
            disposition: "sent_at_cap",
            action: "deferred",
          }, () => {
            // Correction bookkeeping belongs to the verdict that recorded. A
            // refused verdict never reaches this callback, so it cannot authorize
            // a capped continuation or reset a newer exchange's cycle budget.
            window.lastCorrectionFeedback = correctionFeedback;
            window.lastCappedFollowUp = buildReviewAuthorizationMessage({
              reviewSequence: output!.reviewSequence!,
              bundleDir: output!.bundleDir!,
            });
          });
          if (deferredTransmission === undefined) return;
          await sendNoticeWhileSessionActive(
            noticeTarget,
            [
              `review gate: changes requested, automatic correction cap reached (${formatTokenUsage(output.result.usage)})`,
              "Reviewer feedback is queued for the implementing model, but automatic correction is deferred.",
              `Prompt again or use /review-continue to authorize another ${reviewConfig.maxCorrectionCycles} automatic correction cycle(s). Use /review-clear to start over.`,
            ].join("\n"),
            () => deps.isSessionActive(),
          );
          await deliver(deferredTransmission);
          await releaseInputIfOwned();
          return;
        }
        const transmission = await transmit({
          state: deps.state,
          output,
          source: "automatic",
          disposition: "sent_for_correction",
          action: "correction_required",
        }, () => {
          window.lastCorrectionFeedback = correctionFeedback;
          window.correctionCycles += 1;
        });
        if (transmission === undefined) return;
        await sendNoticeWhileSessionActive(
          noticeTarget,
          `review gate: changes requested (${formatTokenUsage(output.result.usage)})`,
          () => deps.isSessionActive(),
        );
        await deliver(transmission);
        await releaseInputIfOwned();
        return;
      }

      const failed = reviewerFailureNotice(output);
      if (output.result) {
        const transmission = await transmit({
          state: deps.state,
          output,
          source: "automatic",
          disposition: "sent_review_error",
          action: "review_error",
        });
        if (transmission === undefined) return;
        await deliver(transmission);
      }
      await sendNoticeWhileSessionActive(noticeTarget, failed, () => deps.isSessionActive());
      await releaseInputIfOwned();
    } catch (error) {
      // Last boundary for the automatic hook only. A genuine error racing
      // cancellation is still a failure; never turn it into a cancellation,
      // retry delivery, or certify work here.
      if (!isCurrentSession()) { settledAs("stale", "session-changed"); return; }
      settledAs("failed", recorded ? "completion" : "error", "error");
      const notice = automaticReviewFailureNotice({
        kind: "failure", recorded, retryAt: "a later turn",
        snapshotFailureFallback: primaryEvidencePolicy(deps.config).snapshotFailureFallback,
        // #1220: a user-input interruption is not a cancellation; keep the
        // genuine failure visible. #1202: so does a Git child that may still
        // be running.
        error: reviewControl?.signal.aborted && reviewControl.getReason() !== "user_input" && !isCleanupUnconfirmed(error)
          ? new Error("failure during cancellation") : error,
      });
      await sendNoticeUnlessItThrows(noticeTarget, notice);
    } finally {
      reviewInput?.close();
      if (activeAutomaticInput === reviewInput) activeAutomaticInput = undefined;
      if (agentSettlementInputHold === settlement) agentSettlementInputHold = undefined;
      if (ownsReviewActivity()) deps.state.reviewInProgress = false;
      try {
        if (isCurrentSession()) await deps.persist();
      } catch (error) {
        if (isCurrentSession()) await sendNoticeUnlessItThrows(noticeTarget, reviewStateSaveNotice(error));
      } finally {
        // Reset/rebind or a queued-input release cannot substitute for this
        // asynchronous review's settlement, including failure/inactive exits.
        endOwnedReviewActivity(ownedReviewToken);
        if (deps.state.reviewActivityToken === ownedReviewToken) deps.state.reviewActivityToken = undefined;
      }
    }
  };

  const prepareReviewerQuestion = async (commandName: string, ctx: unknown): Promise<ReviewGateState["reviewWindow"]> => {
    if (!agentRunActive && commandContextIsIdle(ctx)) {
      return;
    }

    reviewerQuestionPausePending = true;
    const paused = new Promise<ReviewGateState["reviewWindow"]>((resolve, reject) => {
      reviewerQuestionPauseWaiters.add((error, disabledWindow) => error ? reject(error) : resolve(disabledWindow));
    });
    const delivered = await sendSteeringPrompt(
      deps.pi,
      [
        `Reviewer consultation requested by /${commandName}.`,
        "Pause implementation at this steering boundary. Do not call any more tools or modify files after receiving this message.",
        "End this turn so the reviewer can inspect the workspace; its response will be provided next. The browser remains live during review and page effects may continue.",
      ].join(" "),
    );
    if (!delivered) {
      reviewerQuestionPausePending = false;
      releaseReviewerQuestionPauseWaiters();
      throw new Error("review gate: cannot pause the active turn because sendUserMessage is unavailable");
    }
    return await paused;
  };

  return {
    armAgentRun,
    onMessageStart,
    onAgentEnd,
    onAgentSettled,
    trackEvidenceCapture,
    drainEvidenceCaptures,
    observeBackgroundToolResult(toolName: string, result: unknown) {
      if (deps.backgroundShell()) return;
      orchestratorBackgroundReadiness.observeToolResult(toolName, result, isToolError(result));
    },
    currentBackgroundReadiness,
    workspaceActivity,
    attachBackgroundLifecycle() {
      const shell = deps.backgroundShell();
      unsubscribeBackgroundLifecycle = shell ? shell.subscribe(handleBackgroundLifecycle) : undefined;
    },
    resetForSessionStart() {
      agentSettlementInputHold = undefined;
      activeAutomaticInput?.close();
      activeAutomaticInput = undefined;
      carriedSettlementUsage = new WeakMap();
      reviewDisabledWindow = undefined;
      backgroundMonitorGeneration += 1;
      backgroundCompletionMonitor = undefined;
      backgroundReviewDeferred = false;
      pendingNativeCompletionRevision = undefined;
      orchestratorBackgroundReadiness.clear();
      const shell = deps.backgroundShell();
      if (shell && !unsubscribeBackgroundLifecycle) {
        unsubscribeBackgroundLifecycle = shell.subscribe(handleBackgroundLifecycle);
      }
    },
    prepareReviewerQuestion,
    isSettlementInputHoldActive() {
      return agentSettlementInputHold !== undefined;
    },
    noteUserInput() {
      if (agentSettlementInputHold !== undefined) activeAutomaticInput?.userMessage();
    },
    triggeringFailure() {
      return triggeringMessageReviewFailure;
    },
    clearTriggeringFailure() {
      triggeringMessageReviewFailure = undefined;
    },
    async shutdownReview() {
      const reviewSettled = activeReviewSettled;
      activeReviewAbort?.shutdown();
      activeReviewAbort = undefined;
      await reviewSettled;
    },
    async clearStatusTracker() {
      await activeStatusTracker?.clear({ immediate: true });
      activeStatusTracker = undefined;
    },
    resetForShutdown() {
      reviewDisabledWindow = undefined;
      carriedSettlementUsage = new WeakMap();
      agentRunActive = false;
      reviewerQuestionPausePending = false;
      backgroundMonitorGeneration += 1;
      backgroundReviewDeferred = false;
      pendingNativeCompletionRevision = undefined;
      orchestratorBackgroundReadiness.clear();
      unsubscribeBackgroundLifecycle?.();
      unsubscribeBackgroundLifecycle = undefined;
      releaseReviewerQuestionPauseWaiters();
    },
  };
}

