/**
 * Inert remote roster row boundary (issue #478).
 *
 * This module is a pure contract: one display-oriented projection from an
 * owner-side {@link NativeInstanceView} and one strict decoder for an
 * already-framed remote row. It performs no IO, reads no ambient configuration,
 * starts nothing, and is not imported by the extension entry point, session
 * host, sidebar, instances, or owning-host service.
 *
 * The row is deliberately narrower than `NativeInstanceView`. It carries only
 * the sidebar facts a remote client needs to "perform like local": the stable
 * row id, display title, literal owner-side workspace path, lifecycle and
 * process/input observations, generic activity, canonical native session
 * identity (never the current-file guard), both ownership and activity-intent
 * counts, a known exit code, and display-safe error text. Private owner data
 * (agent/account directories, credentials, provider/environment records,
 * prompts, transcripts, question bodies, hidden properties, and process/output
 * bytes) is never read or copied.
 *
 * Framing, protocol version, host/run/subscription identity, permissions,
 * actions, and transport authentication belong to other modules. This file
 * claims row authority only. Unknown and absent observations stay `null`:
 * they are never coerced to zero, `false`, or idle.
 *
 * One row field is owner-side presentation metadata rather than an observation:
 * the optional `rosterSlotId`, the owner's already-durable sidebar roster slot
 * for that row (#477). It is carried only when the peer negotiated the
 * roster-slot capability, it is bounded opaque text, and it is never an
 * identity, an address, or authority: the row's own `id` inside the owner's run
 * stays the only selection, input, and action target. Nothing here matches a
 * row by label, workspace path, or conversation.
 *
 * Error text is the one redaction boundary here. It is stripped of terminal
 * control sequences, locally redacted for recognizable credentials, passed
 * through the shared `redactSensitiveText` helper (whose global behavior is
 * unchanged), then bounded. Unsafe multiline, unterminated-control,
 * private-key, or overlarge diagnostics fall back to a fixed useful generic
 * message. Workspace paths, activity lines, and native session-pane content are
 * not filtered or redacted by this module.
 */

import { isRecord } from "../../record-guard";
import { redactSensitiveText } from "../../redaction";
import type { InstanceLifecycle, NativeInstanceView } from "../instances";
import { readNativeCallbackDelivery, type NativeCallbackDeliveryState } from "../native-callback-delivery-state";
import { readNativeStatusSupport, type NativeStatusSupportMap } from "../native-status";
import { isSessionBackend, type SessionBackend } from "../session-backend";
import { isSavedRowRecovery, type SavedRowRecovery } from "./peer-recover";
import { isNativeNameSelection } from "./peer-rename";
import {
  MAX_ACTIVITY_LINE_LENGTH,
  MAX_ACTIVITY_LINES,
  MAX_NATIVE_SESSION_NAME_LENGTH,
  MAX_NATIVE_SESSION_ID_BYTES,
  MAX_SESSION_SPAWN_WORKSPACE_BYTES,
  isValidNativeSessionId,
} from "../protocol";

/**
 * Display labels follow the canonical native title bound: production rows take
 * `label` from `nativeSession.name`, not the smaller legacy explicit label.
 */
export const MAX_REMOTE_LABEL_CHARS = MAX_NATIVE_SESSION_NAME_LENGTH;
export const MAX_REMOTE_LABEL_BYTES = MAX_NATIVE_SESSION_NAME_LENGTH * 4;
/** Stable row ids are opaque and bounded; they are data, never a path. */
export const MAX_REMOTE_ROW_ID_BYTES = 256;
/**
 * The owner's durable roster slot id is opaque bounded text (#477). These
 * bounds stand on their own here; the owner's own roster persistence keeps its
 * independent slot rule.
 */
