/**
 * #911/#912: the Windows-only native named-pipe send callback for ONE announced
 * Claude daemon inbox, on ordinary Node socket I/O.
 *
 * ## What this is
 *
 * One host-side factory that turns the broker-authenticated root-session
 * announcement into the existing borrowed-daemon inbox send callback, so the
 * host can mint that callback into an inbox send capability without a helper
 * process. The host mints the announcement candidate itself with
 * `selectWindowsClaudeDaemonInboxAnnouncement` (only the authenticated root
 * `SessionStart` of the pinned backend can produce one), keeps its own live-row
 * and manager-epoch currency rules behind the predicate it hands here, and then
 * calls {@linkcode createWindowsClaudeDaemonInboxPipeSend} once per owned
 * session.
 *
 * Every call of the returned callback makes exactly ONE attempt: one connection
 * to the one exact announced `\\.\pipe\LOCAL\<segment>` address, one write of
 * the whole landed two-frame encoding, and one settlement. There is no retry,
 * queue, replay, alternate address, second frame form, or fallback path, and the
 * announced endpoint is never repaired, re-derived, or normalized. Nothing here
 * starts, stops, signals, waits on, or otherwise touches the daemon or any other
 * process, and no helper, shell, or child process is spawned.
 *
 * ## Currency, deadline, and cancellation
 *
 * The host predicate is re-checked synchronously at entry and again immediately
 * before the one write, with no host code and no I/O between that re-check and
 * the write call, so a row that was retired while the connection was being
 * established writes nothing. The attempt is bounded by the caller's absolute
 * monotonic expiry and its abort signal, each checked at entry, at the write
 * fence, and on settlement; a success observed at or after interruption is never
 * credited.
 *
 * ## Dispositions (closed, the existing borrowed result shape)
 *
 * - `sent_unconfirmed` only when the whole payload was flushed into the socket
 *   and the write completed in time. The inbox answers with no reply byte, so
 *   this is never a delivery, placement, or acknowledgment claim.
 * - `refused` only where the transport can prove no byte was written: an
 *   unusable input, a stale or revoked row, an interruption, or a failure that
 *   ended the attempt before the write was entered.
 * - `unknown` for every uncertainty after the write call was entered — an error,
 *   a close, the deadline, or cancellation — and never retried. Some bytes may
 *   have reached the peer.
 *
 * ## Trust boundary (accepted, stated plainly)
 *
 * This transport does NOT verify the peer's OS identity or same-user status:
 * Node's socket API exposes no peer credential for a named pipe, and nothing
 * here inspects the process behind the pipe. It trusts the broker-authenticated
 * provider's announcement (the branded candidate, whose session it must match
 * exactly) and the provider's own access control of its local pipe. A host that
 * needs more than that proves the endpoint's peer before minting this callback.
 * This is the sole Windows Claude callback sender; no PowerShell supervisor or
 * other peer-proving Windows sender exists.
 *
 * ## Privacy
 *
 * No token, endpoint, message text, or raw error ever appears in a result or a
 * log, and nothing is logged. The token-bearing buffer is zeroed when the
 * attempt ends and no native write can still own it; after an interrupted write
 * only this transport's own reference is dropped, because the pending write may
 * still read those bytes. A result carries only a closed disposition, a fixed
 * reason code, and a byte count; the callback never rejects and never throws.
 */
import { addAbortListener } from "node:events";
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";

