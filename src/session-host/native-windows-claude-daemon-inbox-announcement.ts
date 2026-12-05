/**
 * #911/#912: hook-side reader for the native Windows Claude protected daemon
 * inbox announcement.
 *
 * ## What this is, and what it is not
 *
 * One pure selection helper for the Windows-only sibling of the #682 Linux and
 * macOS Claude inbox announcement. On native Windows the pinned build's
 * cross-session inbox is a named pipe served by the Claude daemon, and the
 * observed root `SessionStart` command hook inherits that pipe's address and the
 * provider hook token in its ENVIRONMENT (`CLAUDE_CODE_MESSAGING_SOCKET` and
 * `CLAUDE_CODE_MESSAGING_TOKEN`, the same two provider names the #682 reader
 * selects on Linux and macOS — on Windows the socket name carries the pipe
 * address). This helper selects exactly those two values, and only for an
 * already-selected Claude root `SessionStart` (absent `agent_id`, per the
 * protocol's scope rule) on `win32`, so a host that later wants to prove the
 * daemon behind one announced pipe has the announced identity to start from.
 *
 * It returns candidate input for the owner-only channel that carries it to the
 * host. It is not a send path and grants nothing: it performs no I/O, opens no
 * pipe, proves no ownership, probes no CLI version, creates no capability,
 * approves nothing, and never decides that any byte may be written. The host
 * still has to prove the announced endpoint's peer itself before any send
 * capability exists, exactly as it does on Linux and macOS.
 *
 * ## Separate typing, deliberately
 *
 * The Windows shape is a separate type and a separate wire attachment from
 * `ClaudeInboxAnnouncement`: the endpoint grammar, the platform, and the host's
 * proof rule all differ, and one frame must never be able to satisfy the wrong
 * family's owner. The accepted grammars are the ones already proven on Windows:
 *
 * - the endpoint passes the proven Windows `\\.\pipe\LOCAL\<one segment>` peer
 *   grammar, unchanged and unrepaired (restated privately below: the peer
 *   primitive that owns that grammar is contract-governed as inert with no
 *   product caller, and is deliberately not imported here);
 * - the session id is the shared native conversation UUID restricted to the
 *   canonical lowercase spelling the proven Windows candidate accepts;
 * - the hook token is opaque within the proven bounded Windows alphabet
 *   `[A-Za-z0-9+/=_.~-]`, 8..4096 characters — no provider format is assumed.
 *
 * ## Privacy
 *
 * A candidate is an opaque branded handle (the WeakMap pattern the #682 reader
 * and the sender capability use): the values live outside the object, so no
 * JSON, inspection mode, property walk, or spread can reveal them, and only
 * {@link readWindowsClaudeDaemonInboxAnnouncement} hands them to the owner-only
 * channel. The helper has no fallback, logs nothing, never throws, and a refusal
 * is `undefined` — including for a hostile environment object.
 */
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV } from "./native-claude-inbox-announcement";
import { isNativeConversationId } from "./native-conversation";
import type { NativeHookEventMetadata } from "./native-hook-protocol";
import type { NativeCliBackend } from "./session-backend";

/** The one platform this helper ever selects on. */
export const WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM: NodeJS.Platform = "win32";

/** Smallest accepted provider hook token, in characters (all ASCII). */
export const WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS = 8;
/** Largest accepted provider hook token, in characters (all ASCII). */
export const WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS = 4096;

/** Announced Windows daemon inbox for one root session. `hookToken` is secret. */
export interface WindowsClaudeDaemonInboxAnnouncement {
  readonly sessionId: string;
  /** The exact announced `\\.\pipe\LOCAL\<segment>` address, never repaired. */
  readonly endpoint: string;
  readonly hookToken: string;
}

declare const candidateBrand: unique symbol;
/** Opaque branded handle. Holds no own properties and no serializable secret. */
export type WindowsClaudeDaemonInboxAnnouncementCandidate = { readonly [candidateBrand]: true };

const REDACTED = "[WindowsClaudeDaemonInboxAnnouncementCandidate]";
const candidateState = new WeakMap<object, WindowsClaudeDaemonInboxAnnouncement>();
const candidatePrototype = Object.freeze({
  toJSON: (): string => REDACTED,
  toString: (): string => REDACTED,
  [Symbol.for("nodejs.util.inspect.custom")]: (): string => REDACTED,
});

/** Owner-only accessor: the announced values for a genuine candidate, else `undefined`. */
export function readWindowsClaudeDaemonInboxAnnouncement(
  candidate: WindowsClaudeDaemonInboxAnnouncementCandidate,
): WindowsClaudeDaemonInboxAnnouncement | undefined {
  return typeof candidate === "object" && candidate !== null ? candidateState.get(candidate) : undefined;
}

/*
 * The `\\.\pipe\LOCAL\<one segment>` grammar, restated here as a private
 * matcher. The landed Windows inbox peer primitive owns the proven endpoint
 * grammar and is contract-governed as an inert module with no product caller,
 * so this announcement lane deliberately does NOT import it: importing it would
 * make an inert custody primitive reachable from the live broker. The accepted
 * shape is stated identically here — case-exact prefix, one bounded
 * `[A-Za-z0-9._-]` segment running to the true end of the string, the reserved
 * dot segments, and no normalization of any kind — and consolidating the two
 * into one shared owner is a deliberate follow-up for the integrator, not
 * something this lane may decide by itself. Like the peer primitive, this
 * matcher uses no RegExp (whose object or prototype a consumer could reconfigure)
 * and reads no exported mutable value.
 */
