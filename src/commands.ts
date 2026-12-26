import { automaticReviewEnabled, resolveReviewers, reviewerDisplayLabel, type ReviewGateConfig } from "./config";
import { join } from "node:path";
import { nameBlockers } from "./review-readiness";
import { removeTransientWindowBundle } from "./bundle";
import { randomUUID } from "node:crypto";
import { captureReviewCheckpoint, loadReviewCheckpoint, releaseReviewCheckpoint } from "./review-checkpoint";
import {
  buildRequestContext,
  continueCappedCorrection,
  clearReviewState,
  closeReviewWindow,
  getCorrectionAttemptCount,
  getReviewerQuestionWindow,
  keepsForwardOnlyRawBasis,
  recordAcceptedReviewerQuestion,
  recordReviewerFeedbackAndArmExchange,
  type ReviewGateState,
  type ReviewBaseline,
} from "./state";
import { ReviewerQuestionSupersededError, runAskReviewer, runReview } from "./review";
import { primaryEvidencePolicy, evidenceMethodNotice, latchPrimarySnapshotFallback, PRIMARY_SNAPSHOT_RECOVERED_USER_NOTE, TOOLS_ONLY_LABEL } from "./review-evidence";
import { clearReviewCheckpointFailure, describeReviewCheckpointFailure, isLocalReviewWarning, rememberReviewCheckpointFailure, reviewCheckpointFailureFor, snapshotFallbackWarning } from "./review-checkpoint-failure";
import { sendPrimaryEvidenceWarning } from "./activation/primary-evidence";
import { extractSignal, isEscapeTerminalInput, onTerminalInput, sendNotice, sendFollowUp, sendSteeringPrompt, createStatusTracker } from "./pi";
import { reviewCancellationMessage, type ActiveReviewCancellation, type ReviewCancellationCoordinator } from "./review-cancellation";
import { formatTokenUsage } from "./usage";
import type { ReviewFinding, ReviewResult } from "./schema";
import { createReviewTransmissionMessage, deliverReviewTransmission, type ReviewTransmissionAction } from "./transmission";
import { dispatchModelDelivery, isNotificationDeliveryKind, queueModelDelivery } from "./durable-delivery";
import { editNativeTextField, type NativeTextFieldUi } from "./native-text-field";
import { routeForegroundEscape } from "./foreground-escape";
import type { ReviewObservation } from "./review-observation";
import type { PromptTiming } from "./activation/prompt-timing";
import { logApplicationEvent, type ApplicationEvent } from "./session-host/application-events";

export interface RegisterCommandsInput {
  pi: unknown;
  cwd: () => string;
  config: ReviewGateConfig;
  getConfig?: () => ReviewGateConfig;
  state: ReviewGateState;
  isSessionActive?: () => boolean;
  sessionSignal?: AbortSignal;
  cancellation?: ReviewCancellationCoordinator;
  /** May resolve with a retired #491 review-disabled window for this question alone (#803). */
  prepareReviewerQuestion?: (commandName: string, ctx: unknown) => Promise<void | ReviewGateState["reviewWindow"]>;
  onStateChanged?: () => void | Promise<void>;
  releaseQueuedUserInputs?: () => Promise<void>;
  prompts?: Pick<PromptTiming, "released" | "manualReviewStarted">;
  /**
   * #758: tracked background writers that must reach an idle transition before a
   * manual review may adopt a forward-only replacement basis for a lost Git
   * before-state — the same readiness the automatic settlement gates before
   * calling `runReview`. A writer that is idle while the replacement is captured
   * and resumes afterwards makes that capture prove nothing about the lost
   * interval, so adoption is deferred while anything is running or unverifiable.
   * Absent, the host tracks no background writers.
   */
  backgroundWriterReadiness?: () => { running: readonly string[]; unverifiable: readonly string[] };
  /**
   * #1214: named active work, split by whether it can change the workspace, and
   * a revision that advances when work starts. A manual review never waits for
   * it: it warns, and keeps its window open while a writer could still add
   * changes to it.
   */
  workspaceActivity?: () => ActiveWork & { revision: string };
}

interface ActiveWork { writers: readonly string[]; readOnly: readonly string[] }

function manualReviewActivityNotice({ writers, readOnly }: ActiveWork): string | undefined {
  if (writers.length === 0 && readOnly.length === 0) return undefined;
  const research = readOnly.length > 0
    ? `Read-only research is still running (${nameBlockers(readOnly)}); it does not change the workspace, but its findings are not part of this review.`
    : undefined;
  return [
    "WARNING: review gate: /review-now is reviewing the workspace as it is now while background or agent work is active.",
    ...(writers.length > 0
      ? [`This work can still change the workspace: ${nameBlockers(writers)}. The result covers only the captured state; use /review-now again after the work finishes to review later changes.`]
      : []),
    ...(research ? [research] : []),
  ].join(" ");
}

