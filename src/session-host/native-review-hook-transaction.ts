/**
 * One admitted provider hook, from its synchronous receipt to the answer its
 * broker may hand off.
 *
 * The transaction alone decides what ended the hook, which staged effects become
 * visible, what the held connection is told, and when its resources go. The
 * coordinator decides WHAT to arm or review and stages the consequences here; it
 * never learns which of them were published. Conversation state, storage,
 * reviewer selection, and evidence stay behind the ports below.
 */

import { beginDeliveryAttempt, reconcileDeliveryReceipt } from "../durable-delivery";
import { rememberFinalAssistantSummaryText } from "../evidence";
import { isProvenCancellation } from "../review";
import { automaticReviewFailureNotice, type AutomaticReviewFailure } from "../review-failure";
import { AutomaticReviewInput } from "../review-user-input";
import type { ActiveReviewExchange, PendingModelDelivery, ReviewWindow } from "../state";
import type { NativeReviewTrace } from "./native-review-application-events";
import { trackNativeReviewHandoff } from "./native-review-handoff";
import type { NativeReviewRequest, NativeReviewVerdict } from "./native-review-hook-protocol";
import { boundedUserMessage, NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE } from "./native-review-notice";
import type { NativeReviewObservations } from "./native-review-observations";

/** Host-owned launch/scope proof. Codex can identify the thread at the prompt
 * before the relay has confirmed its turn. */
export type NativeReviewCaptureScope = true | "provisional" | "unproved" | {
  /** Revoked on provider lifecycle loss; never carried on the hook wire. */
  readonly signal: AbortSignal;
  /** Rechecks the exact manager row/run/lease at publication boundaries. */
  readonly isLive: () => boolean;
};

export function exactCaptureScope(scope: NativeReviewCaptureScope | undefined): boolean {
  if (scope === true) return true;
  if (typeof scope !== "object") return false;
  try {
    return !scope.signal.aborted && scope.isLive();
  } catch {
    return false;
  }
}

export type NativeObservationCut = ReturnType<NativeReviewObservations["cut"]>;

/** A window change that is published only if this hook still owns that window. */
export interface StagedWindowEffect {
  readonly window: ReviewWindow;
  readonly commit: () => void;
}

/** Durable custody of recorded feedback. Absent for a run-local conversation. */
export interface HookFeedbackStore {
  save(drainingRetiredOwner?: boolean): Promise<boolean>;
  /** The last save's failure, worded for the user. */
  failureNotice(): string;
  /** Owe that failure to the conversation's next reply. */
  oweFailureNotice(): void;
  /** Stop tracking handoffs nobody can confirm; true if there were any. */
  takeUncertain(): boolean;
  /** Whether this is still the feedback the conversation is waiting to send. */
  awaits(delivery: PendingModelDelivery): boolean;
  /** Save behind the conversation's queue. */
  saveLater(): void;
}

/** What a hook may ask of, or publish to, the conversation that admitted it. */
export interface HookConversation {
  readonly observations: Pick<NativeReviewObservations,
    "abandonPrompt" | "canBindPrompt" | "discardRevokedStop" | "openPrompt" | "openResponse">;
  disposed(): boolean;
  closed(): boolean;
  currentWindow(): ReviewWindow | undefined;
  /** A durable window whose provider identity is no longer verified. */
  identityLost(): boolean;
  /** An observation interval opened; peer messages waiting for one may join. */
  intervalOpened(): void;
  /** The prompt ended before its staged arm was published. */
  disableUnarmedWindow(): void;
  /** A user message released this exact Stop before a verdict. */
  steeredStop(cut: NativeObservationCut): void;
  owes(kind: AutomaticReviewFailure["kind"]): boolean;
  oweFailure(kind: AutomaticReviewFailure["kind"], notice: string): void;
  /** The unreadable-settings warning, if this conversation has not had it yet. */
  takeUnreadableSettingsNotice(): string | undefined;
  /** Attach what the conversation owes. An aborted `signal` consumes nothing. */
  deliver(signal: AbortSignal, verdict: NativeReviewVerdict, reconcileNotice: string | undefined): NativeReviewVerdict;
  feedbackStore(): HookFeedbackStore | undefined;
  /** The hook settled and holds no timer or listener any more. */
  released(): void;
}