export const MAX_REMOTE_ROSTER_SLOT_ID_CHARS = 128;
export const MAX_REMOTE_ROSTER_SLOT_ID_BYTES = MAX_REMOTE_ROSTER_SLOT_ID_CHARS * 4;
/** Exact owner-side workspace path bytes; oversized paths are unrepresentable. */
export const MAX_REMOTE_WORKSPACE_BYTES = MAX_SESSION_SPAWN_WORKSPACE_BYTES;
/** Generic activity follows the local status bound. */
export const MAX_REMOTE_ACTIVITY_LINES = MAX_ACTIVITY_LINES;
export const MAX_REMOTE_ACTIVITY_LINE_CHARS = MAX_ACTIVITY_LINE_LENGTH;
/** Canonical native display names follow the local protocol bound. */
export const MAX_REMOTE_NATIVE_NAME_CHARS = MAX_NATIVE_SESSION_NAME_LENGTH;
export const MAX_REMOTE_NATIVE_NAME_BYTES = MAX_NATIVE_SESSION_NAME_LENGTH * 4;
/** Raw error diagnostics larger than this are not inspected for display. */
export const MAX_REMOTE_ERROR_INPUT_BYTES = 4096;
/** Final display-safe error text bound (code points and UTF-8 bytes). */
export const MAX_REMOTE_ERROR_CHARS = 320;
export const MAX_REMOTE_ERROR_BYTES = 1024;
/** Fixed useful message used whenever diagnostic detail cannot be shown safely. */
export const REMOTE_ERROR_FALLBACK_TEXT = "Remote session failed; error details are unavailable";

/** Canonical native conversation identity that may cross the roster boundary. */
export interface RemoteNativeSession {
  readonly sessionId: string;
  /** Positive and monotonic across session changes and reporter reloads. */
  readonly epoch: number;
  /** Canonical stored name, otherwise the native first-message fallback. */
  readonly name: string;
  readonly persistence?: "saved" | "unsaved" | "unknown";
}

/**
 * Display-only roster row for one remote session. Field names match the local
 * `NativeInstanceView`/`SidebarItem` facts so a remote item can feed the same
 * renderer, minus the excluded private `agentDir`.
 */
export interface RemoteSessionMetadata {
  readonly id: string;
  /**
   * The owner's durable sidebar roster slot for this row (#477), present only
   * when the owner has one for that row AND the peer negotiated the roster-slot
   * capability. Placement metadata only: it never replaces `id` (within the
   * owner's run) as the selection, input, or action identity, and it is never
   * matched against a label, path, or conversation.
   */
  readonly rosterSlotId?: string;
  readonly label: string;
  /** Exact owner-side workspace path; never resolved, rewritten, or redacted. */
  readonly workspace: string;
  readonly lifecycle: InstanceLifecycle;
  /** True only while the owner still owns a live native process handle. */
  readonly hasLiveProcess: boolean;
  /** `null` means unknown; never rendered as `false` or idle. */
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  /** Generic top-level activity lines, unchanged from the owner observation. */
  readonly activity: readonly string[];
  readonly nativeSession: RemoteNativeSession | null;
  /** Observed OWNERSHIP counts; `null` means unknown, never zero. */
  readonly backgroundTasks: number | null;
  readonly backgroundShells: number | null;
  /** Observed ACTIVITY-INTENT counts; independent of the ownership pair. */
  readonly activeTasks: number | null;
  readonly activeShells: number | null;
  /** Present only when the owner observed a finite exit code. */
  readonly exitCode?: number;
  /** Bounded, terminal-safe, redacted diagnostic text; absent when none. */
  readonly error?: string;
  /**
   * The owner's typed backend identity for this row, present only when the owner
   * row reports one AND the peer negotiated the native capability. It is the
   * closed {@link SessionBackend} set and nothing else: a viewer never infers a
   * backend from a label, a native session, or the absence of Pi telemetry, and
   * an unknown value is a malformed row rather than a row to guess about.
   *
   * Absence means the legacy Pi row exactly as every row written before native
   * CLI hosting — it is the documented compatibility rule, not an observation
   * this boundary invented. A peer that never negotiated the capability is never
   * handed the field, so its strict decoder keeps the pre-native row shape.
   */
  readonly backend?: SessionBackend;
  /** Owner-minted UUIDv4 for the current Codex proof/visit, never a provider id. */
  readonly nativeNameSelection?: string;
  /**
   * The owner row's own declared per-category status applicability, present only
   * when the owner row reports one AND the peer negotiated the native-status
   * capability. It is a statement about the OWNER's row and its observer — never
   * inferred here from a label, a backend, or missing telemetry — and it carries no
   * observed value: each category is exactly `supported` or `unsupported`.
   *
   * Absence means the row declared nothing, which is the legacy unknown path: a
   * viewer that never negotiated the capability is never handed the field, and a
   * row without a declaration keeps rendering every unobserved category as
   * `unknown`. An unknown key or a foreign value is a malformed row, never a
   * declaration dropped into absence.
   */
  readonly statusSupport?: NativeStatusSupportMap;
  /**
   * #822: the owner row's degraded callback-delivery state, present only while
   * that row's managed-subtask callback channel is degraded AND the peer
   * negotiated the callback-health capability. It carries a fixed word and a
   * bounded count only. Absence is the legacy row and never a claim that
   * callbacks work; a malformed value is a malformed row.
   */
  readonly callbackDelivery?: NativeCallbackDeliveryState;
  /** The exact-slot action the owner confirms for this stopped or unrestored row (#922). */
  readonly recovery?: SavedRowRecovery;
}