export function registerCommands(input: RegisterCommandsInput): void {
  const rawRegisterCommand = getRegisterCommand(input.pi);
  if (!rawRegisterCommand) {
    return;
  }
  const registerCommand: RegisterCommand = (name, options) => rawRegisterCommand(name, {
    ...options,
    handler: async (args, ctx) => {
      let handlerFailed = false;
      try {
        return await options.handler(args, ctx);
      } catch (error) {
        handlerFailed = true;
        throw error;
      } finally {
        if (handlerFailed) {
          try { await input.onStateChanged?.(); } catch { /* preserve the command failure */ }
        } else {
          await input.onStateChanged?.();
        }
      }
    },
  });
  const isSessionActive = input.isSessionActive ?? (() => true);
  const currentConfig = () => input.getConfig?.() ?? input.config;
  // The assessment belongs to review.settle. Only the command knows whether
  // it used that assessment or discarded it after a cancellation or new turn.
  const observedCommand = (handler: (args: string, ctx: unknown, trace: {
    start(): ReviewObservation;
    interrupted(signal: AbortSignal | undefined): void;
    disposition(outcome: ApplicationEvent["outcome"], reason: ApplicationEvent["reason"]): void;
  }) => Promise<void>) => async (args: string, ctx: unknown): Promise<void> => {
    let observation: ReviewObservation | undefined;
    let started = 0;
    let outcome: ApplicationEvent["outcome"] = "skipped";
    let reason: ApplicationEvent["reason"] = "settlement";
    try {
      await handler(args, ctx, {
        start() {
          input.prompts?.manualReviewStarted();
          started = performance.now();
          return observation = { backend: "pi", conversationId: input.state.checkpointScope?.sessionId, correlationId: randomUUID() };
        },
        interrupted(signal) {
          const user = signal?.reason === "escape" || signal?.reason === "manual";
          outcome = user ? "cancelled" : "aborted";
          reason = user ? "user" : "interrupted";
        },
        disposition(result, cause) { outcome = result; reason = cause; },
      });
    } catch (error) {
      outcome = "failed";
      reason = "error";
      throw error;
    } finally {
      if (observation) logApplicationEvent({ ...observation, event: "review.complete", durationMs: performance.now() - started,
        outcome, reason, level: outcome === "failed" ? "error" : "info" });
    }
  };
  const sendCommandNotice = (ctx: unknown, message: string): Promise<void> =>
    isSessionActive() ? sendNotice(ctx, message) : Promise.resolve();

  registerCommand("review-gate-ping", {
    description: "Verify pi-review-gate is loaded.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      const reviewers = resolveReviewers(currentConfig()).reviewers.map(reviewerDisplayLabel).join(", ") || "none";
      await sendCommandNotice(ctx, `review gate: loaded; reviewers=${reviewers}; paused=${input.state.reviewsPaused}`);
    },
  });

  registerCommand("review-pause", {
    description: "Pause reviewer execution while continuing to collect turn evidence.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      if (input.state.reviewsPaused) {
        await sendCommandNotice(ctx, "review gate: reviews are already paused; turn evidence is still being collected");
        return;
      }
      input.state.reviewsPaused = true;
      await sendCommandNotice(ctx, input.state.reviewInProgress
        ? "review gate: reviews paused after the active review finishes; subsequent turn evidence will still be collected"
        : "review gate: reviews paused; turn evidence will still be collected");
    },
  });

  registerCommand("review-unpause", {
    description: "Resume reviewer execution after /review-pause.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      if (!input.state.reviewsPaused) {
        await sendCommandNotice(ctx, "review gate: reviews are already unpaused");
        return;
      }
      input.state.reviewsPaused = false;
      await sendCommandNotice(ctx, "review gate: reviews unpaused; the next eligible turn will review accumulated changes and evidence");
    },
  });

  registerCommand("review-clear", {
    description: "Clear review-gate context so the next prompt starts a fresh review window.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      if (input.state.reviewInProgress) {
        await sendCommandNotice(ctx, "review gate: cannot clear while a review is in progress; cancel the review first, then retry /review-clear");
        return;
      }
      const windows = [input.state.reviewWindow, input.state.lastQuestionWindow];
      const held = input.state.pendingModelDeliveries.filter(item => item.kind === "queued_user_input" && item.status === "queued");
      clearReviewState(input.state);
      for (const item of held) input.prompts?.released(item, "cancelled");
      await Promise.all(windows.map((window) => removeTransientWindowBundle(window)));
      await sendCommandNotice(
        ctx,
        `review gate: cleared; the next prompt will start fresh from the current workspace; bundle retention remains governed by retainBundles=${currentConfig().retainBundles}; reviewer sessions from the cleared window will not be reused`,
      );
    },
  });

  registerCommand("review-cancel", {
    description: "Cancel the active automatic or command-driven review and report process settlement.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      const active = input.cancellation?.current();
      if (!active) {
        await sendCommandNotice(ctx, "review gate: no active review to cancel");
        return;
      }
      active.requestCancel("manual");
      await active.acknowledgeCancellation();
      // Return alone is not process-settlement evidence. The owner exposes its
      // result before resolving settled, including when bounded cleanup is uncertain.
      await active.settled;
      await active.notifyCancellation();
    },
  });

  registerCommand("review-now", {
    description: "Run pi-review-gate against the current turn baseline.",
    handler: observedCommand(async (_args, ctx, trace) => {
      if (!isSessionActive()) {
        return;
      }
      if (input.state.reviewsPaused) {
        await sendCommandNotice(ctx, "review gate: reviews are paused; use /review-unpause before /review-now");
        return;
      }
      const window = input.state.reviewWindow;
      if (!window?.baseline) {
        await sendCommandNotice(ctx, "review gate: no active review window with a baseline");
        return;
      }
      // #193 slice D: pass the typed baseline through. A Git checkpoint
      // variant settles inside runReview through one frozen after-checkpoint;
      // a legacy snapshot keeps the existing settle semantics.
      const before = window.baseline;
      const reviewConfig = window.reviewConfig ?? currentConfig();
      if (!automaticReviewEnabled(reviewConfig)) {
        await sendCommandNotice(ctx, input.config.enabled
          ? "review gate: no configured reviewer is currently available for this review window; use /review-settings"
          : "review gate: automatic review is disabled by settings");
        return;
      }
      // Manual review does not suspend or close the Pi session's browser;
      // page scripts and network effects can continue while reviewers run.
      const statusTracker = createStatusTracker(ctx, "review-gate", "reviewing changes");
      let settleCommandReview!: () => void;
      const commandReviewSettled = new Promise<void>((resolvePromise) => { settleCommandReview = resolvePromise; });
      let output: Awaited<ReturnType<typeof runReview>> | undefined;
      const reviewAbort = createCommandReviewAbort(ctx, input.sessionSignal, {
        cancellation: input.cancellation,
        isSessionActive,
        settled: commandReviewSettled,
        describe: () => "the /review-now review",
        kind: "review",
        getResult: () => output?.result,
      });
      const reviewSignal = combineAbortSignals(extractSignal([ctx]), reviewAbort.signal);
      // #758: the exchange generation this run starts from, captured before the
      // settlement can complete or arm anything. Together with the exchange the
      // settlement itself completed, this is what the verdict is bound to.
      const boundExchange = window.activeExchange;
      const boundExchangeCount = window.exchanges.length;
      const activityAtStart = input.workspaceActivity?.();
      try {
        const activityNotice = activityAtStart && manualReviewActivityNotice(activityAtStart);
        if (activityNotice) await sendCommandNotice(ctx, activityNotice);
        output = await runReview({
          observation: trace.start(),
          evidencePolicy: primaryEvidencePolicy(input.config, input.state),
          // #758: this is a supported Pi Primary flow, so a proven loss of the
          // window's live-armed Git before-state may settle as the bounded
          // forward-only gap. Other callers never adopt a replacement basis: for
          // them a proven loss stays the ordinary #803 typed evidence outcome.
          allowGitBaselineReplacement: true,
          // #803: the window's queued originating failure settles through the
          // shared typed path; it is consumed below only once handled.
          queuedCheckpointFailure: reviewCheckpointFailureFor(window),
          cwd: input.cwd(),
          checkpointScope: input.state.checkpointScope,
          // #758: adopting a replacement basis is only sound once this turn's
          // tracked writers stopped. With one still running, adoption is deferred
          // and the window keeps its proved-lost basis and its exchange intact.
          allowGitBaselineAdoption: () => {
            const readiness = input.backgroundWriterReadiness?.();
            return readiness === undefined
              || (readiness.running.length === 0 && readiness.unverifiable.length === 0);
          },
          // `/review-clear` does not wait for this command (it checks the flag the
          // automatic and native runs set), so it can detach this window while the
          // settlement awaits. A Git-loss settlement may only commit against the
          // window the session still reviews.
          ownsReviewWindow: () => input.state.reviewWindow === window,
          request: buildRequestContext(input.state) || "Manual /review-now request",
          before,
          config: reviewConfig,
          evidence: window.evidence,
          correctionAttemptCount: getCorrectionAttemptCount(window),
          window,
          signal: reviewSignal,
          notify: (message) => isLocalReviewWarning(message) && isSessionActive()
            ? sendPrimaryEvidenceWarning(ctx, message) : sendCommandNotice(ctx, message),
          onUpdate: (message) => statusTracker.update(message),
          onInvocationPrepared: () => input.onStateChanged?.(),
        });
      } finally {
        await statusTracker.clear({ immediate: reviewSignal?.aborted, signal: reviewSignal });
        reviewAbort.cleanup();
        settleCommandReview();
      }

      if (!isSessionActive()) {
        trace.disposition("stale", "session-changed");
        await output.releaseReviewedBaseline?.();
        return;
      }
      // `/review-clear`, `/review`, and `/review-undo` can detach this window
      // object while this command awaits a warning, a reviewer, or a
      // transmission. Whatever that settlement already committed stays with the
      // window it belongs to, but a detached window's verdict is never recorded
      // into the session's current window, never closes or re-arms one, and is
      // never delivered as fresh reviewer feedback.
      // Identity is asserted SYNCHRONOUSLY immediately before every state
      // mutation: an async check would itself yield on the way to a false
      // answer and open the very gap this guard exists to close.
      const ownsWindow = () => input.state.reviewWindow === window;
      let baselineHandedOff = false;
      let detachedNoticeSent = false;
      // #758: the window object cannot make this verdict current on its own. This
      // run may commit its Git-loss gap, then await a reviewer, a transmission, or
      // its own persistence — and another run can arm a newer exchange on the SAME
      // window in that interval. `recordReviewerFeedbackAndArmExchange` would then
      // relabel that newer exchange as a response to feedback that never reviewed
      // it. So the verdict is bound to the exchange generation this run started
      // from and the exchange its settlement completed.
      const settledExchange = output.settledExchange;
      const ownsSettledExchange = (): boolean => settledExchange !== undefined
        ? window.activeExchange === undefined && window.exchanges.at(-1) === settledExchange
        : window.activeExchange === boundExchange && window.exchanges.length === boundExchangeCount;
      // After feedback arms this run's own response exchange, dispatch is bound to
      // THAT exchange: a newer one armed during persistence is never delivered as
      // this verdict's follow-up.
      let responseExchange: typeof window.activeExchange;
      const ownsResponseExchange = (): boolean => responseExchange === undefined
        ? ownsSettledExchange()
        : window.activeExchange === responseExchange;
      const staleExchangeNoticeSent = { sent: false };
      const reportStaleExchange = async (): Promise<void> => {
        if (staleExchangeNoticeSent.sent) return;
        staleExchangeNoticeSent.sent = true;
        trace.disposition("stale", "superseded");
        if (!baselineHandedOff) await output.releaseReviewedBaseline?.();
        await sendCommandNotice(ctx, "review gate: /review-now finished against a review window whose exchange was armed or completed by newer work; its result was not recorded for that exchange");
      };
      const reportDetachedWindow = async (): Promise<void> => {
        if (!detachedNoticeSent) {
          detachedNoticeSent = true;
          trace.disposition("stale", "replaced");
          // A reviewed baseline the feedback path already handed to a window
          // belongs to that window; this command never releases it twice.
          if (!baselineHandedOff) await output.releaseReviewedBaseline?.();
          await sendCommandNotice(ctx, "review gate: /review-now finished against a review window that was cleared or replaced; its result was not recorded for the current window");
        }
      };
      // A Git-loss settlement that runs no reviewer records nothing through the
      // feedback path, and an empty queued-input release never saves either, so
      // the command itself persists the outcome it just committed: the durable
      // loss note, the gap disclosure, and — when status cleanup observed a
      // cancellation — a replacement basis that was already committed. This
      // records no reviewer feedback and never turns a cancellation into a pass.
      const gitLossWithoutReview = output.noReviewReason !== undefined
        && output.evidenceFailure?.reason === "git_metadata_lost";
      const committedRawOnCancellation = (reviewSignal?.aborted || output.result?.error === "aborted")
        && before?.kind === "checkpoint" && before.descriptor.kind === "git"
        && keepsForwardOnlyRawBasis(window, input.cwd());
      if (input.state.reviewWindow === window && (gitLossWithoutReview || committedRawOnCancellation)) {
        await input.onStateChanged?.();
      }
      // A cancellation that landed during status cleanup wins over the
      // no-change close and queued-record consumption.
      if (reviewSignal?.aborted || output.result?.error === "aborted") {
        trace.interrupted(reviewSignal);
        await output.releaseReviewedBaseline?.();
        await reviewAbort.notifyCancellation();
        return;
      }
      if (!ownsWindow()) { await reportDetachedWindow(); return; }
      // #803: a non-cancelled outcome that handled the queued failure consumes it.
      if (output.queuedCheckpointFailureHandled) clearReviewCheckpointFailure(window);
      if (!output.changed) {
        // An unchanged manual run records no snapshot pass either, so it never
        // retires the forward-only replacement basis a proven Git-loss gap left:
        // the same predicate the automatic settlement uses decides this.
        if (keepsForwardOnlyRawBasis(window, input.cwd())) {
          await sendCommandNotice(ctx, "review gate: /review-now found no changes; the review window and its file-snapshot replacement basis are kept because the lost Git interval has no snapshot coverage yet");
        } else {
          // #1214: work that was active at the capture, or started since, can
          // still write into this window. Closing it would retire the only
          // before-state those later changes can be compared with.
          const workspaceMayChange = (): boolean => {
            const activity = input.workspaceActivity?.();
            return activity !== undefined && activityAtStart !== undefined
              && (activityAtStart.writers.length > 0 || activity.writers.length > 0
                || activity.revision !== activityAtStart.revision);
          };
          if (workspaceMayChange()) {
            await sendCommandNotice(ctx, "review gate: no changes detected yet; the review window stays open because active work can still change the workspace");
            if (!ownsWindow()) { await reportDetachedWindow(); return; }
            await input.releaseQueuedUserInputs?.();
            return;
          }
          await sendCommandNotice(ctx, "review gate: no changes detected");
          // The notice is an await boundary, and closing is a state mutation: a
          // window the session no longer reviews is never closed here.
          if (!ownsWindow()) { await reportDetachedWindow(); return; }
          // Neither is a window whose exchange generation this verdict did not
          // settle: newer work armed or completed an exchange in the meantime, so
          // closing would retire an interval this run never reviewed.
          if (!ownsSettledExchange()) { await reportStaleExchange(); return; }
          if (!workspaceMayChange()) closeReviewWindow(input.state, true);
        }
        await input.releaseQueuedUserInputs?.();
        return;
      }
      if (output.noReviewReason === "git_loss_adoption_deferred") {
        // Tracked background work kept this run from replacing the lost Git
        // before-state. Nothing was captured, published, settled or closed, so
        // the window and its exchange are simply kept for a later retry.
        await input.releaseQueuedUserInputs?.();
        return;
      }
      if (output.noReviewReason === "git_loss_gap_without_review") {
        // The Git-loss gap ran no reviewer and recorded no verdict. Its empty
        // change arrays are empty because the interval was never measured, so
        // this is never "no changes" and never closes the window or its
        // forward-only basis.
        await sendCommandNotice(ctx, "review gate: /review-now did not review the lost Git interval; the Tools-only assessment did not meet the review eligibility checks, and the review window and its history are kept");
        await input.releaseQueuedUserInputs?.();
        return;
      }
      if (output.noReviewReason === "snapshot_evidence_unavailable") {
        // #803 fallback Off: the shared review already warned locally. No
        // reviewer ran and nothing was recorded or closed: never "no changes",
        // a pass, or a reviewer error.
        await sendCommandNotice(ctx, "review gate: /review-now ran no reviewer because review snapshot evidence was unavailable and the snapshot-failure fallback is Off; nothing was reviewed or reported as reviewed, and the review window and its history are kept");
        await input.releaseQueuedUserInputs?.();
        return;
      }
      const prepareTransmission = async (action: ReviewTransmissionAction): Promise<string> => {
        try { return await createCommandTransmission(output, action); }
        catch (error) { await output.releaseReviewedBaseline?.(); throw error; }
      };
      const recordFeedback = async (details: Parameters<typeof recordReviewerFeedbackAndArmExchange>[1]): Promise<boolean> => {
        // Recording arms a review exchange on the SESSION's current window, so it
        // is only ever this run's window that receives it.
        if (!ownsWindow()) { await reportDetachedWindow(); return false; }
        // Newer work on this window's exchanges makes this verdict stale even
        // though the window object itself is still current.
        if (!ownsSettledExchange()) { await reportStaleExchange(); return false; }
        try {
          recordReviewerFeedbackAndArmExchange(input.state, details);
          trace.disposition("succeeded", "completion");
          // #758: the correction budget and the capped continuation belong to the
          // verdict that actually recorded. A stale verdict rejected above never
          // reaches this line, so it can neither erase a newer exchange's
          // `/review-continue` authorization nor reset its cycle count. Both
          // mutations stay synchronous with the recording: no await opens here.
          if (details.disposition === "sent_for_correction") {
            window.correctionCycles = 0;
          }
          baselineHandedOff = window.activeExchange?.baseline === output.reviewedBaseline;
          responseExchange = window.activeExchange;
          await input.onStateChanged?.();
        } catch (error) {
          if (window.activeExchange?.baseline !== output.reviewedBaseline) await output.releaseReviewedBaseline?.();
          throw error;
        }
        // Persistence yields: a clear that landed during it must still stop the
        // notice and the durable dispatch that follow.
        if (!ownsWindow()) { await reportDetachedWindow(); return false; }
        if (!ownsResponseExchange()) { await reportStaleExchange(); return false; }
        return true;
      };
      const deliver = async (action: ReviewTransmissionAction, transmission: string): Promise<void> => {
        if (!ownsWindow()) { await reportDetachedWindow(); return; }
        if (!ownsResponseExchange()) { await reportStaleExchange(); return; }
        const canDeliver = (): boolean => ownsWindow() && ownsResponseExchange();
        await deliverCommandTransmission(input, output, action, transmission, isSessionActive, canDeliver);
      };
      if (output.result?.verdict === "pass") {
        const transmission = await prepareTransmission("passed");
        if (!await recordFeedback({
          result: output.result,
          reviewerResults: output.reviewerResults,
          reviewSequence: output.reviewSequence,
          source: "manual",
          disposition: "sent_for_observation",
          reviewedBaseline: output.reviewedBaseline!,
          snapshotCompared: output.evidenceMethod === "snapshot",
          displayLabels: output.reviewerDisplayLabels,
        })) return;
        await sendCommandNotice(
          ctx,
          `review gate: ${output.result.error === "partial_reviewer_error" ? "passed with reviewer warnings" : "passed"} (${formatTokenUsage(output.result.usage)})${output.evidenceMethod && output.evidenceMethod !== "snapshot" ? ` — ${evidenceMethodNotice(output.evidenceMethod)}` : ""}`,
        );
        await deliver("passed", transmission);
      } else if (output.result?.verdict === "needs_changes") {
        const transmission = await prepareTransmission("correction_required");
        if (!await recordFeedback({
          result: output.result,
          reviewerResults: output.reviewerResults,
          reviewSequence: output.reviewSequence,
          source: "manual",
          disposition: "sent_for_correction",
          reviewedBaseline: output.reviewedBaseline!,
          displayLabels: output.reviewerDisplayLabels,
        })) return;
        await sendCommandNotice(ctx, `review gate: changes requested (${formatTokenUsage(output.result.usage)})`);
        await deliver("correction_required", transmission);
      } else {
        const failed = `review gate: reviewer failed (${formatTokenUsage(output.result?.usage)})`;
        if (output.result) {
          const transmission = await prepareTransmission("review_error");
          if (!await recordFeedback({
            result: output.result,
            reviewerResults: output.reviewerResults,
            reviewSequence: output.reviewSequence,
            source: "manual",
            disposition: "sent_review_error",
            reviewedBaseline: output.reviewedBaseline!,
            displayLabels: output.reviewerDisplayLabels,
          })) return;
          await deliver("review_error", transmission);
        }
        if (!ownsWindow()) { await reportDetachedWindow(); return; }
        await sendCommandNotice(ctx, failed);
      }
      await input.releaseQueuedUserInputs?.();
    }),
  });

  registerCommand("review-continue", {
    description: "Send the last capped reviewer feedback and reset the correction budget.",
    handler: async (_args: string, ctx: unknown) => {
      if (!isSessionActive()) {
        return;
      }
      const window = input.state.reviewWindow;
      if (!window?.lastCappedFollowUp) {
        await sendCommandNotice(ctx, "review gate: no capped reviewer feedback available");
        return;
      }
      const followUp = window.lastCappedFollowUp;
      const reviewConfig = window.reviewConfig ?? currentConfig();
      const policy = primaryEvidencePolicy(input.config, input.state);
      const reviewCwd = input.cwd();
      const signal = combineAbortSignals(extractSignal([ctx]), input.sessionSignal);
      const scope = { scope: input.state.checkpointScope };
      const before = window.baseline;
      const exchangeBefore = window.activeExchange?.baseline;
      if (!before) throw new Error("review gate: no preserved response basis; continuation remains capped");
      for (const basis of [before, exchangeBefore]) {
        if (!basis) continue;
        if (basis.kind !== before.kind) throw new Error("review gate: mixed continuation baseline kinds");
        if (basis.kind !== "snapshot" && basis.cwd !== reviewCwd) throw new Error("review gate: continuation basis root mismatch");
      }
      signal?.throwIfAborted();
      // #803: typed handling of only this optional response capture; a
      // rejection is a capture outcome, never a broad catch of state below.
      let captured: Awaited<ReturnType<typeof captureReviewCheckpoint>> | undefined;
      let captureFailure: string | undefined;
      if (!policy.toolOnly) {
        try {
          captured = await captureReviewCheckpoint(reviewCwd, randomUUID(), { ...scope, signal, reviewCaptureTimeoutMs: input.config.reviewCaptureTimeoutMs });
          if (captured.status !== "ok") captureFailure = describeReviewCheckpointFailure("response checkpoint capture", captured);
        } catch (error) {
          if (signal?.aborted) throw error;
          captureFailure = describeReviewCheckpointFailure("response checkpoint capture", error);
        }
      }
      // Releasing this invocation's own unused capture is warning-only: its
      // failure retains the record and never replaces an originating error.
      const releaseUnusedResponse = async (operation: string): Promise<void> => {
        if (captured?.status !== "ok") return;
        let failure: string | undefined;
        try {
          const released = await releaseReviewCheckpoint(reviewCwd, captured.value, scope);
          if (released.status !== "ok") failure = describeReviewCheckpointFailure(operation, released);
        } catch (error) {
          failure = describeReviewCheckpointFailure(operation, error);
        }
        if (failure) await sendPrimaryEvidenceWarning(ctx, `WARNING: review gate: ${failure}; the unused response checkpoint record is retained for inspection or session cleanup.`).catch(() => undefined);
      };
      let responseBaseline: ReviewBaseline;
      let evidenceNotice: string | undefined;
      let evidenceNoticeRequired = false;
      if (captureFailure) {
        // Proven cancellation keeps its identity: nothing is recorded or latched.
        if (signal?.aborted) throw new Error(`review gate: ${captureFailure}`);
        // A failed acquisition never substitutes for fresh verification of the
        // historical bases, and a damaged basis is never used as evidence. It is
        // disclosed, retained (no ownership proof to release it) and not rebased.
        let basisFailure: string | undefined;
        for (const basis of [before, exchangeBefore]) {
          if (!basis || basisFailure) continue;
          signal?.throwIfAborted();
          if (basis.kind === "checkpoint" || basis.kind === "git") {
            const descriptor = basis.kind === "checkpoint" ? basis.descriptor : { kind: "git" as const, checkpoint: basis.descriptor };
            try {
              const verified = await loadReviewCheckpoint(reviewCwd, descriptor, { ...scope, signal });
              if (verified.status !== "ok") basisFailure = describeReviewCheckpointFailure("continuation basis verification", verified);
            } catch (error) {
              if (signal?.aborted) throw error;
              basisFailure = describeReviewCheckpointFailure("continuation basis verification", error);
            }
          }
        }
        signal?.throwIfAborted();
        const basisNote = basisFailure ? ` The saved continuation basis is not used as review evidence and is retained unchanged: ${basisFailure}.` : "";
        // No evidence is reset and no fresh snapshot is taken over prior work.
        responseBaseline = exchangeBefore ?? before;
        evidenceNotice = policy.snapshotFailureFallback
          ? `Primary /review-continue: ${snapshotFallbackWarning(captureFailure, input.state.primarySnapshotFallback !== true)}${basisNote}`
          : `WARNING: Primary /review-continue: the response checkpoint could not be captured and the snapshot-failure fallback is Off. Cause: ${captureFailure}.${basisNote} The requested correction continues on the retained review bases without a ${TOOLS_ONLY_LABEL} substitute: no snapshot coverage starts at this continuation, outstanding reviewer findings remain unresolved, and nothing is reviewed or reported as reviewed or passed without usable snapshot evidence. Turn the snapshot-failure fallback On to review with ${TOOLS_ONLY_LABEL} instead.`;
        // Either setting admits the continuation (and On its session latch)
        // only after this mandatory local warning was actually delivered.
        evidenceNoticeRequired = true;
      } else if (captured?.status === "ok") {
        const toolOnlyHistory = before.kind === "tool" || (before.kind === "checkpoint" && before.toolOnlyHistory);
        responseBaseline = { kind: "checkpoint", descriptor: captured.value, cwd: reviewCwd, capturedAt: new Date().toISOString(), ...(toolOnlyHistory ? { toolOnlyHistory: true } : {}) };
        if (before.kind === "tool") evidenceNotice = `Primary /review-continue: ${PRIMARY_SNAPSHOT_RECOVERED_USER_NOTE}`;
      } else responseBaseline = exchangeBefore ?? before;
      const assertContinuationCurrent = () => {
        signal?.throwIfAborted();
        if (!isSessionActive() || input.cwd() !== reviewCwd || input.state.reviewWindow !== window || window.lastCappedFollowUp !== followUp || window.baseline !== before || window.activeExchange?.baseline !== exchangeBefore) throw new Error("review gate: continuation window changed during capture; retry against its current basis");
      };
      try {
        assertContinuationCurrent();
        if (evidenceNotice) await sendPrimaryEvidenceWarning(ctx, evidenceNotice, evidenceNoticeRequired);
        assertContinuationCurrent();
      } catch (error) {
        await releaseUnusedResponse("unused response checkpoint release");
        throw error;
      }
      // The warned first actual fallback applies Tools only for this session (#465).
      if (captureFailure && policy.snapshotFailureFallback) latchPrimarySnapshotFallback(input.state);
      // Recovery from an earlier tool-only basis changes both kinds together;
      // the retained tool evidence and outstanding correction remain intact.
      if (before.kind === "tool" && responseBaseline.kind === "checkpoint") {
        window.baseline = responseBaseline;
        if (window.activeExchange) window.activeExchange.baseline = responseBaseline;
      }
      let continuation;
      try {
        continuation = continueCappedCorrection(input.state, reviewConfig, responseBaseline);
        if (!continuation) throw new Error("review gate: continuation window changed during capture");
      } catch (error) {
        // A recovered basis already in window state belongs to the writer.
        if (window.activeExchange?.baseline !== responseBaseline && window.baseline !== responseBaseline
          && input.state.reviewWindow?.baseline !== responseBaseline) {
          await releaseUnusedResponse("orphan response checkpoint release after arming failure");
        }
        throw error;
      }
      const { feedback, notice } = continuation;
      // Queue the originating failure on this authorized window for the shared
      // later settlement: disclosed with fallback On, skipped with fallback Off.
      if (captureFailure) rememberReviewCheckpointFailure(window, captureFailure);
      // Once armed, the descriptor is in window state (and possibly a durable
      // save): retirement belongs to the serialized persistence writer, even
      // when the exchange later changes or this save fails.
      await input.onStateChanged?.();
      await sendCommandNotice(ctx, notice);
      await deliverDurableCommandMessage(input, {
        kind: "review_authorization",
        channel: "follow_up",
        ...(feedback && window.bundleDir ? {
          invocationDir: join(window.bundleDir, "reviews", String(feedback.sequence).padStart(4, "0")),
          action: "correction_required" as const,
        } : {}),
        // #465: the evidence notice was delivered as a local user warning only;
        // reviewer provenance stays in later review transmissions.
        message: continuation.followUp,
      }, isSessionActive);
    },
  });

  const askReviewerHandler = (autoSubmit: boolean, commandName: string) =>
    observedCommand(async (args, ctx, trace) => {
      if (!isSessionActive()) {
        return;
      }
      if (input.state.reviewsPaused) {
        await sendCommandNotice(ctx, `review gate: reviews are paused; use /review-unpause before /${commandName}`);
        return;
      }
      const currentReviewConfig = getReviewerQuestionWindow(input.state)?.reviewConfig ?? currentConfig();
      if (!automaticReviewEnabled(currentReviewConfig)) {
        await sendCommandNotice(ctx, input.config.enabled
          ? `review gate: no configured reviewer is currently available; use /review-settings before /${commandName}`
          : `review gate: reviewer use is disabled by settings; use /review-settings before /${commandName}`);
        return;
      }
      const question = args.trim();
      if (!question) {
        await sendCommandNotice(ctx, `review gate: usage: /${commandName} <question>`);
        return;
      }

      await sendCommandNotice(ctx, `review gate: asking reviewer\n\nQuestion: ${question}`);
      let disabledWindow: Awaited<ReturnType<NonNullable<typeof input.prepareReviewerQuestion>>>;
      try {
        disabledWindow = await input.prepareReviewerQuestion?.(commandName, ctx);
      } catch (error) {
        // #1079: a newer turn overtook the pause before its exchange was
        // captured; the question is not asked and can simply be retried.
        if (!(error instanceof ReviewerQuestionSupersededError)) throw error;
        if (isSessionActive()) await sendCommandNotice(ctx, `${error.message}; retry /${commandName} after it settles`);
        return;
      }
      if (!isSessionActive()) {
        return;
      }
      // A retired review-disabled window settles only this question, as Off.
      const contextWindow = disabledWindow || getReviewerQuestionWindow(input.state);
      const reviewConfig = contextWindow?.reviewConfig ?? currentConfig();
      const statusTracker = createStatusTracker(ctx, "review-gate", "asking reviewer");
      let settleCommandReview!: () => void;
      const commandReviewSettled = new Promise<void>((resolvePromise) => { settleCommandReview = resolvePromise; });
      let output: Awaited<ReturnType<typeof runAskReviewer>> | undefined;
      const reviewAbort = createCommandReviewAbort(ctx, input.sessionSignal, {
        cancellation: input.cancellation,
        isSessionActive,
        settled: commandReviewSettled,
        describe: () => "the reviewer question",
        kind: "reviewer question",
        getResult: () => output?.result,
      });
      const reviewSignal = combineAbortSignals(extractSignal([ctx]), reviewAbort.signal);
      try {
        output = await runAskReviewer({
          observation: trace.start(),
          evidencePolicy: disabledWindow
            ? { scope: "primary", toolOnly: false, snapshotFailureFallback: false }
            : primaryEvidencePolicy(input.config, input.state),
          // #803: honored, never consumed, by a reviewer question.
          queuedCheckpointFailure: reviewCheckpointFailureFor(contextWindow),
          cwd: input.cwd(),
          checkpointScope: input.state.checkpointScope,
          question,
          request: buildRequestContext(input.state, contextWindow),
          // #193 slice D: pass the typed baseline through; a Git checkpoint
          // variant settles through one frozen ephemeral after-checkpoint and
          // releases its pin after every artifact is written.
          before: contextWindow?.baseline,
          config: reviewConfig,
          evidence: contextWindow?.evidence,
          correctionAttemptCount: getCorrectionAttemptCount(contextWindow),
          window: contextWindow,
          signal: reviewSignal,
          notify: (message) => isLocalReviewWarning(message) && isSessionActive()
            ? sendPrimaryEvidenceWarning(ctx, message) : sendCommandNotice(ctx, message),
          onUpdate: (message) => statusTracker.update(message),
          onInvocationPrepared: () => input.onStateChanged?.(),
        });
      } finally {
        await statusTracker.clear({ immediate: reviewSignal?.aborted, signal: reviewSignal });
        reviewAbort.cleanup();
        settleCommandReview();
      }

      if (!isSessionActive()) {
        trace.disposition("stale", "session-changed");
        return;
      }
      // A cancellation that lands after the shared question returned (for
      // example during status cleanup) completes as a cancellation first.
      if (reviewSignal?.aborted || output.result?.error === "aborted") {
        trace.interrupted(reviewSignal);
        await reviewAbort.notifyCancellation();
        return;
      }
      if (output.noReviewReason === "snapshot_evidence_unavailable") {
        // #803 fallback Off: the shared question already warned locally; no
        // reviewer ran, so this is neither an answer nor a reviewer failure.
        await sendCommandNotice(ctx, `review gate: /${commandName} ran no reviewer because review snapshot evidence was unavailable and the snapshot-failure fallback is Off; no answer was produced`);
        return;
      }
      if (!output.result) {
        trace.disposition("failed", "reviewer");
        await sendCommandNotice(ctx, output.error ?? "review gate: reviewer failed");
        return;
      }

      if (output.result.verdict === "error" && !hasUsableReviewerAnswer(output.reviewerResults)) {
        trace.disposition("failed", "reviewer");
        const failed = `review gate: ask-reviewer failed: ${output.result.summary} (${formatTokenUsage(output.result.usage)})`;
        await sendCommandNotice(ctx, output.bundleRetained ? `${failed}, bundle retained at ${output.bundleDir}` : failed);
        return;
      }

      const payload = `${output.evidenceMethod && output.evidenceMethod !== "snapshot" ? `${evidenceMethodNotice(output.evidenceMethod)}\n\n` : ""}${output.evidenceCoverageNotice ? `${output.evidenceCoverageNotice}\n\n` : ""}${formatReviewerAnswer(
        question,
        output.reviewerResults ?? [],
        output.bundleRetained ? output.bundleDir : undefined,
      )}`;
      const submittedPayload = autoSubmit ? payload : await showPrivateReviewerAnswer(ctx, payload);
      if (!isSessionActive()) {
        trace.disposition("stale", "session-changed");
        return;
      }
      if (typeof submittedPayload === "string" && submittedPayload.trim()) {
        const acceptedAnswer = submittedPayload.trim();
        const accepted = recordAcceptedReviewerQuestion(input.state, contextWindow, {
          question,
          acceptedAnswer,
        });
        await deliverDurableCommandMessage(input, {
          deliveryId: `reviewer-answer:${contextWindow?.id ?? input.state.reviewWindow?.id ?? "window"}:${accepted.sequence}`,
          kind: "reviewer_answer",
          channel: "steer",
          message: acceptedAnswer,
        }, isSessionActive);
        trace.disposition("succeeded", "completion");
        return;
      }
      trace.disposition("removed", "question");
      const cleared = `${formatTokenUsage(output.result.usage)}\nreview gate: reviewer answer cleared`;
      await sendCommandNotice(ctx, output.bundleRetained ? `${cleared}, bundle retained at ${output.bundleDir}` : cleared);
    });

  registerCommand("ask-reviewer", {
    description: "Ask the configured reviewer a question and steer its answer into the current turn.",
    handler: askReviewerHandler(true, "ask-reviewer"),
  });

  registerCommand("ask-reviewer-interactive", {
    description: "Ask the configured reviewer a question, edit its answer, then steer it into the current turn.",
    handler: askReviewerHandler(false, "ask-reviewer-interactive"),
  });
}

