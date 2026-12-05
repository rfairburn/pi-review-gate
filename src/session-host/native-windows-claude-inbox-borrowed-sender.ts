/**
 * #911/#912 native Windows Claude inbox — INERT opaque callback adapter from
 * the borrowed-daemon transport (`native-windows-claude-inbox-borrowed-transport.ts`)
 * onto the existing branded send capability and `sendClaudeInboxMessage`.
 *
 * ## What it does
 *
 * {@linkcode mintWindowsClaudeInboxBorrowedSendCapability} validates, once, at
 * mint:
 *
 * - the fixed opt-in literal {@linkcode WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN}
 *   (nothing else enables the adapter);
 * - the 13-field borrowed pin and the owner-branded root-session daemon
 *   announcement the hook relay selected (`selectWindowsClaudeDaemonInboxAnnouncement`;
 *   a look-alike record with the same values is refused, and the announced
 *   session must equal the pin's);
 * - the trusted System32 Windows PowerShell 5.1 path;
 * - the pin again under the transport's own exact launch renderer
 *   (`buildWindowsClaudeInboxBorrowedTransportLaunch`, with the stricter
 *   shared image-binding grammar — e.g. image times on the 100 ns FILETIME
 *   grid), so no capability exists for a pin the transport would refuse;
 * - the helper's spawn environment, built and FROZEN here from the canonical
 *   allowlist (`buildWindowsClaudeVersionEnvironment`, which enumerates names
 *   only and reads a value only for an allowlisted name, so no unrelated
 *   credential is ever read) with only `USERPROFILE` set to the same-user host
 *   value (`buildWindowsClaudeVersionRunnerHelperEnvironment`). Every send uses
 *   this one frozen record; the host environment is never read again.
 *
 * It then mints the delivery module's opaque Windows-borrowed capability over
 * a private callback (the delivery mint requires the host's `isCurrent()` to
 * return literal `true` now). The pin, token, endpoint, and environment live
 * only in that callback's closure. The delivery module never imports this
 * module or the transport, so there is no module cycle.
 *
 * ## One attempt, no replay
 *
 * The callback starts at most ONE transport attempt for the capability's whole
 * life: the first send that reaches the transport consumes it, whatever the
 * outcome, and every later send is refused `not_current` (a spent capability
 * is no longer current; a forged one is `invalid_capability` in the delivery
 * module) without a spawn. The delivery module checks the host's
 * `isCurrent()` synchronously immediately before it invokes the callback. A
 * capability also expires a fixed
 * {@linkcode WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS} after mint
 * (refused `not_current`, checked before the spawn and again at the
 * transport's write-authorization edge, each time AFTER the host's own
 * synchronous checks). The authorization edge requires the host's
 * `isCurrent()` and `authorize(pin)` both to return literal `true`. The
 * one-attempt check and its consumption sit together immediately before the
 * hand-off, so a send re-entered from a host callback cannot start a second
 * transport.
 *
 * ## Time
 *
 * The transport's absolute cutoff is the caller's own expiry less only a
 * small settle headroom ({@linkcode WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_SETTLE_HEADROOM_MS});
 * the helper's bounded post-kill cleanup is NOT deducted from the write
 * budget. Instead the transport reports its final outcome the instant it
 * abandons the exact helper — the watchdog at the cutoff, or any other
 * abandonment — as a proven not-sent before a grant or `unknown` after one,
 * and the caller's wait ends then while that cleanup continues. A real helper
 * record is credited only when the transport accepted it before the cutoff and
 * after the grant; nothing is ever replayed.
 *
 * Valid text whose fixed two-frame encoding exceeds the landed frame or total
 * bound (JSON escaping can grow 64 KiB of text past one frame) is refused
 * `message_too_large` before anything is spawned.
 *
 * Outcomes map onto the existing closed result shape: `sent_unconfirmed` only
 * for the transport's exact full write; `refused` only for the transport's
 * affirmative no-write proof; every `unknown` (a write was possible) stays
 * `unknown` and is never retried.
 *
 * ## Inert
 *
 * No product path imports this module. It never owns or signals the borrowed
 * process (the transport ends only its own helper); the direct custody and
 * POSIX send paths are unchanged.
 */
