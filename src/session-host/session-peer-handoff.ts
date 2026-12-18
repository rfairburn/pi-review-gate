/**
 * #1192: the shared SessionSend handoff reporting rule.
 *
 * Every SessionSend destination reduces its own provider outcome to one
 * {@linkcode SessionPeerResult} by the same rule, and the sender-facing text
 * (`sessionSendResult` in ./session-peer-tools) states that result's single
 * strongest established fact. The rule:
 *
 * - A completed handoff is reported only on POSITIVE evidence from the
 *   receiving side that it took the whole message: the receiving host or its
 *   provider accepted it for delivery (`accepted`), or the destination
 *   confirmed a complete inbox write (`claude_inbox_delivered`, #1078).
 * - Nothing written is `refused` (declined) or `unavailable` (the destination
 *   was not current or reachable), exactly as before.
 * - Anything that may or may not have written stays `unknown`. A later reply
 *   from the recipient is never evidence: it is not consulted here.
 * - No outcome claims the recipient read, processed, or acted on a message.
 *
 * Destinations and where each applies the rule:
 *
 * - Pi: `deliverSessionPeerMessageToPi` (./session-peer-pi) reports
 *   `accepted` when Pi's public `sendMessage` took the message; the broker
 *   keeps that result through the reporter acknowledgement.
 * - Claude: {@linkcode claudeInboxSessionPeerResult}.
 * - Codex: {@linkcode codexCallbackSessionPeerResult}.
 *
 * Every route (same host, remote, and relayed through a peer host) carries the
 * destination's result unchanged to the sender's tool result, and every
 * sending harness (Pi, Claude, Codex) renders it through the same
 * `sessionSendResult`. This module changes no transport, attempt, retry,
 * permission, privacy, recipient presentation, or subtask callback behavior:
 * it only classifies an outcome that already happened.
 */
import type { ClaudeInboxSendResult } from "./native-claude-inbox-delivery";
import type { NativeCodexCallbackComposedOutcome } from "./native-codex-callback-composition";
import type { NativeCodexManagedDeliveryResult } from "./native-codex-managed-delivery";
import type { SessionPeerResult } from "./session-peer";

/**
 * One Claude inbox write. `sent_unconfirmed` means the whole message was
 * written to Claude's inbox (#1078). The inbox never answers, so that is a
 * completed write, not proof the model read it. An indeterminate write stays
 * `unknown`.
 */
export function claudeInboxSessionPeerResult(
  result: Pick<ClaudeInboxSendResult, "disposition">,
): SessionPeerResult {
  if (result.disposition === "refused") return "refused";
  if (result.disposition === "sent_unconfirmed") return "claude_inbox_delivered";
  return "unknown";
}

/**
 * One owned Codex callback attempt. Codex accepted the message for delivery
 * when it accepted a steer into the busy turn (`sent-unconfirmed`), started a
 * turn from our queued row (`turn-started`), or confirmed our exact queued row
 * (see {@linkcode codexQueuedRowConfirmed}) before an uncertain start.
 * Everything else that may have written is `unknown`.
 *
 * This reads the composer's evidence only. It does not change the composer's
 * own `delivery` classification, which subtask callbacks keep using unchanged.
 */
export function codexCallbackSessionPeerResult(result: NativeCodexManagedDeliveryResult): SessionPeerResult {
  if (result.route === "precheck-declined") return result.reason === "not-current" ? "unavailable" : "refused";
  if (result.route === "transport-unavailable") return "unavailable";
  switch (result.delivery) {
    case "not-delivered":
      return "refused";
    case "sent-unconfirmed":
    case "turn-started":
      return "accepted";
    default:
      return codexQueuedRowConfirmed(result.outcome) ? "accepted" : "unknown";
  }
}

/**
 * True only when Codex's `thread/queue/add` returned our exact row (matching
 * callback id and a row id) and only the following `thread/queue/start` is
 * uncertain. Codex then holds the whole message on the thread: an idle,
 * uninterrupted thread starts its queue head inside `add` itself, which is why
 * `start` commonly finds our row absent, and otherwise the row stays queued
 * for Codex to dispatch. `start` never removes a row without starting it.
 *
 * An uncertain `add` is unknown (nothing is confirmed), and so is an
 * uncertain `delete` after a busy refusal (our own delete may have removed the
 * row), as is any steer that followed.
 */
function codexQueuedRowConfirmed(outcome: NativeCodexCallbackComposedOutcome): boolean {
  return outcome.route === "idle-queue"
    && outcome.idle.kind === "uncertain"
    && outcome.idle.stage === "start"
    && typeof outcome.idle.queuedSubmissionId === "string"
    && outcome.idle.queuedSubmissionId !== "";
}