async function createCommandTransmission(
  output: Awaited<ReturnType<typeof runReview>>,
  action: ReviewTransmissionAction,
): Promise<string> {
  if (!output.result || !output.reviewerResults || !output.bundleDir || !output.invocationDir || output.reviewSequence === undefined) {
    throw new Error("review gate: cannot transmit an incomplete review pass");
  }
  return createReviewTransmissionMessage({
    evidenceMethod: output.evidenceMethod,
    evidenceCoverageNotice: output.evidenceCoverageNotice,
    invocationDir: output.invocationDir,
    reviewSequence: output.reviewSequence,
    gateVerdict: output.result.verdict,
    reviewerResults: output.reviewerResults,
    bundleDir: output.bundleDir,
    action,
  });
}

async function deliverCommandTransmission(
  input: RegisterCommandsInput,
  output: Awaited<ReturnType<typeof runReview>>,
  action: ReviewTransmissionAction,
  message: string,
  isSessionActive: () => boolean,
  canDeliver?: () => boolean,
): Promise<void> {
  if (!output.invocationDir || !isSessionActive()) {
    if (!output.invocationDir) return;
  }
  await deliverDurableCommandMessage(input, {
    kind: "review_transmission",
    channel: "follow_up",
    invocationDir: output.invocationDir,
    action,
    message,
  }, isSessionActive, canDeliver);
}