export interface HookTransactionInput {
  readonly event: NativeReviewRequest["event"];
  /** The broker's signal; it ends when the row hangs up. */
  readonly relay: AbortSignal;
  readonly scope: NativeReviewCaptureScope | undefined;
  readonly cut: NativeObservationCut;
  /** Whether another live turn owns this boundary now. Absent when the host cannot say. */
  readonly conflicts: (() => boolean) | undefined;
  /** Counted from admission, queueing included. `0` or less disables it. */
  readonly deadlineMs: number;
  readonly trace: NativeReviewTrace;
  readonly conversation: HookConversation;
}

interface Interruption {
  readonly kind: "disconnected" | "interrupted" | "timeout";
  readonly owned: boolean;
}

export class NativeReviewHookTransaction {
  // The broker's signal ends when the row hangs up; dispose aborts this derived
  // controller instead. The reason object is carried through so a cancellation
  // stays PROVEN to runReview rather than merely observed.
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly trace: NativeReviewTrace;
  private readonly phase: "prompt" | "review";
  private readonly turnSignal: AbortSignal | undefined;
  private currentCut: NativeObservationCut;

  /**
   * #1216: what ended this request first, and whether it still owned its
   * conversation then. A successor that starts while the cancelled work winds
   * down must not hide the loss, and a request that was already foreign must
   * not report one. Supersession and disposal abort without setting this: they
   * have their own disclosures.
   */
  private interruption: Interruption | undefined;
  private skippedBoundary = false;
  private identityGone = false;

  private deadlineTimer: NodeJS.Timeout | undefined;
  private answerDeadline: ((verdict: NativeReviewVerdict) => void) | undefined;
  /**
   * The timed-out turn's reply, on its OWN promise, separate from the
   * settlement (#736 review pass 1). An abort cannot interrupt a stage that is
   * awaiting the filesystem rather than a process — provider launch discovery
   * is one — so a stalled stage can keep the settlement open past the deadline,
   * and the provider holding this connection must not be kept waiting with it.
   */
  private readonly deadlineAnswer: Promise<NativeReviewVerdict> | undefined;
  /** #1216: the deadline already told this request's own hook the outcome. */
  private reported = false;

  private userInput: AutomaticReviewInput | undefined;
  /** Automatic review was On and this request had something to arm or settle. */
  private started = false;
  /** A verdict was committed to review history, whether or not it was delivered. */
  private verdictRecorded = false;
  /** The notice for a genuine failure, kept even if a cancellation raced it. */
  private failure: string | undefined;
  /** The snapshot-failure setting this request read, for a failure it reports. */
  private snapshotFailureFallback: boolean | undefined;
  private delivery: PendingModelDelivery | undefined;

  // Staged effects. Only `finish` publishes them.
  private guidance: (() => string | undefined) | undefined;
  private capturePolicy: StagedWindowEffect | undefined;
  private fallbackArm: StagedWindowEffect | undefined;
  private armedWindow: ReviewWindow | undefined;
  private response: { readonly window: ReviewWindow; readonly exchange: ActiveReviewExchange } | undefined;
  private fallbackLatch: (() => void) | undefined;
  private skippedRebase: StagedWindowEffect | undefined;
  private stopSummary: { readonly window: ReviewWindow; readonly index: number; readonly exchangeCount: number } | undefined;
  /**
   * #736 U19: THIS request could not read the lane's settings. The warning is
   * deliberately NOT chosen or recorded when that is found: the finding and
   * `finish` are separate promise reactions, so a cancellation can land between
   * them, and a verdict `finish` discards must spend nothing.
   */
  private settingsUnreadable = false;
  /**
   * #736 U8: the reconcile notice this request's settlement computed, if it got
   * that far. A `Stop` that reconciled its window and then stalled past this
   * host's deadline is answered by the deadline rather than by that settlement,
   * and the window HAS changed — without this the change would go unreported
   * forever, because the next `Stop` sees an already-reconciled selection. Read,
   * never awaited, so no reply is delayed.
   */
  private reconcileNotice: string | undefined;

