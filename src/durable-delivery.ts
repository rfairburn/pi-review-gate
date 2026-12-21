import { createHash } from "node:crypto";
import type { PendingModelDelivery, ReviewGateState } from "./state";

export type NewModelDelivery = Omit<PendingModelDelivery, "deliveryId" | "status" | "createdAt"> & {
  deliveryId?: string;
};

/** Kinds that are model-facing notifications eligible for the steering send
 *  lane. Restore validates the delivery array, not each member, so an
 *  unrecognized persisted kind must never be sent or marked delivered (#452). */
export function isNotificationDeliveryKind(kind: unknown): boolean {
  return kind === "review_transmission" || kind === "review_authorization" || kind === "reviewer_answer";
}

export function modelDeliveryId(delivery: Pick<PendingModelDelivery, "kind" | "channel" | "message" | "invocationDir" | "action">): string {
  return createHash("sha256").update(JSON.stringify([
    delivery.kind,
    delivery.channel,
    delivery.invocationDir ?? "",
    delivery.action ?? "",
    delivery.message,
  ])).digest("hex");
}

export function queueModelDelivery(state: ReviewGateState, input: NewModelDelivery): PendingModelDelivery {
  const deliveryId = input.deliveryId ?? modelDeliveryId(input);
  const existing = state.pendingModelDeliveries.find((delivery) => delivery.deliveryId === deliveryId);
  if (existing) return existing;
  const delivery: PendingModelDelivery = {
    ...input,
    deliveryId,
    status: "queued",
    createdAt: new Date().toISOString(),
  };
  state.pendingModelDeliveries.push(delivery);
  return delivery;
}

export function beginDeliveryAttempt(delivery: PendingModelDelivery): void {
  if (delivery.status !== "queued") throw new Error("Only queued feedback can be dispatched.");
  delivery.status = "dispatching";
  delivery.dispatchStartedAt = new Date().toISOString();
  delivery.diagnostic = undefined;
}

/** A receipt proves transport handoff only. An interrupted attempt is never
 * returned to the queue merely because a receipt is missing. */
export function reconcileDeliveryReceipt(delivery: PendingModelDelivery, confirmed: boolean): void {
  if (delivery.status === "cancelled" || delivery.status === "delivered") return;
  if (confirmed) {
    delivery.status = "delivered";
    delivery.deliveredAt ??= new Date().toISOString();
    delivery.diagnostic = undefined;
  } else if (delivery.status === "dispatching" || delivery.status === "uncertain") {
    delivery.status = "uncertain";
    delivery.diagnostic ??= "The prior application ended after dispatch began but before a durable acknowledgement was found.";
  }
}

export async function dispatchModelDelivery(input: {
  delivery: PendingModelDelivery;
  persist: () => void | Promise<void>;
  deliver: () => Promise<boolean>;
  /** Ownership re-checked after the `dispatching` record is persisted. A caller
   * whose originating context (a review window, say) no longer exists cancels
   * the record instead of sending stale content the model was never asked for. */
  canDeliver?: () => boolean;
}): Promise<boolean> {
  if (input.delivery.status === "delivered") return true;
  if (input.delivery.status === "cancelled") return false;
  if (input.delivery.status === "dispatching" || input.delivery.status === "uncertain") {
    throw new Error(`Delivery ${input.delivery.deliveryId} has an uncertain prior dispatch and cannot be duplicated automatically.`);
  }
  beginDeliveryAttempt(input.delivery);
  try {
    await input.persist();
  } catch (error) {
    // No transport call yet. Only requeue feedback whose original exchange
    // recovery can reauthorize. Preserve the prior fail-closed behavior for
    // manual commands and other messages without a durable ownership fence.
    if (input.delivery.kind === "review_transmission" && input.delivery.reviewContext) {
      input.delivery.status = "queued";
      input.delivery.dispatchStartedAt = undefined;
    }
    throw error;
  }
  // Persisting `dispatching` yields. Nothing has been handed to the transport
  // yet, so a caller that lost its context in that window cancels the record —
  // never an `uncertain` dispatch, and never a send.
  if (input.canDeliver && !input.canDeliver()) {
    input.delivery.status = "cancelled";
    input.delivery.dispatchStartedAt = undefined;
    input.delivery.diagnostic = "The originating review window changed before dispatch.";
    await input.persist();
    return false;
  }
  try {
    const delivered = await input.deliver();
    if (delivered) {
      reconcileDeliveryReceipt(input.delivery, true);
    } else {
      input.delivery.status = "queued";
      input.delivery.dispatchStartedAt = undefined;
    }
    await input.persist();
    return delivered;
  } catch (error) {
    input.delivery.status = "uncertain";
    input.delivery.diagnostic = error instanceof Error ? error.message : String(error);
    await input.persist();
    throw error;
  }
}
