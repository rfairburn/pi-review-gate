/**
 * Pi-side SessionPeers delivery admission (issue #1020).
 *
 * The authenticated reporter calls {@link deliverSessionPeerMessageToPi} for
 * one host-originated `peer_deliver_request` that already passed the wire
 * token/identity checks. This module decides, synchronously and without IO,
 * whether the formatted peer message may be handed to the live top-level Pi
 * conversation, and hands it over at most once:
 *
 * - Executor/worker runtimes (including subagents spawned as workers) are
 *   permanently refused; the reporter never activates there either.
 * - A requested or in-progress shutdown is `unavailable`.
 * - An open human-facing prompt (a modal UI prompt or a pending review-gate
 *   question) is `refused`: a peer message must never land while a human is
 *   being asked something, where it could be mistaken for, or race, the answer.
 *   Delivery requires positive evidence that no question is open: when the
 *   question panel state cannot be established (for example a panel already
 *   present before observation began) the result is `unavailable`.
 * - The current conversation is proved immediately before the write by
 *   re-reading the exact native Pi session id and comparing the reporter's
 *   session epoch; any mismatch is `unavailable` (the addressed conversation
 *   is not the live one).
 * - The message is submitted as a custom-typed Pi message (customType
 *   {@link SESSION_PEER_CUSTOM_TYPE}, displayed, attributed like the subtask
 *   watch notifications) through the public `sendMessage` API with
 *   `{ triggerTurn: true, deliverAs: "followUp" }`. It is therefore never a
 *   human-authored user message: it does not pass through human prompt/input
 *   hooks and keeps its custom role distinct in the transcript. When the agent
 *   is busy it queues behind the current turn (it never steers, interrupts, or
 *   aborts a running tool); when the agent is idle Pi starts a turn with it
 *   (wake). The same options are used for both, which also avoids the
 *   idle-probe race in which a turn starts between the probe and the call.
 *
 * `accepted` means only that Pi's public `sendMessage` accepted the message
 * without a synchronous throw, never that a model read or answered it. A later asynchronous rejection is contained and not reported (no retry).
 * Message bodies and private identifiers never enter diagnostics: this module
 * produces none.
 */

import { isRecord } from "../record-guard";
import { formatSessionPeerMessage, type SessionPeerEnvelope, type SessionPeerResult } from "./session-peer";

/** Custom message type of a delivered peer message; distinct from human user input. */
export const SESSION_PEER_CUSTOM_TYPE = "pi-review-gate-session-peer";

/** The exact custom message handed to Pi for one envelope. */
export interface SessionPeerPiMessage {
  readonly customType: typeof SESSION_PEER_CUSTOM_TYPE;
  readonly content: string;
  readonly display: true;
  /** Deliberately empty: no private identifier or duplicate body is persisted beside the content. */
  readonly details: Record<string, never>;
}

/** The exact Pi delivery options: wake when idle, queue behind a busy turn, never steer. */
export const SESSION_PEER_PI_DELIVERY = Object.freeze({ triggerTurn: true, deliverAs: "followUp" } as const);

/** Live checks owned by the reporter incarnation that received the delivery. */
export interface PiPeerDeliveryGate {
  /** True while the receiving connection, session generation, and context still own this delivery. */
  owns(): boolean;
  /** True once a graceful shutdown was requested or is being processed. */
  shuttingDown(): boolean;
  /** True while a modal UI prompt or a pending human question is open. */
  humanInputPending(): boolean;
  /** True while the pending-question state has not been positively observed. */
  humanInputUnknown(): boolean;
  /** Re-reads the live native session and compares the exact expected id and epoch. */
  provesConversation(): boolean;
}

/** True in orchestrated executor runtimes, which never receive or send peer messages. */
export function isPiWorkerRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_REVIEW_GATE_RUNTIME_ROLE === "executor";
}

/** Bounded current model id from the public Pi context, or null when unknown. */
export function readPiModelId(ctx: unknown): string | null {
  try {
    if (!isRecord(ctx)) return null;
    const model: unknown = (ctx as { model?: unknown }).model;
    if (!isRecord(model)) return null;
    const id: unknown = (model as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0 && Buffer.byteLength(id, "utf8") <= 256
      && !/[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(id)
      ? id
      : null;
  } catch {
    return null;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null
    && typeof (value as { then?: unknown }).then === "function";
}

/** Hands one validated envelope to Pi at most once; see the module contract. */
export function deliverSessionPeerMessageToPi(
  pi: unknown,
  envelope: SessionPeerEnvelope,
  gate: PiPeerDeliveryGate,
): SessionPeerResult {
  if (isPiWorkerRuntime()) return "refused";
  if (!gate.owns() || gate.shuttingDown()) return "unavailable";
  if (gate.humanInputPending()) return "refused";
  if (gate.humanInputUnknown()) return "unavailable";
  let send: unknown;
  try {
    send = isRecord(pi) ? (pi as { sendMessage?: unknown }).sendMessage : undefined;
  } catch {
    return "unavailable";
  }
  if (typeof send !== "function") return "unavailable";
  let message: SessionPeerPiMessage;
  try {
    message = { customType: SESSION_PEER_CUSTOM_TYPE, content: formatSessionPeerMessage(envelope), display: true, details: {} };
  } catch {
    return "refused";
  }
  // Proof at write: nothing may run between this check and the call.
  if (!gate.owns() || gate.shuttingDown() || gate.humanInputPending() || gate.humanInputUnknown()
    || !gate.provesConversation()) {
    return gate.humanInputPending() ? "refused" : "unavailable";
  }
  let returned: unknown;
  try {
    returned = (send as (message: SessionPeerPiMessage, options: typeof SESSION_PEER_PI_DELIVERY) => unknown)
      .call(pi, message, { ...SESSION_PEER_PI_DELIVERY });
  } catch {
    return "unavailable"; // A synchronous refusal accepted nothing.
  }
  if (isPromiseLike(returned)) {
    try {
      returned.then(undefined, () => undefined);
    } catch {
      // A hostile thenable cannot affect the reported hand-off.
    }
  }
  return "accepted";
}