/** Owner-side projection options for one roster row. */
export interface RemoteSessionMetadataProjectionOptions {
  /**
   * Carry the owner's durable roster slot for this row (#477). The owner sets
   * this only for a peer that negotiated the roster-slot capability; absent or
   * false keeps the legacy row shape.
   */
  readonly rosterSlotId?: boolean;
  /**
   * Carry the owner's typed backend identity for this row. The owner sets this
   * only for a peer that negotiated the native capability; absent or false keeps
   * the legacy row shape exactly. It copies what the owner row already reports —
   * it never derives a backend from anything else on the row.
   */
  readonly backend?: boolean;
  /** Carry the current selection only when the Codex rename lane was negotiated. */
  readonly nativeNameSelection?: boolean;
  /**
   * Carry the owner row's own status applicability declaration. The owner sets this
   * only for a peer that negotiated the native-status capability; absent or false
   * keeps the legacy row shape exactly. It copies what the owner row already
   * reports — it never declares a category unreportable on the owner's behalf.
   */
  readonly statusSupport?: boolean;
  /**
   * #822: carry the owner row's degraded callback-delivery state. The owner sets
   * this only for a peer that negotiated the callback-health capability; absent
   * or false keeps the legacy row shape exactly.
   */
  readonly callbackDelivery?: boolean;
  /**
   * #1060: carry that state's `paused` as it is. The owner sets this only on a
   * channel that negotiated `roster-callback-pause-v1`; without it a pause is sent
   * as `degraded` with the same count.
   */
  readonly callbackPause?: boolean;
  /** Carry the row's confirmed recovery and its bounded reason (#922). */
  readonly recovery?: boolean;
}

export type RemoteSessionMetadataErrorCode = "ROSTER_ROW_INVALID" | "ROSTER_ROW_TOO_LARGE";

const REMOTE_SESSION_METADATA_ERROR_MESSAGES: Record<RemoteSessionMetadataErrorCode, string> = {
  ROSTER_ROW_INVALID: "remote session metadata row is invalid",
  ROSTER_ROW_TOO_LARGE: "remote session metadata row exceeds a bounded field limit",
};

/**
 * Fixed-code failure for an owner row this boundary cannot represent. The
 * message never contains field values, raw diagnostics, or a stack.
 */
export class RemoteSessionMetadataError extends Error {
  readonly code: RemoteSessionMetadataErrorCode;

  constructor(code: RemoteSessionMetadataErrorCode) {
    super(REMOTE_SESSION_METADATA_ERROR_MESSAGES[code]);
    this.name = "RemoteSessionMetadataError";
    this.code = code;
  }
}

export function isRemoteSessionMetadataError(value: unknown): value is RemoteSessionMetadataError {
  return value instanceof RemoteSessionMetadataError;
}

function invalidRow(): never {
  throw new RemoteSessionMetadataError("ROSTER_ROW_INVALID");
}

function oversizedRow(): never {
  throw new RemoteSessionMetadataError("ROSTER_ROW_TOO_LARGE");
}

function codePointCount(value: string): number {
  return Array.from(value).length;
}

// C0/C1/DEL plus Unicode line/paragraph separators are not representable in
// one display cell or in a bounded identity, label, or activity line.
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LINE_BREAK_RE = /[\n\r\u000b\u000c\u0085\u2028\u2029]/;
const LIFECYCLES: ReadonlySet<string> = new Set(["starting", "alive", "exited", "error"]);

function requiredText(value: unknown, maxBytes: number, maxChars?: number): string {
  if (typeof value !== "string" || value.length === 0) invalidRow();
  if (maxChars !== undefined && codePointCount(value) > maxChars) oversizedRow();
  if (Buffer.byteLength(value, "utf8") > maxBytes) oversizedRow();
  if (UNSAFE_TEXT_RE.test(value)) invalidRow();
  return value;
}