import { performance } from "node:perf_hooks";

import {
  createClaudeWindowsBorrowedInboxSendCapability,
  type ClaudeInboxCapabilityRefusal,
  type ClaudeInboxRefusedReason,
  type ClaudeInboxSendCapability,
  type ClaudeInboxUnknownReason,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxOutcome,
} from "./native-claude-inbox-delivery";
import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  readWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "./native-windows-claude-daemon-inbox-announcement";
import {
  parseWindowsClaudeInboxBorrowedEndpoint,
  parseWindowsClaudeInboxBorrowedPin,
  type WindowsClaudeInboxBorrowedPin,
} from "./native-windows-claude-inbox-borrowed";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CLEANUP_MS,
  buildWindowsClaudeInboxBorrowedTransportLaunch,
  createWindowsClaudeInboxBorrowedTransport,
  encodeWindowsClaudeInboxBorrowedFrames,
  type WindowsClaudeInboxBorrowedTransportResult,
  type WindowsClaudeInboxBorrowedTransportSpawn,
} from "./native-windows-claude-inbox-borrowed-transport";
import { buildWindowsClaudeVersionEnvironment } from "./native-windows-claude-version-probe";
import { buildWindowsClaudeVersionRunnerHelperEnvironment } from "./native-windows-claude-version-runner";

/** The fixed opt-in literal; any other value refuses the mint. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN = "inert-windows-claude-inbox-borrowed-sender-v1";

/** A minted capability's fixed lifetime on the monotonic clock. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS = 30_000;

/** The transport's largest accepted whole-attempt budget. */
const TRANSPORT_MAX_TIMEOUT_MS = 600_000;
const LARGEST_TOTAL_BYTES = 262_144;
/**
 * Headroom between the transport's absolute cutoff (its watchdog and its last
 * moment to accept a record) and the caller's deadline, so the transport's
 * outcome reaches the caller first. The helper's post-kill cleanup is not
 * deducted: the transport reports its outcome while that cleanup continues.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_SETTLE_HEADROOM_MS = 50;
const PROBE_CONTENT = "x";
/** Placeholder nonce for the mint-time render check only; never spawned. */
const MINT_CHECK_NONCE = "0".repeat(32);

/** Trusted host inputs for one borrowed inbox. */
export interface WindowsClaudeInboxBorrowedSenderInput {
  /** Must be exactly {@linkcode WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN}. */
  readonly optIn: string;
  readonly launchId: string;
  readonly claudeVersion: string;
  /** The 13-field borrowed pin for the exact live process and row. */
  readonly pin: unknown;
  /** The opaque root-session announcement selected by the hook relay. */
  readonly candidate: WindowsClaudeDaemonInboxAnnouncementCandidate;
  /** Synchronous, in-memory predicate for the exact live row. */
  readonly isCurrent: () => boolean;
  /** Synchronous recheck at the write-authorization edge; only literal `true` grants. */
  readonly authorize: (pin: WindowsClaudeInboxBorrowedPin) => unknown;
  /** Trusted System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
}

/** Test seams. Production passes none. */
export interface WindowsClaudeInboxBorrowedSenderSeams {
  /** Host environment to build the frozen helper environment from (production: `process.env`). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: WindowsClaudeInboxBorrowedTransportSpawn;
  readonly nonce?: () => string;
  /** Monotonic clock for the capability's age only (production: `performance.now`). */
  readonly now?: () => number;
  /** Disable-only platform override handed to the transport. */
  readonly platform?: string;
  readonly cleanupMs?: number;
}

export type WindowsClaudeInboxBorrowedSenderRefusal =
  | ClaudeInboxCapabilityRefusal
  | "invalid_opt_in"
  | "invalid_pin"
  | "invalid_candidate"
  | "invalid_authorize"
  | "invalid_powershell"
  | "invalid_environment"
  | "invalid_seams";

export type WindowsClaudeInboxBorrowedSenderMintResult =
  | { readonly ok: true; readonly capability: ClaudeInboxSendCapability }
  | { readonly ok: false; readonly reason: WindowsClaudeInboxBorrowedSenderRefusal };

interface Candidate {
  readonly SessionId: string;
  readonly Endpoint: string;
  readonly Token: string;
}

function refuse(reason: WindowsClaudeInboxBorrowedSenderRefusal): WindowsClaudeInboxBorrowedSenderMintResult {
  return Object.freeze({ ok: false as const, reason });
}

/** One own enumerable data property, or a throw (never an accessor call). */
function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new Error("not own data");
  return descriptor.value;
}