async function deliverDurableCommandMessage(
  input: RegisterCommandsInput,
  pending: Parameters<typeof queueModelDelivery>[1],
  isSessionActive: () => boolean,
  canDeliver?: () => boolean,
): Promise<void> {
  const delivery = queueModelDelivery(input.state, pending);
  await input.onStateChanged?.();
  if (!isSessionActive()) return;
  // #452: command and review notifications steer at Pi's next supported
  // boundary instead of waiting for the natural stop. `channel` remains the
  // durable identity axis (modelDeliveryId) and is never rewritten; only
  // genuine review-held user input takes the follow-up lane. An unrecognized
  // kind is never sent (fail closed) even if a caller reuses a restored record.
  const send = () => {
    if (delivery.kind === "queued_user_input") return sendFollowUp(input.pi, delivery.message);
    if (isNotificationDeliveryKind(delivery.kind)) return sendSteeringPrompt(input.pi, delivery.message);
    throw new Error(`review gate: delivery ${delivery.deliveryId} has an unrecognized kind and was not sent`);
  };
  await dispatchModelDelivery({
    delivery,
    persist: () => input.onStateChanged?.(),
    // The record is already marked `dispatching` and persisted at this point, so
    // the guard is what stops a stale review transmission from reaching the
    // model after its window was cleared.
    canDeliver,
    deliver: () => delivery.invocationDir && delivery.action
      ? deliverReviewTransmission({
          invocationDir: delivery.invocationDir,
          action: delivery.action,
          message: delivery.message,
          idempotencyKey: delivery.deliveryId,
          deliver: send,
        })
      : send(),
  });
}