  constructor(private readonly input: HookTransactionInput) {
    this.trace = input.trace;
    this.phase = input.event === "UserPromptSubmit" ? "prompt" : "review";
    this.currentCut = input.cut;
    this.turnSignal = typeof input.scope === "object" ? input.scope.signal : undefined;
    const { conversation, relay } = input;
    this.trace.cancelled = () => !this.signal.aborted ? undefined
      : this.signal.reason === "user_input" ? "user"
      : this.interruption?.kind ?? (conversation.disposed() ? "shutdown" : conversation.closed() ? "session-changed" : "cancelled");
    if (relay.aborted) this.relayAborted();
    else relay.addEventListener("abort", this.relayAborted, { once: true });
    if (this.turnSignal?.aborted) this.scopeAborted();
    else this.turnSignal?.addEventListener("abort", this.scopeAborted, { once: true });
    if (this.signal.aborted) this.abandonPrompt();
    else this.signal.addEventListener("abort", this.abandonPrompt, { once: true });
    if (input.deadlineMs > 0) {
      // The overall deadline. It starts when the request is ACCEPTED, queued
      // behind its conversation's chain included, because what has to stay bounded
      // is how long one held provider hook can be held at all — not merely how
      // long its own reviewer runs. When it fires, the request is cancelled through
      // the SAME path a hang-up takes: runReview's signal aborts, the window keeps
      // its baseline, and this turn's qualifying activity is NOT spent, so the next
      // `Stop` re-reviews the very same change.
      this.deadlineAnswer = new Promise((resolve) => { this.answerDeadline = resolve; });
      this.deadlineTimer = setTimeout(() => this.expire(), input.deadlineMs);
      // Never a reason for the host process to stay alive, and never a handle
      // this lane leaks past its own request.
      this.deadlineTimer.unref?.();
    }
  }

  /** The observation boundary this hook froze at receipt. */
  get cut(): NativeObservationCut { return this.currentCut; }

  /** A proved queued successor owns a later boundary than the one received. */
  rebind(cut: NativeObservationCut): void { this.currentCut = cut; }

  /** End this hook for its owner (supersession or disposal), which discloses it. */
  abort(reason: unknown): void { this.controller.abort(reason); }

  /** Latches: a boundary lost once is never owned by this hook again. */
  lostBoundary(): boolean {
    return this.skippedBoundary ||= this.currentCut.opening?.superseded === true
      || this.input.conflicts?.() === true
      || (this.identityGone = this.input.conversation.identityLost());
  }

  /** A host-proved scope that is no longer live. */
  scopeRevoked(): boolean {
    return typeof this.input.scope === "object" && !exactCaptureScope(this.input.scope);
  }

  /** Whether work that just yielded may still publish into the window. */
  mayPublish(): boolean {
    return !(this.lostBoundary() || this.signal.aborted || this.scopeRevoked());
  }

  // ---- user input ---------------------------------------------------------

  /** From receipt until a verdict is recorded, a user message ends the assessment. */
  acceptUserInput(): void {
    this.userInput = new AutomaticReviewInput(() => this.controller.abort("user_input"));
  }

  get interruptedByUser(): boolean { return this.userInput?.interrupted === true; }

  /** A confirmed user message in `turn`. True if it released this assessment. */
  interruptForPrompt(turn: string): boolean {
    if (turn !== this.currentCut.turnId || this.signal.aborted || this.verdictRecorded
      || this.ended || !exactCaptureScope(this.input.scope) || this.lostBoundary()) return false;
    this.userInput?.userMessage();
    return this.interruptedByUser;
  }