/** An optional own data property (absent is `undefined`), or a throw. */
function optionalData(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownData(value, key) : undefined;
}

/**
 * Resolve only an owner-branded daemon announcement (a well-shaped record with
 * the same values is NOT evidence that the endpoint and token came from the
 * selected root-session announcement), then snapshot its transport fields.
 */
function readCandidate(value: unknown, sessionId: string): Candidate | null {
  try {
    const announcement = readWindowsClaudeDaemonInboxAnnouncement(value as WindowsClaudeDaemonInboxAnnouncementCandidate);
    if (announcement === undefined || announcement.sessionId !== sessionId) return null;
    const { sessionId: session, endpoint, hookToken: token } = announcement;
    if (typeof endpoint !== "string" || typeof token !== "string") return null;
    if (!parseWindowsClaudeInboxBorrowedEndpoint(endpoint).ok) return null;
    // The token grammar is the transport's own encoder's.
    const probe = encodeWindowsClaudeInboxBorrowedFrames(sessionId, token, PROBE_CONTENT);
    if (probe === null) return null;
    probe.fill(0);
    return Object.freeze({ SessionId: session, Endpoint: endpoint, Token: token });
  } catch {
    return null;
  }
}

/**
 * The host's `USERPROFILE`, found by name (case-insensitively, names only) so
 * no other value is read; conflicting case variants are `undefined`.
 */
function readUserProfile(source: object): string | undefined {
  let found: string | undefined;
  for (const key of Object.keys(source)) {
    if (key.toUpperCase() !== "USERPROFILE") continue;
    const value: unknown = (source as Record<string, unknown>)[key];
    if (typeof value !== "string" || (found !== undefined && found !== value)) return undefined;
    found = value;
  }
  return found;
}

/** The frozen canonical helper environment, or `undefined`. Never throws. */
function freezeHelperEnvironment(source: unknown): Readonly<Record<string, string>> | undefined {
  try {
    if (typeof source !== "object" || source === null) return undefined;
    const allowlisted = buildWindowsClaudeVersionEnvironment(source);
    if (allowlisted === null) return undefined;
    const env = buildWindowsClaudeVersionRunnerHelperEnvironment(allowlisted, readUserProfile(source));
    return Object.freeze({ ...env });
  } catch {
    return undefined;
  }
}

/**
 * Map one closed transport result onto the delivery callback outcome. The
 * helper's receipt is proven against the exact encoded frame length; the
 * public count is the message text's UTF-8 length, as for every other send.
 */
function outcomeOf(result: WindowsClaudeInboxBorrowedTransportResult, frameBytes: number, textBytes: number): ClaudeWindowsBorrowedInboxOutcome {
  try {
    if (result.disposition === "sent_unconfirmed") {
      return result.code === "sent-unconfirmed" && result.granted === true && result.bytesWritten === frameBytes
        && Number.isSafeInteger(textBytes) && textBytes > 0
        ? Object.freeze({ disposition: "sent_unconfirmed" as const, bytesWritten: textBytes })
        : Object.freeze({ disposition: "unknown" as const, reason: "disconnected" as const });
    }
    if (result.disposition === "not_sent") {
      return Object.freeze({ disposition: "refused" as const, reason: notSentReason(result.code) });
    }
    const reason: ClaudeInboxUnknownReason = result.code === "unknown-timeout" ? "deadline_exceeded" : "disconnected";
    return Object.freeze({ disposition: "unknown" as const, reason });
  } catch {
    return Object.freeze({ disposition: "unknown" as const, reason: "disconnected" as const });
  }
}