type RegisterCommand = (
  name: string,
  options: {
    description?: string;
    handler: (args: string, ctx: unknown) => unknown;
  },
) => void;

function getRegisterCommand(pi: unknown): RegisterCommand | undefined {
  if (isRecord(pi) && typeof pi.registerCommand === "function") {
    return pi.registerCommand.bind(pi) as RegisterCommand;
  }
  return undefined;
}

export function formatReviewerAnswer(
  question: string,
  results: ReviewResult[],
  bundleDir?: string,
): string {
  const lines = [
    "Reviewer note from /ask-reviewer:",
    "",
    `Question: ${question}`,
  ];
  for (const result of results) {
    // Results carry the label of the configuration that ran them; results
    // without a saved identity render with their raw reviewer id rather than
    // an invented current-configuration label.
    const displayLabel = result.displayLabel ?? result.reviewerId;
    lines.push("", `## ${displayLabel} — ${result.verdict}`, "", `Answer: ${result.summary}`);
    if (result.guidance) {
      lines.push("", "Implementation guidance:", result.guidance);
    }
    if (result.error) {
      lines.push("", `Reviewer error: ${result.error}`);
    }
    const findings = formatFindings(result.findings);
    if (findings.length > 0) {
      lines.push("", "Relevant findings:", ...findings);
    }
  }
  if (bundleDir) {
    lines.push("", `Retained review bundle: ${bundleDir}`);
  }
  return lines.join("\n");
}