  // ---- progress -----------------------------------------------------------

  /** Whether this request owed any review work, which a lost reply must disclose. */
  begin(started: boolean, snapshotFailureFallback?: boolean): void {
    this.started = started;
    this.snapshotFailureFallback = snapshotFailureFallback;
  }

  fail(notice: string): void { this.failure = notice; }

  /** The verdict is in review history. Nothing may interrupt or retry it now. */
  recordVerdict(): void {
    this.userInput?.close();
    this.verdictRecorded = true;
  }

  /** This hook's block is the one handoff of `delivery`. */
  claim(delivery: PendingModelDelivery): void { this.delivery = delivery; }

  // ---- staged effects -----------------------------------------------------

  /** Record the prompt's text on an owned finish; answers a continuation notice. */
  stageGuidance(record: () => string | undefined): void { this.guidance = record; }
  dropGuidance(): void { this.guidance = undefined; }
  stageCapturePolicy(effect: StagedWindowEffect): void { this.capturePolicy = effect; }
  /** Arm a fallback basis together with the warning that discloses it. */
  stageFallbackArm(effect: StagedWindowEffect): void { this.fallbackArm = effect; }
  /** The window this prompt's observations open on. */
  stageArmedWindow(window: ReviewWindow | undefined): void { this.armedWindow = window; }
  stageResponse(window: ReviewWindow, exchange: ActiveReviewExchange): void { this.response = { window, exchange }; }
  stageFallbackLatch(commit: () => void): void { this.fallbackLatch = commit; }
  stageSkippedRebase(effect: StagedWindowEffect): void { this.skippedRebase = effect; }
  stageUnreadableSettings(): void { this.settingsUnreadable = true; }
  stageReconcileNotice(notice: string): void { this.reconcileNotice = notice; }

  /** Live deferrals and ordinary retries keep the provider's claim, as Pi does.
   * Track exact-scope appends so revocation can undo only its own. */
  appendClaim(window: ReviewWindow, text: string): void {
    const summaries = window.evidence.finalAssistantSummaries;
    const index = summaries.length;
    rememberFinalAssistantSummaryText(window.evidence, text);
    if ((typeof this.input.scope === "object" || this.input.conflicts !== undefined) && summaries.length > index) {
      this.stopSummary = { window, index, exchangeCount: window.exchanges.length };
    }
  }

  // ---- lifecycle ----------------------------------------------------------

  /**
   * Run `work` in this hook's slot behind `previous`, then finalize and release.
   *
   * `settled` ends only with the work, so a deadline-cancelled request's late
   * work can never overlap the window a later request is using. The caller is
   * answered by `reply`, which the deadline wins the moment it fires.
   * `stillCurrent` is the admission proof that only the slot itself can check.
   */
  run(previous: Promise<unknown>, work: () => Promise<NativeReviewVerdict>, stillCurrent: () => boolean = () => true): {
    readonly settled: Promise<NativeReviewVerdict>; readonly reply: Promise<NativeReviewVerdict>;
  } {
    const settled = previous
      .catch(() => undefined)
      .then((): Promise<NativeReviewVerdict> => {
        this.trace.admit();
        if (this.ended) return Promise.resolve({ action: "allow" });
        if (this.lostBoundary() || !stillCurrent()) {
          this.skippedBoundary = true;
          return Promise.resolve({ action: "allow" });
        }
        return work();
      })
      .then((verdict) => this.finish(verdict))
      .catch((error: unknown) => {
        // Never throw at the broker: an unreviewed turn is always the
        // provider's to continue.
        const notice = automaticReviewFailureNotice({ kind: "failure", phase: this.phase, error,
          recorded: this.verdictRecorded, snapshotFailureFallback: this.snapshotFailureFallback,
          ...(this.phase === "prompt" ? { retryAt: "a later turn" as const } : {}) });
        if (!isProvenCancellation(this.signal, error)) this.failure = notice;
        return this.finish({ action: "allow", userMessage: boundedUserMessage([notice]) });
      })
      .then((verdict) => this.handOff(verdict));
    const release = (): void => this.release();
    void settled.then(release, release);
    return { settled, reply: this.deadlineAnswer === undefined ? settled : Promise.race([settled, this.deadlineAnswer]) };
  }