/**
 * A proven no-write code onto a fixed public refused reason (closed; the
 * default is `endpoint_unavailable`). The pinned process or its row being
 * spent, changed, or gone is `not_current`; the pipe or image not being the
 * pinned peer is `endpoint_mismatch`; an unprotected pipe handle is the
 * distinct `endpoint_unprotected`. A forged capability never reaches here (the
 * delivery module refuses it `invalid_capability`).
 */
function notSentReason(code: string): ClaudeInboxRefusedReason {
  switch (code) {
    case "not-sent-cancelled":
      return "cancelled";
    case "not-sent-deadline":
      return "deadline_exceeded";
    case "not-sent-authority":
    case "not-sent-withheld":
    case "not-sent-consumed":
    case "not-sent-process-id":
    case "not-sent-process-created":
    case "not-sent-process-exited":
    case "not-sent-changed":
      return "not_current";
    case "not-sent-endpoint":
    case "not-sent-pipe-kind":
    case "not-sent-peer-pid":
    case "not-sent-peer-mismatch":
    case "not-sent-image-unbound":
    case "not-sent-image-query":
      return "endpoint_mismatch";
    case "not-sent-pipe-inherit":
      return "endpoint_unprotected";
    case "not-sent-pipe-open":
      return "connect_failed";
    case "not-sent-input":
    case "not-sent-content":
    case "not-sent-grant":
      return "invalid_message";
    case "not-sent-oversize":
      return "message_too_large";
    default:
      return "endpoint_unavailable";
  }
}

/**
 * Mint one inert, single-attempt borrowed capability. Synchronous; spawns
 * nothing; never throws. Every input and seam field is read once from own data,
 * so a throwing accessor refuses instead of escaping.
 */