import {
  type ClaudeInboxRefusedReason,
  type ClaudeInboxUnknownReason,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxOutcome,
  type ClaudeWindowsBorrowedInboxSend,
} from "./native-claude-inbox-delivery";
import {
  WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  isValidWindowsClaudeDaemonInboxEndpoint,
  isValidWindowsClaudeDaemonInboxHookToken,
  readWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "./native-windows-claude-daemon-inbox-announcement";
import { encodeWindowsClaudeInboxBorrowedFrames } from "./native-windows-claude-inbox-frames";

/** Trusted host inputs for the pipe send callback of ONE announced daemon inbox. */
export interface WindowsClaudeDaemonInboxPipeSendInput {
  /**
   * The opaque root-session announcement the host selected for this backend and
   * session. A look-alike record with the same values is refused: only the
   * branded handle proves the values came from the authenticated announcement.
   */
  readonly candidate: WindowsClaudeDaemonInboxAnnouncementCandidate;
  /**
   * The exact session id the callback is bound to. The announced session must
   * equal it exactly, so an announcement from another (even still-running)
   * session is refused rather than silently used.
   */
  readonly sessionId: string;
  /**
   * The host's synchronous, in-memory currency predicate for the exact live row
   * — including whatever live-id and manager-epoch check the host requires. It
   * only ever counts as current for literal `true`; a throw is not current. It
   * runs at entry and again immediately before the one write.
   */
  readonly isCurrent: () => boolean;
}

/** Test seam. Production passes none. */
export interface WindowsClaudeDaemonInboxPipeSendSeams {
  /** Replaces the local named-pipe connector (production: `node:net`). */
  readonly connect?: (endpoint: string) => Duplex;
}

/** Every mint-time refusal; a fixed code that never echoes any input. */
export type WindowsClaudeDaemonInboxPipeSendRefusal =
  | "invalid_candidate"
  | "invalid_session_id"
  | "invalid_current_predicate"
  | "invalid_seams"
  | "unsupported_platform";

export type WindowsClaudeDaemonInboxPipeSendResult =
  | { readonly ok: true; readonly send: ClaudeWindowsBorrowedInboxSend }
  | { readonly ok: false; readonly reason: WindowsClaudeDaemonInboxPipeSendRefusal };

function refuse(reason: WindowsClaudeDaemonInboxPipeSendRefusal): WindowsClaudeDaemonInboxPipeSendResult {
  return Object.freeze({ ok: false as const, reason });
}

/** The two interruptions both `refused` and `unknown` can report. */
type Interruption = "cancelled" | "deadline_exceeded";

/**
 * Mint the native named-pipe send callback for ONE announced daemon inbox.
 * Synchronous; opens no pipe; never throws. Each input field is read once and a
 * throwing read refuses. The returned callback is reusable: every call is one
 * independent single attempt, and no call ever retries an earlier one.
 */
export function createWindowsClaudeDaemonInboxPipeSend(
  input: WindowsClaudeDaemonInboxPipeSendInput,
  seams: WindowsClaudeDaemonInboxPipeSendSeams = {},
): WindowsClaudeDaemonInboxPipeSendResult {
  let candidate: unknown;
  let sessionId: unknown;
  let isCurrent: unknown;
  let connect: unknown;
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse("invalid_candidate");
    candidate = (input as WindowsClaudeDaemonInboxPipeSendInput).candidate;
    sessionId = (input as WindowsClaudeDaemonInboxPipeSendInput).sessionId;
    isCurrent = (input as WindowsClaudeDaemonInboxPipeSendInput).isCurrent;
    if (typeof seams !== "object" || seams === null || Array.isArray(seams)) return refuse("invalid_seams");
    connect = seams.connect;
  } catch {
    return refuse("invalid_candidate");
  }
  if (typeof isCurrent !== "function") return refuse("invalid_current_predicate");
  if (connect !== undefined && typeof connect !== "function") return refuse("invalid_seams");
  // This callback exists only for the platform whose provider announces a LOCAL named pipe.
  if (process.platform !== WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM) return refuse("unsupported_platform");
  const announced = readWindowsClaudeDaemonInboxAnnouncement(candidate as WindowsClaudeDaemonInboxAnnouncementCandidate);
  if (announced === undefined) return refuse("invalid_candidate");
  const { sessionId: announcedSession, endpoint, hookToken } = announced;
  if (typeof sessionId !== "string" || sessionId !== announcedSession) return refuse("invalid_session_id");
  // The announcement reader already proved both grammars; re-proving them here
  // keeps this module's own write fence independent of any earlier validation.
  if (!isValidWindowsClaudeDaemonInboxEndpoint(endpoint) || !isValidWindowsClaudeDaemonInboxHookToken(hookToken)) {
    return refuse("invalid_candidate");
  }
  const connector = (connect as ((pipe: string) => Duplex) | undefined) ?? defaultConnector;
  // Only literal `true` is current; a throwing host predicate is not current.
  const predicate = isCurrent as () => unknown;
  const current = (): boolean => {
    try {
      return predicate() === true;
    } catch {
      return false;
    }
  };

  const send: ClaudeWindowsBorrowedInboxSend = (text, budget) => new Promise<ClaudeWindowsBorrowedInboxOutcome>((resolve) => {
    try {
      attempt({ endpoint, hookToken, sessionId, text, budget, current, connector, resolve });
    } catch {
      // `attempt` never throws; this is only the last line of defence, and it
      // cannot know whether a write began, so it can never claim `refused`.
      resolve(Object.freeze({ disposition: "unknown" as const, reason: "disconnected" as const }));
    }
  });

  return Object.freeze({ ok: true as const, send });
}