function formatFindings(findings: ReviewFinding[]): string[] {
  return findings.map((finding, index) => {
    const location = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
    return [
      `${index + 1}. ${location}`,
      `Issue: ${finding.issue}`,
      `Recommendation: ${finding.recommendation}`,
    ].join("\n");
  });
}

function hasUsableReviewerAnswer(results: ReviewResult[] | undefined): boolean {
  return Boolean(results?.some((result) => result.verdict !== "error"));
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const activeSignals = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (activeSignals.length === 0) {
    return undefined;
  }
  if (activeSignals.length === 1) {
    return activeSignals[0];
  }
  return AbortSignal.any(activeSignals);
}

interface CommandReviewAbortOptions {
  cancellation?: ReviewCancellationCoordinator;
  isSessionActive: () => boolean;
  settled: Promise<void>;
  describe: () => string;
  kind: "review" | "reviewer question";
  getResult: () => ReviewResult | undefined;
}

function createCommandReviewAbort(
  ctx: unknown,
  sessionSignal: AbortSignal | undefined,
  options: CommandReviewAbortOptions,
): { signal: AbortSignal; cleanup: () => void; acknowledgeCancellation: () => Promise<void>; notifyCancellation: () => Promise<void> } {
  const controller = new AbortController();
  let cancellationNotice: Promise<void> | undefined;
  let cancellationAcknowledgement: Promise<void> | undefined;
  const acknowledgeCancellation = () => {
    if (!options.isSessionActive()) {
      return Promise.resolve();
    }
    if (!cancellationAcknowledgement) {
      cancellationAcknowledgement = sendNotice(
        ctx,
        `review gate: cancelling ${options.describe()}; waiting for reviewer processes to stop`,
      ).catch(() => undefined);
    }
    return cancellationAcknowledgement;
  };
  const notifyCancellation = () => {
    if (!options.isSessionActive()) {
      return Promise.resolve();
    }
    if (!cancellationNotice) {
      cancellationNotice = options.settled.then(async () => {
        if (!options.isSessionActive()) return;
        await sendNotice(ctx, reviewCancellationMessage(options.kind, options.getResult()));
      }).catch(() => undefined);
    }
    return cancellationNotice;
  };
  const abortFromSession = () => {
    if (!controller.signal.aborted) controller.abort(sessionSignal?.reason ?? "session_shutdown");
  };
  if (sessionSignal?.aborted) abortFromSession();
  sessionSignal?.addEventListener("abort", abortFromSession, { once: true });
  const unsubscribeTerminalInput = onTerminalInput(ctx, (terminalInput) => {
    if (!options.isSessionActive() || !isEscapeTerminalInput(terminalInput)) return undefined;
    if (routeForegroundEscape(ctx, terminalInput)) return { consume: true };
    if (!controller.signal.aborted) controller.abort("escape");
    // Immediate acknowledgement only; the completion notice is emitted after
    // the run has returned and cleanup ran.
    void acknowledgeCancellation();
    return { action: "handled", consume: true };
  });
  if (!unsubscribeTerminalInput) {
    options.cancellation?.noteTerminalInterceptionUnavailable((message) => sendNotice(ctx, message));
  }
  const cancellationHandle: ActiveReviewCancellation = {
    requestCancel: (reason = "manual") => {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    acknowledgeCancellation,
    settled: options.settled,
    describe: options.describe,
    notifyCancellation,
  };
  const unregisterCancellation = options.cancellation?.register(cancellationHandle);
  return {
    signal: controller.signal,
    cleanup: () => {
      try {
        unregisterCancellation?.();
      } catch {
        // Cancellation bookkeeping must never mask the review outcome.
      }
      try {
        sessionSignal?.removeEventListener("abort", abortFromSession);
      } catch {
        // Listener removal is best-effort during shutdown.
      }
      try {
        unsubscribeTerminalInput?.();
      } catch {
        // The UI context may already be stale; the review is settled either way.
      }
    },
    acknowledgeCancellation,
    notifyCancellation,
  };
}

/**
 * The private reviewer answer editor (issue #26): in an interactive TUI the
 * host's own main-prompt editor through the shared extension-field seam
 * (native path completion for leading `/` tokens, never slash-command items);
 * on other hosts the public multi-line editor with the answer as an editable
 * prefill. When no editing surface exists — or the TUI's native seams are
 * unavailable — the answer is delivered as a notice and the edit settles
 * undefined ("cleared"), exactly as before; no non-parity fallback field is
 * presented.
 */
async function showPrivateReviewerAnswer(ctx: unknown, message: string): Promise<string | undefined> {
  const ui = nativeTextFieldUi(ctx);
  if (ui) {
    return editNativeTextField(ui, "review gate: reviewer answer", message, {
      // The TUI's native editor seams are unavailable: keep the existing
      // degraded delivery (the answer text as a notice) instead of presenting
      // a fallback field. The edit settles undefined either way.
      onUnavailable: async () => {
        await sendNotice(ctx, message);
        return undefined;
      },
    });
  }
  if (isRecord(ctx) && isRecord(ctx.ui) && typeof ctx.ui.editor === "function") {
    const result = await ctx.ui.editor("review gate: reviewer answer", message);
    return typeof result === "string" ? result : undefined;
  }
  await sendNotice(ctx, message);
  return undefined;
}

/**
 * The host UI behind an interactive-TUI command context, carried to the
 * shared text field seam through the prototype chain (the live host object
 * keeps members beyond this view) with the command context's run mode. Only
 * an interactive TUI returns a surface; a stale or non-interactive context
 * reads as none, never as available.
 */
function nativeTextFieldUi(ctx: unknown): NativeTextFieldUi | undefined {
  if (!isRecord(ctx) || !isRecord(ctx.ui)) return undefined;
  try {
    if ((ctx as { mode?: unknown }).mode !== "tui") return undefined;
    const ui = Object.create(ctx.ui) as NativeTextFieldUi;
    if (typeof ctx.mode === "string") ui.mode = ctx.mode;
    return ui;
  } catch {
    // A stale/invalidated context throws on property access: not interactive.
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