export function mintWindowsClaudeInboxBorrowedSendCapability(
  input: WindowsClaudeInboxBorrowedSenderInput,
  seams: WindowsClaudeInboxBorrowedSenderSeams = {},
): WindowsClaudeInboxBorrowedSenderMintResult {
  let fields: {
    optIn: unknown; launchId: unknown; claudeVersion: unknown; pin: unknown; candidate: unknown;
    isCurrent: unknown; authorize: unknown; powershellPath: unknown;
  };
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse("invalid_opt_in");
    fields = {
      optIn: ownData(input, "optIn"),
      launchId: ownData(input, "launchId"),
      claudeVersion: ownData(input, "claudeVersion"),
      pin: ownData(input, "pin"),
      candidate: ownData(input, "candidate"),
      isCurrent: ownData(input, "isCurrent"),
      authorize: ownData(input, "authorize"),
      powershellPath: ownData(input, "powershellPath"),
    };
  } catch {
    return refuse("invalid_opt_in");
  }
  if (fields.optIn !== WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN) return refuse("invalid_opt_in");

  let environment: unknown;
  let spawn: unknown;
  let nonce: unknown;
  let readNow: unknown;
  let platform: unknown;
  let cleanupMs: unknown;
  try {
    if (typeof seams !== "object" || seams === null || Array.isArray(seams)) return refuse("invalid_seams");
    environment = optionalData(seams, "environment");
    spawn = optionalData(seams, "spawn");
    nonce = optionalData(seams, "nonce");
    readNow = optionalData(seams, "now");
    platform = optionalData(seams, "platform");
    cleanupMs = optionalData(seams, "cleanupMs") ?? WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CLEANUP_MS;
  } catch {
    return refuse("invalid_seams");
  }
  if ((spawn !== undefined && typeof spawn !== "function") || (nonce !== undefined && typeof nonce !== "function")
    || (readNow !== undefined && typeof readNow !== "function") || (platform !== undefined && typeof platform !== "string")
    || typeof cleanupMs !== "number" || !Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 60_000) {
    return refuse("invalid_seams");
  }

  const parsedPin = parseWindowsClaudeInboxBorrowedPin(fields.pin);
  if (!parsedPin.ok) return refuse("invalid_pin");
  const pin = parsedPin.pin;
  const candidate = readCandidate(fields.candidate, pin.SessionId);
  if (candidate === null) return refuse("invalid_candidate");
  if (typeof fields.authorize !== "function") return refuse("invalid_authorize");
  const authorize = fields.authorize as (pin: WindowsClaudeInboxBorrowedPin) => unknown;
  const isCurrent = fields.isCurrent;
  let powershellPath: string;
  try {
    powershellPath = validatePowerShellPath(fields.powershellPath);
  } catch {
    return refuse("invalid_powershell");
  }
  try {
    // The transport's own exact launch render admits the pin under its stricter
    // shared image-binding rule too (renders only; nothing is spawned).
    buildWindowsClaudeInboxBorrowedTransportLaunch({ powershellPath, pin, budgetMs: 1, nonce: MINT_CHECK_NONCE });
  } catch {
    return refuse("invalid_pin");
  }
  // Frozen once, here: the host environment is never read again.
  const helperEnvironment = freezeHelperEnvironment(environment ?? process.env);
  if (helperEnvironment === undefined) return refuse("invalid_environment");

  const now = (): number => {
    try {
      const value: unknown = readNow === undefined ? performance.now() : (readNow as () => unknown)();
      return typeof value === "number" ? value : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  const mintedAt = now();
  if (!Number.isFinite(mintedAt)) return refuse("invalid_seams");
  const expired = (): boolean => {
    const at = now();
    return !Number.isFinite(at) || at < mintedAt || at - mintedAt >= WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS;
  };
  const current = (): boolean => {
    try {
      return (isCurrent as () => unknown)() === true;
    } catch {
      return false;
    }
  };
  const transportSpawn = spawn as WindowsClaudeInboxBorrowedTransportSpawn | undefined;
  const transportNonce = nonce as (() => string) | undefined;
  const transportPlatform = platform as string | undefined;
  const transportCleanupMs = cleanupMs;
  let consumed = false;

  const refusedOutcome = (reason: ClaudeInboxRefusedReason): Promise<ClaudeWindowsBorrowedInboxOutcome> =>
    Promise.resolve(Object.freeze({ disposition: "refused" as const, reason }));

  const send = (text: string, budget: ClaudeWindowsBorrowedInboxBudget): Promise<ClaudeWindowsBorrowedInboxOutcome> => {
    // Set only by THIS invocation at its own hand-off (never by a nested send).
    let handedOff = false;
    try {
      // A spent capability is no longer current (never `invalid_capability`,
      // which is the delivery module's answer for a forged one). The delivery
      // module checked the host's `isCurrent()` synchronously just before
      // invoking this callback, with no host code in between.
      if (consumed || expired()) return refusedOutcome("not_current");
      const frames = encodeWindowsClaudeInboxBorrowedFrames(candidate.SessionId, candidate.Token, text);
      // The session and token were proven at mint and the delivery module
      // already admitted the text, so a refused encoding is the frame bound.
      if (frames === null) return refusedOutcome("message_too_large");
      const frameBytes = frames.length;
      const textBytes = Buffer.byteLength(text, "utf8");
      const tooLarge = frameBytes > LARGEST_TOTAL_BYTES;
      frames.fill(0);
      if (tooLarge) return refusedOutcome("message_too_large");
      // The transport's cutoff is the caller's absolute expiry less only the
      // settle headroom. The helper's bounded post-kill cleanup is NOT deducted
      // from the write budget: the transport reports its final outcome the
      // moment it abandons the exact helper (below) while that cleanup goes on.
      // The cutoff is absolute and travels into the transport, so preparation
      // time can never extend the grant window past the caller's deadline.
      const cutoff = budget.expiresAt - WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_SETTLE_HEADROOM_MS;
      const remaining = Math.floor(cutoff - performance.now());
      if (!Number.isSafeInteger(remaining) || remaining <= 0) return refusedOutcome("deadline_exceeded");
      // The transport reads the environment once, after nonce generation and
      // launch preparation and immediately before it spawns: the capability's
      // age is rechecked there, and an expired capability spawns nothing.
      let expiredBeforeSpawn = false;
      const settleWith = (result: WindowsClaudeInboxBorrowedTransportResult): ClaudeWindowsBorrowedInboxOutcome =>
        expiredBeforeSpawn && result.disposition === "not_sent"
          ? Object.freeze({ disposition: "refused" as const, reason: "not_current" as const })
          : outcomeOf(result, frameBytes, textBytes);
      // The caller's wait may end before the transport settles, never with a
      // different answer: on cancellation after a grant (which cannot recall
      // it) as `unknown/cancelled`, or when the transport abandons the exact
      // helper — its watchdog at the cutoff included — with that final
      // outcome (a proven not-sent before a grant, `unknown` after one). The
      // transport keeps its watchdog, kill, and bounded cleanup either way.
      let notifyEarly: (outcome: ClaudeWindowsBorrowedInboxOutcome) => void = () => {};
      const early = new Promise<ClaudeWindowsBorrowedInboxOutcome>((resolve) => {
        notifyEarly = resolve;
      });
      const transport = createWindowsClaudeInboxBorrowedTransport({
        powershellPath,
        helperEnvironment: () => {
          expiredBeforeSpawn = expired();
          return expiredBeforeSpawn ? undefined : helperEnvironment;
        },
        timeoutMs: Math.min(remaining, TRANSPORT_MAX_TIMEOUT_MS),
        expiresAt: cutoff,
        onPostGrantAbort: () => notifyEarly(Object.freeze({ disposition: "unknown" as const, reason: "cancelled" as const })),
        onAbandon: (result) => notifyEarly(settleWith(result)),
        cleanupMs: transportCleanupMs,
        ...(transportSpawn === undefined ? {} : { spawn: transportSpawn }),
        ...(transportNonce === undefined ? {} : { nonce: transportNonce }),
        ...(transportPlatform === undefined ? {} : { platform: transportPlatform }),
      });
      // The capability's age is rechecked after every host call above, and the
      // one-attempt check and its consumption are one synchronous step with no
      // host call between them: a send re-entered from `isCurrent` that already
      // consumed the capability is seen here, so at most one transport starts.
      if (expired()) return refusedOutcome("not_current");
      if (consumed) return refusedOutcome("not_current");
      consumed = true;
      handedOff = true;
      const observed = transport.sendOnce({
        pin,
        candidate: { SessionId: candidate.SessionId, Endpoint: candidate.Endpoint, Token: candidate.Token },
        content: text,
        authorize: (granted: WindowsClaudeInboxBorrowedPin, canAuthorize: () => boolean): boolean => {
          if (expired() || !current()) return false;
          // The currency check is host code: it may have cancelled (the
          // transport then already abandoned the helper), aged the capability,
          // or used up the write window. Never consult the host's authority
          // then; the transport reports the true cause (cancelled/deadline).
          // `canAuthorize` is the transport's own guard against its effective
          // deadline, which can be earlier than this sender's cutoff.
          if (expired() || !canAuthorize()) return false;
          let authorized = false;
          try {
            authorized = authorize(granted) === true;
          } catch {
            return false;
          }
          // The host calls above may outlast the capability: recheck its age last.
          return authorized && !expired();
        },
        signal: budget.signal,
      }).then(
        settleWith,
        () => Object.freeze({ disposition: "unknown" as const, reason: "disconnected" as const }),
      );
      return Promise.race([observed, early]);
    } catch {
      // Before this invocation's hand-off nothing was spawned; afterwards a write may have become possible.
      return handedOff
        ? Promise.resolve(Object.freeze({ disposition: "unknown" as const, reason: "disconnected" as const }))
        : refusedOutcome("endpoint_unavailable");
    }
  };

  if (typeof isCurrent !== "function") return refuse("invalid_current_predicate");
  const minted = createClaudeWindowsBorrowedInboxSendCapability({
    launchId: fields.launchId as string,
    sessionId: pin.SessionId,
    claudeVersion: fields.claudeVersion as string,
    // The delivery module's mint and pre-callback checks: a spent capability is
    // not current without consulting the host again; otherwise only the host's
    // literal `true` counts.
    isCurrent: () => !consumed && current(),
    send,
  });
  return minted.ok ? Object.freeze({ ok: true as const, capability: minted.capability }) : refuse(minted.reason);
}