function defaultConnector(endpoint: string): Duplex {
  return createConnection({ path: endpoint, allowHalfOpen: false });
}

/** One attempt's fixed inputs, all read before any I/O. */
interface Attempt {
  readonly endpoint: string;
  readonly hookToken: string;
  readonly sessionId: string;
  readonly text: unknown;
  readonly budget: unknown;
  readonly current: () => boolean;
  readonly connector: (endpoint: string) => Duplex;
  readonly resolve: (outcome: ClaudeWindowsBorrowedInboxOutcome) => void;
}

/**
 * Run one attempt to completion or hand it to the socket's own events. Every
 * refusal happens before the write is entered; once the write call is entered
 * only `unknown` can follow. Never throws, never retries, logs nothing.
 */
function attempt(request: Attempt): void {
  const { endpoint, hookToken, sessionId, budget, current, connector, resolve } = request;
  let settled = false;
  // Set immediately BEFORE the write call is entered: from that moment this
  // transport can no longer prove that zero bytes reached the peer.
  let writeStarted = false;
  let frames: Buffer | undefined;
  let socket: Duplex | undefined;
  let timer: NodeJS.Timeout | undefined;
  let abortSubscription: Disposable | undefined;
  // Fixed at entry once the caller's budget is readable; the interruption
  // helpers below are callable from the very first line of the attempt, so
  // these are plain state, never a later binding.
  let expiresAt = Number.POSITIVE_INFINITY;
  let signal: AbortSignal | undefined;
  const expired = (): boolean => performance.now() >= expiresAt;
  const aborted = (): boolean => signal?.aborted === true;

  const finish = (outcome: ClaudeWindowsBorrowedInboxOutcome): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    abortSubscription?.[Symbol.dispose]();
    // Wipe the token-bearing frames only while no native write can still own
    // the buffer: before the write is entered, or once the whole write
    // completed. After an interrupted write the pending overlapped pipe write
    // may still reference those bytes, so the reference is dropped and never
    // mutated — settling the caller's wait must not corrupt what the peer reads.
    if (!writeStarted || outcome.disposition === "sent_unconfirmed") frames?.fill(0);
    frames = undefined;
    if (socket !== undefined) {
      socket.removeAllListeners("data");
      socket.on("error", () => undefined);
      socket.destroy();
    }
    resolve(Object.freeze(outcome));
  };
  const refused = (reason: ClaudeInboxRefusedReason): void => {
    finish(Object.freeze({ disposition: "refused", reason }));
  };
  const stopped = (): Interruption | undefined => {
    if (aborted()) return "cancelled";
    return expired() ? "deadline_exceeded" : undefined;
  };
  /** Before the write only a proven no-write may answer; after it, only `unknown`. */
  const fail = (reason: ClaudeInboxUnknownReason): void => {
    if (writeStarted) {
      finish(Object.freeze({ disposition: "unknown", reason: stopped() ?? reason }));
      return;
    }
    const interruption = stopped();
    if (interruption !== undefined) {
      finish(Object.freeze({ disposition: "refused", reason: interruption }));
      return;
    }
    refused(reason === "disconnected" ? "connect_failed" : reason);
  };
  /** Settle on interruption if it has happened; true when the attempt may continue. */
  const mayContinue = (): boolean => {
    if (settled) return false;
    if (aborted()) {
      fail("cancelled");
      return false;
    }
    if (expired()) {
      fail("deadline_exceeded");
      return false;
    }
    return true;
  };

  try {
    if (process.platform !== WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM) {
      refused("unsupported_platform");
      return;
    }
    if (typeof budget !== "object" || budget === null) {
      refused("invalid_options");
      return;
    }
    let deadline: unknown;
    let callerSignal: unknown;
    let preWriteGuard: unknown;
    try {
      const budgetInput = budget as ClaudeWindowsBorrowedInboxBudget;
      deadline = budgetInput.expiresAt;
      callerSignal = budgetInput.signal;
      preWriteGuard = budgetInput.preWriteGuard;
    } catch {
      refused("invalid_options");
      return;
    }
    if (typeof deadline !== "number" || !Number.isFinite(deadline) || !(callerSignal instanceof AbortSignal)
      || (preWriteGuard !== undefined && typeof preWriteGuard !== "function")) {
      refused("invalid_options");
      return;
    }
    expiresAt = deadline;
    signal = callerSignal;
    if (aborted()) {
      refused("cancelled");
      return;
    }
    if (expired()) {
      refused("deadline_exceeded");
      return;
    }
    if (typeof request.text !== "string" || request.text.length === 0) {
      refused("invalid_message");
      return;
    }
    const text = request.text;
    // The landed two frames, formed once, for this attempt only.
    frames = encodeWindowsClaudeInboxBorrowedFrames(sessionId, hookToken, text) ?? undefined;
    if (frames === undefined) {
      refused("message_too_large");
      return;
    }
    const payload = frames;
    const bytesWritten = Buffer.byteLength(text, "utf8");
    if (!current()) {
      refused("not_current");
      return;
    }

    timer = setTimeout(() => fail("deadline_exceeded"), Math.max(1, Math.ceil(expiresAt - performance.now())));
    // `addAbortListener` still runs if another listener on the shared signal
    // stops immediate propagation, so cancellation cannot be suppressed.
    abortSubscription = addAbortListener(signal, () => fail("cancelled"));

    const write = (): void => {
      const active = socket;
      if (active === undefined || settled) return;
      writeStarted = true;
      active.once("finish", () => {
        if (settled) return;
        // A completion observed at or after interruption is never credited.
        const interruption = stopped();
        if (interruption !== undefined) {
          finish(Object.freeze({ disposition: "unknown", reason: interruption }));
          return;
        }
        finish(Object.freeze({ disposition: "sent_unconfirmed", bytesWritten }));
      });
      try {
        active.end(payload);
      } catch {
        fail("disconnected");
      }
    };

    let active: Duplex;
    try {
      active = connector(endpoint);
    } catch {
      refused("connect_failed");
      return;
    }
    if (typeof active !== "object" || active === null || typeof active.once !== "function" || typeof active.end !== "function") {
      refused("connect_failed");
      return;
    }
    socket = active;
    active.on("error", () => fail("disconnected"));
    active.on("close", () => fail("disconnected"));
    active.once("connect", () => {
      if (!mayContinue()) return;
      // The write fence: the host's currency predicate is re-checked here, with
      // no host code and no I/O between this check and the single write call.
      if (!current()) {
        refused("not_current");
        return;
      }
      // #1020: the caller's guard is re-read at this same write fence — the
      // pipe connected asynchronously, and an observed human wait that opened
      // meanwhile refuses here, where the transport still knows no byte was
      // written. A throwing or non-true guard is never clear.
      if (preWriteGuard !== undefined) {
        let clear = false;
        try {
          clear = (preWriteGuard as () => boolean)() === true;
        } catch { /* deny */ }
        if (!clear) {
          refused("not_current");
          return;
        }
      }
      if (!mayContinue()) return;
      write();
    });
  } catch {
    // The connector or the host predicate may fault; after the write was
    // entered that is uncertainty, never a proven no-write.
    fail("disconnected");
  }
}
