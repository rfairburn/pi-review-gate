import { lstat } from "node:fs/promises";
import { dispatchModelDelivery, isNotificationDeliveryKind, queueModelDelivery, reconcileDeliveryReceipt } from "../durable-delivery";
import { sendFollowUp, sendNotice, sendSteeringPrompt } from "../pi";
import type { PendingModelDelivery } from "../state";
import { deliverReviewTransmission, hasReviewDeliveryReceipt, type ReviewTransmissionAction } from "../transmission";
import { continueCappedCorrection, pendingCapSequence, rememberUserRequest, type ReviewGateState } from "../state";
import type { ReviewGateConfig } from "../config";
import { boundDeliveryDiagnostic, sendNoticeWhileSessionActive } from "./diagnostics";
import type { PromptTiming } from "./prompt-timing";

export function queueAutomaticTransmission(state: ReviewGateState, invocationDir: string,
  action: ReviewTransmissionAction, message: string, reviewContext?: PendingModelDelivery["reviewContext"]): PendingModelDelivery {
  return queueModelDelivery(state, {
    kind: "review_transmission", channel: "follow_up", invocationDir, action, message,
    ...(reviewContext ? { reviewContext } : {}),
  });
}

export async function deliverAutomaticTransmission(
  pi: unknown,
  noticeTarget: unknown,
  delivery: PendingModelDelivery,
  isSessionActive: () => boolean,
  persist: () => boolean | Promise<boolean>,
  /** Ownership of the review context that produced this transmission, rechecked
   * before the dispatch and again inside the dispatch after the
   * `dispatching` persist yields. A stale automatic review cancels its own record
   * instead of steering the model with obsolete feedback. */
  canDeliver?: () => boolean,
): Promise<void> {
  const { invocationDir, action, message } = delivery;
  if (!invocationDir || !action || canDeliver?.() === false || !isSessionActive()) return;
  // dispatchModelDelivery mutates the in-memory status to uncertain before
  // awaiting persistence, so only a persist that resolves while the record is
  // uncertain proves this dispatch durably established the uncertain state.
  // Without that proof the exception must keep propagating: queue/persist
  // failures and pre-existing uncertain records are never masked as
  // transport uncertainty, never noticed as a new uncertainty, and never
  // retried or reverted to queued.
  let durablyUncertain = false;
  try {
    await dispatchModelDelivery({
      delivery,
      canDeliver,
      persist: async () => {
        const persisted = await persist();
        if (persisted && delivery.status === "uncertain") durablyUncertain = true;
      },
      deliver: () => deliverReviewTransmission({
        invocationDir,
        action,
        message,
        idempotencyKey: delivery.deliveryId,
        // #452: the automatic review transmission steers at Pi's next supported
        // boundary. The stored `channel` stays "follow_up" as the durable
        // identity axis (modelDeliveryId/receipt key) and is never rewritten.
        deliver: () => isSessionActive() ? sendSteeringPrompt(pi, message) : Promise.resolve(false),
      }),
    });
  } catch (error) {
    if (!durablyUncertain) {
      throw error;
    }
    await sendNoticeWhileSessionActive(
      noticeTarget,
      `review gate: delivery ${delivery.deliveryId} is uncertain and was not retried automatically: ${boundDeliveryDiagnostic(error)}; inspect ${delivery.invocationDir ?? "the resumed session"}`,
      isSessionActive,
    );
  }
}