  private get ended(): boolean {
    return this.input.conversation.disposed() || this.input.conversation.closed();
  }

  private readonly relayAborted = (): void => this.interrupt("disconnected", this.input.relay.reason);
  private readonly scopeAborted = (): void => this.interrupt("interrupted", this.turnSignal?.reason);

  private interrupt(kind: Interruption["kind"], reason: unknown): void {
    if (this.interruption === undefined) {
      let owned = false;
      try {
        // Not `lostBoundary`, which would latch what is only a sample here.
        owned = !this.skippedBoundary && this.currentCut.opening?.superseded !== true && this.input.conflicts?.() !== true;
      } catch {
        // An abort listener must never throw into the host; unproved is unowned.
      }
      this.interruption = { kind, owned };
    }
    this.controller.abort(reason);
  }

  private readonly abandonPrompt = (): void => {
    if (this.input.event !== "UserPromptSubmit") return;
    const { conversation } = this.input;
    conversation.observations.abandonPrompt(this.currentCut);
    if (this.fallbackArm && this.fallbackArm.window === conversation.currentWindow() && !this.lostBoundary()) {
      conversation.disableUnarmedWindow();
    }
  };

  private expire(): void {
    const { conversation, relay } = this.input;
    this.deadlineTimer = undefined;
    this.trace.expire();
    this.interrupt("timeout", new Error("review gate: automatic review exceeded its time limit"));
    // The provider is still holding this connection open for exactly one
    // answer, and the deadline is this host's own promise that it gets one —
    // delivered now, whether or not the cancelled work ever finishes.
    if (this.ended || (this.lostBoundary() && !this.identityGone)) {
      this.answerDeadline?.({ action: "allow" });
      return;
    }
    // A turn that already ended keeps that cause, even if its cancelled work
    // then ran out the clock. A dead hook is told nothing here; its own
    // settlement still owes the conversation the disconnect.
    const kind = this.interruption?.kind === "interrupted" && !this.verdictRecorded ? "interrupted" : "timeout";
    this.reported = !relay.aborted;
    this.answerDeadline?.(conversation.deliver(relay, {
      action: "allow",
      userMessage: boundedUserMessage([automaticReviewFailureNotice({ kind, phase: this.phase, recorded: this.verdictRecorded })]),
    }, this.reconcileNotice));
  }

  /** #1216: the reply of an aborted request, which may owe the outcome instead. */
  private interruptedAnswer(verdict: NativeReviewVerdict, stale: boolean): NativeReviewVerdict {
    const { conversation, relay, scope } = this.input;
    const quiet: NativeReviewVerdict = { action: "allow" };
    if (this.interruptedByUser && !stale && !this.ended && !relay.aborted && exactCaptureScope(scope)) {
      conversation.steeredStop(this.currentCut);
      return conversation.deliver(relay, { ...quiet, userMessage: this.failure ??
        "review gate: automatic review interrupted by a new prompt; outstanding work remains pending." }, this.reconcileNotice);
    }
    if (this.ended || this.reported || !this.started
      || this.interruption === undefined || !this.interruption.owned) return quiet;
    const live = !relay.aborted && !stale;
    // The verdict stands even though its feedback cannot travel any more; only
    // its own line may describe it, never a claim that nothing was recorded.
    if (this.verdictRecorded && live) {
      return conversation.deliver(relay, { ...quiet, userMessage: verdict.userMessage }, this.reconcileNotice);
    }
    const kind = this.failure !== undefined ? "failure" : this.verdictRecorded ? "disconnected" : this.interruption.kind;
    const notice = this.failure ?? automaticReviewFailureNotice({ kind, phase: this.phase });
    if (live) return conversation.deliver(relay, { ...quiet, userMessage: boundedUserMessage([notice]) }, this.reconcileNotice);
    conversation.oweFailure(kind, notice);
    return quiet;
  }