/**
 * Workspace paths are exact owner-side data. This boundary bounds their size
 * but never resolves, normalizes, rewrites, filters, or redacts them; rendering
 * sanitizes its own cell text. A path that cannot fit the row bound is refused
 * rather than truncated into a different target.
 */
function requiredExactText(value: unknown, maxBytes: number): string {
  if (typeof value !== "string" || value.length === 0) invalidRow();
  if (Buffer.byteLength(value, "utf8") > maxBytes) oversizedRow();
  return value;
}

/** Decoder rows and nested identities accept only plain or null-prototype records. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reads only own data properties, so inherited observations are never facts. */
function ownField(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * Bounded opaque validation for the optional roster-slot metadata (#477).
 * Absent or null is honest absence; a slot is a non-empty display-safe string
 * inside the owner's slot bound. No shape is imposed beyond that: a slot id is
 * opaque, and an out-of-bound slot is refused rather than truncated into a
 * different slot.
 */
function readRosterSlotId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) invalidRow();
  if (codePointCount(value) > MAX_REMOTE_ROSTER_SLOT_ID_CHARS) oversizedRow();
  if (Buffer.byteLength(value, "utf8") > MAX_REMOTE_ROSTER_SLOT_ID_BYTES) oversizedRow();
  if (UNSAFE_TEXT_RE.test(value)) invalidRow();
  return value;
}

/**
 * The closed backend identity, or honest absence.
 *
 * Absence is the legacy Pi row. Every PRESENT value must be a member of the closed
 * {@link SessionBackend} set; nothing here normalizes, aliases, case-folds, infers,
 * or converts a foreign value into absence, so an unknown backend — including a
 * null — is a malformed row rather than a row silently re-typed or quietly
 * laundered into the legacy shape. That last point is load-bearing: the viewer
 * decides whether an owner widened the row schema without negotiating it, and a
 * decoder that dropped the key first would hide exactly that.
 */
function readBackend(value: unknown): SessionBackend | undefined {
  if (value === undefined) return undefined;
  if (!isSessionBackend(value)) invalidRow();
  return value;
}

/**
 * The row's own applicability declaration, or honest absence.
 *
 * Only a well-formed map of the closed categories and the closed two states is a
 * declaration. A `null`, a non-record, an unknown key, or a foreign value is a
 * malformed row: this boundary never launders one into absence, because a viewer
 * that silently dropped it would lose exactly the fact that its peer widened the
 * row without negotiating it. Absence is not a defect — it is the legacy row, and
 * it keeps every unobserved category `unknown` on the viewer side.
 */
function readStatusSupport(value: unknown): NativeStatusSupportMap | undefined {
  const read = readNativeStatusSupport(value);
  if (read.status === "invalid") invalidRow();
  return read.status === "declared" ? read.support : undefined;
}

/**
 * #822: the row's degraded callback-delivery state, honest absence, or a malformed row.
 * #1060: an earlier viewer refuses the whole page for any state but `degraded`, so
 * without `pause` an owner sends `paused` as `degraded` with the same count.
 */
function readCallbackDelivery(value: unknown, pause: boolean): NativeCallbackDeliveryState | undefined {
  const read = readNativeCallbackDelivery(value);
  if (read.status === "invalid") invalidRow();
  if (read.status !== "valid") return undefined;
  if (pause || read.value.state === "degraded") return read.value;
  return Object.freeze({ state: "degraded", undelivered: read.value.undelivered });
}

function readLifecycle(value: unknown): InstanceLifecycle {
  if (typeof value !== "string" || !LIFECYCLES.has(value)) invalidRow();
  return value as InstanceLifecycle;
}

function readBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalidRow();
  return value;
}

/** Observed boolean or unknown; absent and `null` are both unknown. */
function readObservation(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") invalidRow();
  return value;
}

/** Nonnegative safe integer or unknown; a cleared tracker is never zero. */
function readCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidRow();
  return value === 0 ? 0 : value; // normalize -0
}

function readExitCode(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) invalidRow();
  return value;
}