const LOCAL_PIPE_PREFIX_CODES: readonly number[] = Object.freeze(
  // `\\.\pipe\LOCAL\` as UTF-16 code units.
  [0x5c, 0x5c, 0x2e, 0x5c, 0x70, 0x69, 0x70, 0x65, 0x5c, 0x4c, 0x4f, 0x43, 0x41, 0x4c, 0x5c],
);
const LOCAL_PIPE_SEGMENT_MAX = 200;

function isEndpointSegmentCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) // A-Z
    || (code >= 0x61 && code <= 0x7a) // a-z
    || (code >= 0x30 && code <= 0x39) // 0-9
    || code === 0x2e // .
    || code === 0x5f // _
    || code === 0x2d // -
  );
}

/**
 * True only for the exact `\\.\pipe\LOCAL\<one segment>` address the existing
 * Windows peer grammar accepts. The value is validated unchanged: nothing here
 * normalizes, trims, lowercases, or repairs an endpoint, and a refusal never
 * echoes the input.
 */
export function isValidWindowsClaudeDaemonInboxEndpoint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = value.length;
  // Every C0 control byte (NUL, TAB, CR, LF, ...) and DEL, anywhere: a final
  // newline is never trimmed.
  for (let i = 0; i < length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  // Case-exact prefix, compared code unit by code unit: no lowercasing, no repair.
  const prefixLength = LOCAL_PIPE_PREFIX_CODES.length;
  const segmentLength = length - prefixLength;
  if (segmentLength < 1 || segmentLength > LOCAL_PIPE_SEGMENT_MAX) return false;
  for (let i = 0; i < prefixLength; i += 1) {
    if (value.charCodeAt(i) !== LOCAL_PIPE_PREFIX_CODES[i]) return false;
  }
  // One segment of [A-Za-z0-9._-], running to the true end of the string.
  for (let i = prefixLength; i < length; i += 1) {
    if (!isEndpointSegmentCode(value.charCodeAt(i))) return false;
  }
  // Reserved `.`/`..` and any trailing dot (every reserved dot segment ends in `.`).
  return value.charCodeAt(length - 1) !== 0x2e;
}

/**
 * True only for an opaque provider hook token inside the proven bounded Windows
 * alphabet. No provider format, encoding, or length beyond that bound is
 * assumed, and no token value is retained or reported by this check.
 */
export function isValidWindowsClaudeDaemonInboxHookToken(value: unknown): value is string {
  if (typeof value !== "string"
    || value.length < WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS
    || value.length > WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x30 && code <= 0x39) // 0-9
      || (code >= 0x41 && code <= 0x5a) // A-Z
      || (code >= 0x61 && code <= 0x7a)) continue; // a-z
    // + / = _ . ~ -
    if (code === 0x2b || code === 0x2f || code === 0x3d || code === 0x5f
      || code === 0x2e || code === 0x7e || code === 0x2d) continue;
    return false;
  }
  return true;
}

/**
 * True only for the canonical lowercase 8-4-4-4-12 UUID spelling the proven
 * Windows candidate accepts. The shared native conversation rule runs first so
 * this helper's stricter Windows form can never widen what counts as an
 * identity anywhere else.
 */
function isCanonicalLowerConversationId(value: unknown): value is string {
  if (!isNativeConversationId(value)) return false;
  for (let i = 0; i < 36; i += 1) {
    const code = value.charCodeAt(i);
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (code !== 0x2d) return false;
    } else if (!((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66))) return false;
  }
  return true;
}

/**
 * Select the announced Windows daemon inbox from the hook environment, or
 * `undefined`. `metadata` must be the relay's selected metadata for the
 * authenticated `backend`; `platform` is an injectable seam defaulting to the
 * host's, and only `win32` can select. The announced values are read only from
 * the two environment names above: no provider stdin field is ever a source.
 */
export function selectWindowsClaudeDaemonInboxAnnouncement(
  backend: NativeCliBackend,
  metadata: NativeHookEventMetadata,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): WindowsClaudeDaemonInboxAnnouncementCandidate | undefined {
  try {
    if (backend !== "claude" || platform !== WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM) return undefined;
    if (metadata.hook_event_name !== "SessionStart" || metadata.agent_id !== undefined) return undefined;
    const sessionId = metadata.session_id;
    if (!isCanonicalLowerConversationId(sessionId)) return undefined;
    const endpoint = env[CLAUDE_INBOX_SOCKET_ENV];
    if (!isValidWindowsClaudeDaemonInboxEndpoint(endpoint)) return undefined;
    const hookToken = env[CLAUDE_INBOX_TOKEN_ENV];
    if (!isValidWindowsClaudeDaemonInboxHookToken(hookToken)) return undefined;
    const candidate = Object.freeze(Object.create(candidatePrototype) as object);
    candidateState.set(candidate, Object.freeze({ sessionId, endpoint, hookToken }));
    return candidate as WindowsClaudeDaemonInboxAnnouncementCandidate;
  } catch {
    return undefined;
  }
}