  /** Publish or discard everything staged, and choose the reply. A throw from a
   * published effect re-enters here once with the failure as its verdict, so each
   * one-time effect is consumed before or as it is applied. */
  private finish(verdict: NativeReviewVerdict): NativeReviewVerdict {
    const { conversation, event, scope } = this.input;
    const { observations } = conversation;
    const stale = this.lostBoundary();
    this.trace.settle({ recorded: this.verdictRecorded, failed: this.failure !== undefined, superseded: stale });
    const scopeRevoked = this.scopeRevoked();
    if (scopeRevoked && event === "Stop") observations.discardRevokedStop(this.currentCut);
    // Includes revocation during settlement cleanup. Requests are serialized:
    // remove only this Stop's uncommitted summary, not prior live context.
    if ((scopeRevoked || stale) && this.stopSummary) {
      const { window, index, exchangeCount } = this.stopSummary;
      if (window.exchanges.length === exchangeCount) window.evidence.finalAssistantSummaries.splice(index, 1);
      this.stopSummary = undefined;
    }
    // A verdict nobody can see consumed nothing: the disclosure that a
    // previous conversation's window was closed unreviewed stays pending for
    // the next request that can actually carry it. A superseded conversation
    // is always cancelled above, so its late verdict is suppressed here rather
    // than reaching a provider that stopped asking for it. A deadline-cancelled
    // request was already answered on `deadlineAnswer`, from the host's own
    // notice — and a late settlement may never commit anything: every
    // committing step below re-checks the aborted signal first.
    if (stale) {
      if (event === "UserPromptSubmit") observations.abandonPrompt(this.currentCut);
      return this.signal.aborted ? this.interruptedAnswer(verdict, true) : { action: "allow" };
    }
    if (!this.ended && this.capturePolicy !== undefined
      && this.capturePolicy.window === conversation.currentWindow()) this.capturePolicy.commit();
    const record = this.guidance;
    this.guidance = undefined;
    const continuation = !this.ended && !scopeRevoked ? record?.() : undefined;
    if (this.signal.aborted) {
      // Even if the relay left, the recorded verdict owns the response
      // interval needed to prove a later retry belongs to this exact turn.
      if (this.delivery && !scopeRevoked) this.openResponse();
      return this.interruptedAnswer(verdict, false);
    }
    if (scopeRevoked) {
      this.abandonPrompt();
      return this.answer({ action: "allow",
        userMessage: boundedUserMessage([this.failure ?? NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE]) });
    }
    if (event === "UserPromptSubmit") {
      if (continuation !== undefined) verdict = {
        ...verdict, userMessage: boundedUserMessage([continuation, verdict.userMessage]),
      };
      if (this.fallbackArm !== undefined) {
        if (verdict.action !== "allow" || this.fallbackArm.window !== conversation.currentWindow()
          || !observations.canBindPrompt(this.currentCut)) {
          this.abandonPrompt();
          return this.answer({ action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE });
        }
        this.fallbackArm.commit();
        this.armedWindow = this.fallbackArm.window;
        this.fallbackArm = undefined;
      }
      if (verdict.action === "allow" && this.armedWindow !== undefined && this.armedWindow === conversation.currentWindow()) {
        observations.openPrompt(this.currentCut, this.armedWindow);
        conversation.intervalOpened();
      } else {
        this.abandonPrompt();
      }
    } else {
      if (this.skippedRebase && this.skippedRebase.window === conversation.currentWindow()) this.skippedRebase.commit();
      if (this.fallbackLatch && exactCaptureScope(scope)) this.fallbackLatch();
      if (verdict.action === "block") this.openResponse();
    }
    // #736 U19: the unreadable-settings warning describes the SETTINGS DOCUMENT,
    // not this turn, so it is warned once per conversation while that stretch
    // lasts, and it is taken at THIS point — the first one at which it is
    // known that whoever asked can actually be told. The action is the same
    // either way: an unreadable configuration never blocks.
    const unreadable = this.settingsUnreadable ? conversation.takeUnreadableSettingsNotice() : undefined;
    if (unreadable !== undefined) return this.answer({ action: "allow", userMessage: boundedUserMessage([unreadable]) });
    return this.answer(verdict);
  }