function readActivity(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalidRow();
  if (value.length > MAX_REMOTE_ACTIVITY_LINES) oversizedRow();
  return value.map((line) => {
    if (typeof line !== "string") invalidRow();
    if (codePointCount(line) > MAX_REMOTE_ACTIVITY_LINE_CHARS) oversizedRow();
    if (UNSAFE_TEXT_RE.test(line)) invalidRow();
    return line;
  });
}

/** Native current-file authority (and any other private key) never crosses. */
const NATIVE_SESSION_KEYS: ReadonlySet<string> = new Set(["sessionId", "epoch", "name", "persistence"]);

function readNativeSession(value: unknown, rejectUnknownKeys: boolean): RemoteNativeSession | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) invalidRow();
  if (rejectUnknownKeys && !isPlainRecord(value)) invalidRow();
  const record = value as Record<string, unknown>;
  if (rejectUnknownKeys && Object.keys(record).some((key) => !NATIVE_SESSION_KEYS.has(key))) invalidRow();
  const sessionId = ownField(record, "sessionId");
  if (typeof sessionId !== "string"
    || !isValidNativeSessionId(sessionId)) {
    if (typeof sessionId === "string" && Buffer.byteLength(sessionId, "utf8") > MAX_NATIVE_SESSION_ID_BYTES) {
      oversizedRow();
    }
    invalidRow();
  }
  const epoch = ownField(record, "epoch");
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1) invalidRow();
  const name = ownField(record, "name");
  if (typeof name !== "string" || name.length === 0 || name.trim() !== name) invalidRow();
  if (codePointCount(name) > MAX_REMOTE_NATIVE_NAME_CHARS
    || Buffer.byteLength(name, "utf8") > MAX_REMOTE_NATIVE_NAME_BYTES) oversizedRow();
  if (UNSAFE_TEXT_RE.test(name)) invalidRow();
  const persistence = ownField(record, "persistence");
  if (persistence !== undefined
    && persistence !== "saved" && persistence !== "unsaved" && persistence !== "unknown") invalidRow();
  return {
    sessionId,
    epoch,
    name,
    ...(persistence === undefined ? {} : { persistence }),
  };
}

// One ESC/C1 control sequence consumer. Each returns the index just past the
// sequence, or -1 when the input ends inside an unterminated sequence.
function consumeCsi(raw: string, start: number): number {
  let end = start;
  while (end < raw.length) {
    const code = raw.charCodeAt(end);
    end += 1;
    if (code >= 0x40 && code <= 0x7e) return end;
  }
  return -1;
}

function consumeControlString(raw: string, start: number): number {
  let end = start;
  while (end < raw.length) {
    const code = raw.charCodeAt(end);
    if (code === 0x07 || code === 0x9c) return end + 1;
    if (code === 0x1b && raw.charCodeAt(end + 1) === 0x5c) return end + 2;
    end += 1;
  }
  return -1;
}

function consumeEscapeFunction(raw: string, start: number): number {
  let end = start;
  while (end < raw.length) {
    const code = raw.charCodeAt(end);
    if (code >= 0x20 && code <= 0x2f) {
      end += 1;
      continue;
    }
    if (code >= 0x30 && code <= 0x7e) return end + 1;
    return -1;
  }
  return -1;
}

/**
 * Removes terminal control sequences and non-display controls. Joining the
 * remaining fragments before redaction prevents an injected control from
 * hiding a recognizable credential pattern. Tab-bearing diagnostics are
 * rejected before stripping (a space would expose value fragments, while
 * joining could hide a scheme-prefixed credential); line breaks are rejected
 * earlier so fragments cannot be joined across lines. `unterminated` fails
 * closed instead of discarding a suspicious remainder.
 */
function stripTerminalControls(raw: string): { text: string; unterminated: boolean } {
  let text = "";
  let index = 0;
  let unterminated = false;
  while (index < raw.length) {
    const code = raw.charCodeAt(index);
    const next = raw[index + 1];
    if (code === 0x1b) {
      let end: number;
      if (next === "[") {
        end = consumeCsi(raw, index + 2);
      } else if (next === "]" || next === "P" || next === "_" || next === "^" || next === "X") {
        end = consumeControlString(raw, index + 2);
      } else {
        end = consumeEscapeFunction(raw, index + 1);
      }
      if (end < 0) {
        unterminated = true;
        break;
      }
      index = end;
      continue;
    }
    if (code === 0x9b) {
      const end = consumeCsi(raw, index + 1);
      if (end < 0) {
        unterminated = true;
        break;
      }
      index = end;
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
      const end = consumeControlString(raw, index + 1);
      if (end < 0) {
        unterminated = true;
        break;
      }
      index = end;
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      index += 1;
      continue;
    }
    const char = String.fromCodePoint(raw.codePointAt(index) ?? code);
    text += char;
    index += char.length;
  }
  return { text, unterminated };
}