export async function recoverPendingModelDeliveries(input: {
  pi: unknown;
  state: ReviewGateState;
  persist: () => void | Promise<void>;
  isSessionActive: () => boolean;
  notify: (message: string) => void | Promise<void>;
  /** Whether the live window still carries the review context a restored record
   * names. A guarded automatic transmission whose response exchange was replaced
   * while it sat queued is cancelled on recovery, never sent. */
  ownsDeliveryContext?: (context: NonNullable<PendingModelDelivery["reviewContext"]>) => boolean;
}): Promise<void> {
  for (const delivery of input.state.pendingModelDeliveries) {
    if (delivery.status === "delivered" || delivery.status === "cancelled") continue;
    if (delivery.kind === "queued_user_input") continue;
    // Fail closed: only a recognized notification kind may be dispatched. A
    // restored record is member-unvalidated, so an unknown kind is preserved
    // (status and identity untouched) and diagnosed instead of being injected.
    if (!isNotificationDeliveryKind(delivery.kind)) {
      delivery.diagnostic ??= "The persisted delivery kind is unrecognized; it was not sent automatically.";
      await input.persist();
      await input.notify(`review gate: pending delivery ${delivery.deliveryId} has an unrecognized kind and was not sent automatically; inspect ${delivery.invocationDir ?? "the resumed session"}`);
      continue;
    }
    const confirmed = !!delivery.invocationDir && await hasReviewDeliveryReceipt(delivery.invocationDir, delivery.deliveryId);
    reconcileDeliveryReceipt(delivery, confirmed);
    if (confirmed) {
      await input.persist();
      continue;
    }
    if (delivery.status === "uncertain") {
      await input.persist();
      await input.notify(`review gate: delivery ${delivery.deliveryId} is uncertain and was not duplicated automatically; inspect ${delivery.invocationDir ?? "the resumed session"}`);
      continue;
    }
    if (!input.isSessionActive()) return;
    // #452: a recovered recognized notification steers at Pi's next supported
    // boundary; its recorded `channel` and delivery id are preserved exactly
    // as stored. The allowlist above already rejected unknown kinds, and
    // genuine review-held user input is skipped and released separately.
    const sendPending = () => sendSteeringPrompt(input.pi, delivery.message);
    // A restored record that names a review context is re-authorized against the
    // live window at the dispatch boundary, after its `dispatching` claim is
    // persisted: obsolete feedback is cancelled without being sent, exactly as the
    // live path would have refused it.
    const reviewContext = delivery.reviewContext;
    try {
      // Normal shutdown removes temporary bundles. Keep the original delivery
      // identity, but use the sidecar alone when there is no receipt directory.
      const bundle = delivery.invocationDir && await lstat(delivery.invocationDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!input.isSessionActive()) return;
      await dispatchModelDelivery({
        delivery,
        ...(reviewContext !== undefined
          ? { canDeliver: () => input.isSessionActive()
              && input.ownsDeliveryContext?.(reviewContext) === true }
          : {}),
        persist: input.persist,
        deliver: () => bundle && delivery.invocationDir && delivery.action
          ? deliverReviewTransmission({
              invocationDir: delivery.invocationDir,
              action: delivery.action,
              message: delivery.message,
              idempotencyKey: delivery.deliveryId,
              deliver: sendPending,
            })
          : sendPending(),
      });
    } catch (error) {
      await input.notify(`review gate: pending delivery ${delivery.deliveryId} could not be recovered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (input.state.queuedUserInputsDuringReview.length > 0) {
    // Occurrence-aware split: only ledger occurrences backed by an active
    // (non-terminal) durable delivery record can be released when the review
    // finishes; old-only occurrences without one must never be promised a
    // release — they stay preserved until explicitly cancelled.
    const total = input.state.queuedUserInputsDuringReview.length;
    const { releasable, unreleasable } = splitReleasableQueuedInputs(input.state);
    if (unreleasable === 0) {
      await input.notify(`review gate: ${total} user input(s) remain queued from an interrupted review and were not reordered automatically; use /review-now to finish the interrupted review and release them, or /review-clear to cancel them`);
    } else if (releasable === 0) {
      await input.notify(`review gate: ${total} user input(s) remain queued from an interrupted review and were not reordered automatically; none can be released by /review-now because no active durable delivery record exists for them; they stay preserved until cancelled with /review-clear`);
    } else {
      await input.notify(`review gate: ${total} user input(s) remain queued from an interrupted review and were not reordered automatically; ${releasable} of them can be released by finishing the interrupted review with /review-now, but ${unreleasable} cannot be released automatically because no active durable delivery record exists for them; all of them stay preserved until cancelled with /review-clear`);
    }
  }
}

/**
 * Split queued-input ledger occurrences into those backed by an active
 * (non-terminal) durable delivery record — releasable when the review
 * finishes — and old-only occurrences without one, which can never be
 * dispatched. Occurrence-based so repeated texts count correctly.
 */
function splitReleasableQueuedInputs(state: ReviewGateState): { releasable: number; unreleasable: number } {
  const activeByMessage = new Map<string, number>();
  for (const delivery of state.pendingModelDeliveries) {
    if (isActiveQueuedUserInput(delivery)) {
      activeByMessage.set(delivery.message, (activeByMessage.get(delivery.message) ?? 0) + 1);
    }
  }
  let releasable = 0;
  for (const message of state.queuedUserInputsDuringReview) {
    const active = activeByMessage.get(message) ?? 0;
    if (active > 0) {
      activeByMessage.set(message, active - 1);
      releasable += 1;
    }
  }
  return { releasable, unreleasable: state.queuedUserInputsDuringReview.length - releasable };
}

function isActiveQueuedUserInput(delivery: PendingModelDelivery): boolean {
  return delivery.kind === "queued_user_input"
    && delivery.status !== "delivered"
    && delivery.status !== "cancelled";
}

export async function releaseQueuedUserInputs(
  pi: unknown,
  state: ReviewGateState,
  isSessionActive: () => boolean,
  persist: () => void | Promise<void>,
  config?: ReviewGateConfig,
  prompts?: Pick<PromptTiming, "released">,
): Promise<void> {
  state.reviewInProgress = false;
  // Queue delivery changes metadata, not the lifetime of an in-flight review.
  // The actual review run releases its captured ownership token on settlement.
  state.reviewActivityToken = undefined;
  // Old-only ledger occurrences without an active durable delivery record can
  // never be dispatched; identify them explicitly instead of silently
  // skipping — their contents stay preserved until the user cancels them.
  if (isSessionActive()) {
    const { unreleasable } = splitReleasableQueuedInputs(state);
    if (unreleasable > 0) {
      await sendNotice(
        pi,
        `review gate: ${unreleasable} queued user input(s) were not released because no active durable delivery record exists for them; they stay preserved and can be cancelled with /review-clear`,
      );
    }
  }
  for (const delivery of state.pendingModelDeliveries.filter(isActiveQueuedUserInput)) {
    if (!isSessionActive()) return;
    rememberUserRequest(state, delivery.message);
    try {
      // Only a prompt received into this exact cap can authorize it. A
      // message queued before the cap or an uncertain replay cannot.
      const cap = delivery.cappedUserPrompt;
      const continuation = config && delivery.status === "queued" && cap && state.reviewWindow?.id === cap.windowId
        && pendingCapSequence(state.reviewWindow) === cap.reviewSequence
        ? continueCappedCorrection(state, config) : undefined;
      const delivered = await dispatchModelDelivery({
        delivery,
        persist,
        deliver: async () => {
          if (!isSessionActive()) return false;
          try {
            const sent = await sendFollowUp(pi, delivery.message);
            prompts?.released(delivery, sent ? "sent" : "failed");
            return sent;
          } catch (error) {
            prompts?.released(delivery, "failed");
            throw error;
          }
        },
      });
      if (!delivered) return;
      const index = state.queuedUserInputsDuringReview.indexOf(delivery.message);
      if (index >= 0) state.queuedUserInputsDuringReview.splice(index, 1);
      await persist();
      if (continuation && isSessionActive()) await sendNotice(pi, continuation.notice);
    } catch {
      return;
    }
  }
}