  private answer(verdict: NativeReviewVerdict): NativeReviewVerdict {
    return this.input.conversation.deliver(this.signal, verdict, this.reconcileNotice);
  }

  private openResponse(): void {
    const { conversation } = this.input;
    if (this.response === undefined || this.response.window !== conversation.currentWindow()) return;
    conversation.observations.openResponse(this.currentCut, this.response.window, this.response.exchange);
    conversation.intervalOpened();
  }

  /** Save the outcome and claim its feedback before the broker can see either. */
  private async handOff(verdict: NativeReviewVerdict): Promise<NativeReviewVerdict> {
    const { conversation, relay } = this.input;
    const store = conversation.feedbackStore();
    if (!store || conversation.closed()) return verdict;
    const saved = await store.save();
    const delivery = this.delivery;
    // Publish the claim before exposing feedback to the broker. Both saves
    // yield, so apply the same cancellation and identity fences after both.
    if (delivery && verdict.action === "block" && saved && !this.signal.aborted && !this.lostBoundary() && !conversation.closed()) {
      beginDeliveryAttempt(delivery);
      const claimed = await store.save();
      if (!claimed || this.signal.aborted || this.lostBoundary() || this.ended || this.reported || this.scopeRevoked()) {
        delivery.status = "queued";
        delivery.dispatchStartedAt = undefined;
        if (claimed && !await store.save(conversation.closed())) store.oweFailureNotice();
      }
    }
    if (this.ended || this.reported) return { action: "allow" };
    if (this.lostBoundary() && !this.identityGone) return { action: "allow" };
    if (relay.aborted) {
      if (this.started && !conversation.owes("disconnected") && !this.failure) {
        conversation.oweFailure("disconnected", automaticReviewFailureNotice({ kind: "disconnected", phase: this.phase }));
      }
      return { action: "allow" };
    }
    if (this.identityGone) return { action: "allow", userMessage: this.failure ?? (this.verdictRecorded
      ? "review gate: conversation identity was lost after recording the review; feedback was not delivered on this hook"
      : automaticReviewFailureNotice({ kind: "interrupted", phase: this.phase })) };
    if (this.signal.aborted) return verdict.action === "allow" ? verdict : { action: "allow" };
    if (delivery && verdict.action === "block" && this.scopeRevoked()) return { action: "allow" };
    if (store.takeUncertain()) {
      verdict = { ...verdict, userMessage: boundedUserMessage([
        "review gate: earlier feedback handoff is uncertain; it will not be replayed. Check the prior review before continuing.", verdict.userMessage]) };
    }
    if (delivery && verdict.action === "block") {
      if (delivery.status !== "dispatching") return { action: "allow", userMessage: boundedUserMessage([
        store.failureNotice(), "Review feedback was not sent.", verdict.userMessage]) };
      trackNativeReviewHandoff(verdict, outcome => {
        this.trace.handoff(outcome);
        if (!store.awaits(delivery)) return;
        if (outcome === "not-written") delivery.status = "queued";
        else reconcileDeliveryReceipt(delivery, outcome === "handed-off");
        if (delivery.status === "delivered") delivery.message = "";
        store.saveLater();
      });
    }
    return saved ? verdict : { ...verdict, userMessage: boundedUserMessage([store.failureNotice(), verdict.userMessage]) };
  }

  private release(): void {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    this.input.relay.removeEventListener("abort", this.relayAborted);
    this.turnSignal?.removeEventListener("abort", this.scopeAborted);
    this.signal.removeEventListener("abort", this.abandonPrompt);
    this.input.conversation.released();
  }
}