const PRIVATE_KEY_FRAGMENT_RE = /-----BEGIN[\s\S]{0,96}?PRIVATE KEY-----|PRIVATE KEY-----/i;
// Match sensitive key suffixes like the shared redactor. Its value delimiters
// can leave credential tails visible; ambiguous diagnostics fail closed.
const AMBIGUOUS_SECRET_ASSIGNMENT_RE = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|auth[_-]?token|token|auth(?:orization)?|bearer|password|passwd|secret|cookie)["']?\s*[:=]\s*\S*[,"'\]}]/i;

// Local, bounded recognizers for credentials that the shared generic helper
// leaves partially visible (for example an `Authorization: Basic` value or a
// cookie header with several pairs). Global redaction behavior is unchanged.
const COOKIE_HEADER_RE = /\b(Cookie|Set-Cookie)\s*:\s*[^\n]*=[^\n]*/gi;
// Authorization values may contain comma-separated credential parameters or
// schemes this boundary does not enumerate; consume the remaining bounded
// single-line header value rather than only its first component.
const AUTHORIZATION_HEADER_RE = /\b(Authorization\s*:\s*)[^\r\n]*/gi;
const AUTH_CREDENTIAL_RE = /\b(?:Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi;

/** Redacts recognizable error-text credentials; never claimed as exhaustive. */
function redactRecognizableErrorSecrets(text: string): string {
  let redacted = text.replace(COOKIE_HEADER_RE, "$1: [REDACTED]");
  redacted = redacted.replace(AUTHORIZATION_HEADER_RE, "$1[REDACTED]");
  redacted = redacted.replace(AUTH_CREDENTIAL_RE, "[REDACTED]");
  redacted = redacted.replace(URL_USERINFO_RE, "$1[REDACTED]@");
  return redactSensitiveText(redacted);
}

/** Truncates to the error bound without emitting a partial generated marker. */
function boundErrorText(value: string): string {
  let text = "";
  let chars = 0;
  let bytes = 0;
  let truncated = false;
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (chars >= MAX_REMOTE_ERROR_CHARS || bytes + size > MAX_REMOTE_ERROR_BYTES) {
      truncated = true;
      break;
    }
    text += char;
    chars += 1;
    bytes += size;
  }
  if (!truncated) return text;
  const markerStart = text.lastIndexOf("[");
  if (markerStart !== -1
    && text.length - markerStart < "[REDACTED]".length
    && "[REDACTED]".startsWith(text.slice(markerStart))) {
    return text.slice(0, markerStart).trimEnd();
  }
  return text;
}

/**
 * Produces bounded, display-safe error text. Redaction runs after control
 * stripping (so splitting a credential with controls cannot unmask it) and
 * before truncation (so a secret straddling the output bound is already
 * replaced). Uninspectable or unsafe detail fails closed to a fixed message.
 */
function displaySafeErrorText(raw: string): string {
  if (raw.trim().length === 0) return REMOTE_ERROR_FALLBACK_TEXT;
  if (LINE_BREAK_RE.test(raw)) return REMOTE_ERROR_FALLBACK_TEXT;
  // A tab inside a credential key or value would otherwise survive as an
  // unrecognized fragment under any whitespace normalization; fail closed.
  if (raw.includes("\t")) return REMOTE_ERROR_FALLBACK_TEXT;
  if (PRIVATE_KEY_FRAGMENT_RE.test(raw)) return REMOTE_ERROR_FALLBACK_TEXT;
  if (Buffer.byteLength(raw, "utf8") > MAX_REMOTE_ERROR_INPUT_BYTES) return REMOTE_ERROR_FALLBACK_TEXT;
  const stripped = stripTerminalControls(raw);
  if (stripped.unterminated) return REMOTE_ERROR_FALLBACK_TEXT;
  // Control stripping can reconstruct a private-key header that was split by
  // an injected control; detect it again before the shared redactor runs.
  if (PRIVATE_KEY_FRAGMENT_RE.test(stripped.text)) return REMOTE_ERROR_FALLBACK_TEXT;
  if (AMBIGUOUS_SECRET_ASSIGNMENT_RE.test(stripped.text)) return REMOTE_ERROR_FALLBACK_TEXT;
  let redacted: string;
  try {
    redacted = redactRecognizableErrorSecrets(stripped.text);
  } catch {
    return REMOTE_ERROR_FALLBACK_TEXT;
  }
  if (redacted.replace(/\[REDACTED\]/g, "").trim().length === 0) return REMOTE_ERROR_FALLBACK_TEXT;
  const bounded = boundErrorText(redacted).trim();
  return bounded.length === 0 ? REMOTE_ERROR_FALLBACK_TEXT : bounded;
}

function readError(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalidRow();
  return displaySafeErrorText(value);
}

/** Present only as one of the two fixed actions; any other present value is malformed. */
function readRecovery(record: Record<string, unknown>): SavedRowRecovery | undefined {
  const value = ownField(record, "recovery");
  if (value === undefined && !Object.prototype.hasOwnProperty.call(record, "recovery")) return undefined;
  if (!isSavedRowRecovery(value)) invalidRow();
  return value;
}

const ALLOWED_ROW_KEYS: ReadonlySet<string> = new Set([
  "id",
  "rosterSlotId",
  "label",
  "backend",
  "nativeNameSelection",
  "workspace",
  "lifecycle",
  "hasLiveProcess",
  "busy",
  "pendingInput",
  "inputSurface",
  "activity",
  "nativeSession",
  "backgroundTasks",
  "backgroundShells",
  "activeTasks",
  "activeShells",
  "statusSupport",
  "callbackDelivery",
  "recovery",
  "exitCode",
  "error",
]);

const REQUIRED_ROW_KEYS: readonly string[] = [
  "id",
  "label",
  "workspace",
  "lifecycle",
  "hasLiveProcess",
  "inputSurface",
];

/**
 * Reads the allowlisted fields from a row-shaped record. Additional owner
 * fields are ignored here (the projection deliberately accepts the full local
 * view); {@link parseRemoteSessionMetadata} additionally rejects them.
 *
 * `allowRosterSlotId` decides only whether the optional owner roster slot may
 * be carried (#477). A projection that was not given the capability emits the
 * legacy row shape; the strict decoder accepts the field so a negotiated
 * transfer round-trips.
 */
function buildRow(
  row: object,
  rejectUnknownNativeKeys: boolean,
  carry: {
    readonly rosterSlotId: boolean;
    readonly backend: boolean;
    readonly nativeNameSelection: boolean;
    readonly statusSupport: boolean;
    readonly callbackDelivery: boolean;
    readonly callbackPause: boolean;
    readonly recovery: boolean;
  },
): RemoteSessionMetadata {
  const record = row as Record<string, unknown>;
  const exitCode = readExitCode(ownField(record, "exitCode"));
  const error = readError(ownField(record, "error"));
  const rosterSlotId = carry.rosterSlotId ? readRosterSlotId(ownField(record, "rosterSlotId")) : undefined;
  const backend = carry.backend ? readBackend(ownField(record, "backend")) : undefined;
  // Projection never copies a token on a non-Codex owner row. The decoder must
  // reject that combination rather than silently accepting a malformed peer row.
  const nativeNameSelection = carry.nativeNameSelection && (backend === "codex" || rejectUnknownNativeKeys)
    ? ownField(record, "nativeNameSelection") : undefined;
  if (nativeNameSelection !== undefined
    && (backend !== "codex" || !isNativeNameSelection(nativeNameSelection))) invalidRow();
  const statusSupport = carry.statusSupport ? readStatusSupport(ownField(record, "statusSupport")) : undefined;
  const callbackDelivery = carry.callbackDelivery ? readCallbackDelivery(ownField(record, "callbackDelivery"), carry.callbackPause) : undefined;
  const recovery = carry.recovery ? readRecovery(record) : undefined;
  // Owner side only: the bounded reason a recovery did not complete is shown
  // where the row already shows text. The strict decoder rejects the private key.
  const recoveryReason = carry.recovery && !rejectUnknownNativeKeys ? ownField(record, "recoveryReason") : undefined;
  return {
    id: requiredText(ownField(record, "id"), MAX_REMOTE_ROW_ID_BYTES),
    ...(rosterSlotId === undefined ? {} : { rosterSlotId }),
    label: requiredText(ownField(record, "label"), MAX_REMOTE_LABEL_BYTES, MAX_REMOTE_LABEL_CHARS),
    ...(backend === undefined ? {} : { backend }),
    ...(nativeNameSelection === undefined ? {} : { nativeNameSelection }),
    workspace: requiredExactText(ownField(record, "workspace"), MAX_REMOTE_WORKSPACE_BYTES),
    lifecycle: readLifecycle(ownField(record, "lifecycle")),
    hasLiveProcess: readBoolean(ownField(record, "hasLiveProcess")),
    busy: readObservation(ownField(record, "busy")),
    pendingInput: readObservation(ownField(record, "pendingInput")),
    inputSurface: readBoolean(ownField(record, "inputSurface")),
    // Bounded here, so a reason can never make this owner's whole roster unrepresentable.
    activity: readActivity(typeof recoveryReason === "string"
      ? [[...recoveryReason].slice(0, MAX_REMOTE_ACTIVITY_LINE_CHARS).join("")] : ownField(record, "activity")),
    nativeSession: readNativeSession(ownField(record, "nativeSession"), rejectUnknownNativeKeys),
    backgroundTasks: readCount(ownField(record, "backgroundTasks")),
    backgroundShells: readCount(ownField(record, "backgroundShells")),
    activeTasks: readCount(ownField(record, "activeTasks")),
    activeShells: readCount(ownField(record, "activeShells")),
    ...(statusSupport === undefined ? {} : { statusSupport }),
    ...(callbackDelivery === undefined ? {} : { callbackDelivery }),
    ...(recovery === undefined ? {} : { recovery }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * Owner-side projection: copies only the approved local-equivalent sidebar
 * facts. The private native current file, `agentDir`, restart binding, and any
 * hidden/extra properties are never spread. Malformed or oversized owner rows
 * throw a fixed-code error rather than being silently truncated into a
 * different identity, workspace, or target.
 *
 * The owner's roster slot is carried only when the caller says the peer
 * negotiated it. An unrequested projection is exactly the pre-#477 row, so a
 * peer that never acknowledged the capability can never be handed an unknown
 * field by this boundary. The typed backend identity is carried the same way and
 * only ever copies what the owner row itself reports.
 */
export function toRemoteSessionMetadata(
  view: NativeInstanceView & { readonly nativeNameSelection?: string },
  options?: RemoteSessionMetadataProjectionOptions,
): RemoteSessionMetadata {
  try {
    return buildRow(view, false, {
      rosterSlotId: options?.rosterSlotId === true,
      backend: options?.backend === true,
      nativeNameSelection: options?.nativeNameSelection === true && options?.backend === true,
      statusSupport: options?.statusSupport === true,
      callbackDelivery: options?.callbackDelivery === true,
      callbackPause: options?.callbackPause === true,
      recovery: options?.recovery === true,
    });
  } catch (error) {
    if (error instanceof RemoteSessionMetadataError) throw error;
    // A hostile/odd property read must not leak raw exception detail.
    throw new RemoteSessionMetadataError("ROSTER_ROW_INVALID");
  }
}

/**
 * Strict decoder for an already-framed remote row. Unknown top-level or nested
 * native-session keys (including `currentFile`) are rejected so private owner
 * fields cannot ride along. Every invalid shape returns `null`; raw values and
 * exception details are never returned or logged. Optional/absent observations
 * decode as unknown (`null`) or empty activity, never as fabricated values.
 */
export function parseRemoteSessionMetadata(value: unknown): RemoteSessionMetadata | null {
  try {
    if (!isPlainRecord(value)) return null;
    const record = value;
    const keys = Object.keys(record);
    if (keys.some((key) => !ALLOWED_ROW_KEYS.has(key))) return null;
    for (const key of REQUIRED_ROW_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) return null;
    }
    // The strict decoder accepts the optional native fields so a negotiated
    // transfer round-trips; an un-negotiated owner never emits them, and an
    // unknown backend value is still a malformed row rather than a guess.
    return buildRow(record, true, {
      rosterSlotId: true, backend: true, nativeNameSelection: true, statusSupport: true, callbackDelivery: true, callbackPause: true,
      recovery: true,
    });
  } catch {
    return null;
  }
}
