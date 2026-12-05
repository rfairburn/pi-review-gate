/**
 * Exact native Claude "continued-in" evidence reader (issue #911).
 *
 * When a persisted Claude Code conversation is continued from the Agents view
 * (plain Left on Claude Code 2.1.334 Linux), the provider starts a successor
 * conversation and then appends exactly one record to the ORIGINAL
 * conversation's own JSONL transcript:
 *
 *   {"type":"continued-in","timestamp":"<ISO>","sessionId":"<original>","continuedInSessionId":"<successor>"}
 *
 * The parent manager separately authenticates the successor's
 * `SessionStart(source=fork)` and matches it to the current launch and
 * workspace. This module only CONFIRMS that pair from the one source transcript
 * path the caller already bound to the original conversation. It answers one
 * question — "is the newest continuation recorded in this exact transcript the
 * exact pair I expect, written no earlier than my floor?" — and nothing else.
 *
 * Boundaries (fail closed):
 * - POSIX: exactly one file is opened, exactly once: no-follow and NON-BLOCKING, so
 *   a FIFO or device at the exact name cannot stall the open. The type
 *   (regular file) and the optional `expectIdentity` are checked on that same
 *   handle, and the bounded tail is read through it, so no second open or
 *   replacement window exists. No directory listing, no sibling transcript, no
 *   watcher, no retry, no process, no write, no log.
 * - The read reuses the shared reader's window bound
 *   ({@link MAX_NATIVE_JSONL_WINDOW_BYTES}) and its framing rules: the byte
 *   before the window is verified as a separator or the cut first segment is
 *   dropped, and records are decoded fatally.
 * - The path must be absolute and its basename must be exactly
 *   `${fromSessionId}.jsonl`; both ids must be distinct exact native UUIDs.
 * - Only the NEWEST continuation-typed record in the bounded tail decides. A
 *   newer continuation that is not the exact expected pair (foreign successor,
 *   foreign original, malformed shape, stale or future timestamp) is never
 *   searched past: the answer is false.
 * - Ordinary well-formed JSONL records that are not continuations are skipped
 *   and never outrank the continuation record. A complete line that is not
 *   JSON at all is not ordinary provider output, so one newer than any match
 *   fails the read closed instead of being guessed at.
 * - A trailing partial record (an append still in flight) may itself be a
 *   newer continuation, so it also answers false; the caller re-reads later.
 * - Every complete line in the bounded window is admitted (no per-record cap
 *   below the window size), so a large newer continuation can never be
 *   silently dropped and let an older pair through.
 * - A possible continuation (any decoded top-level `type` value is
 *   `continued-in`) whose top-level object repeats a property name is
 *   ambiguous (`JSON.parse` would silently keep the last value), so one newer
 *   than any match fails the read closed. Ordinary records with duplicate
 *   keys stay ordinary and never outrank a match.
 * - Any read failure, truncation, identity change, or invalid UTF-8 is false.
 *
 * Native Windows (separate slice): Node cannot prove no-follow on Windows, so
 * there the same question is answered from a window read by the exact native
 * handle reader (./native-windows-claude-transcript-reader): every ancestor is
 * held non-reparse without delete sharing, the exact leaf is positively an
 * ordinary single-link NTFS/ReFS disk file whose handle-reported path is exactly
 * the requested path, held with read-only sharing (refused while any writer
 * holds it, and unwritable while read), and the bounded tail, its boundary
 * byte, and the 128-bit identity and unchanged size/last-write rechecks all
 * come from that one handle. The framing rules and
 * the record decision below are unchanged. Node's numeric `dev`/`ino` cannot be
 * mapped exactly onto that handle's identity, so a numeric `expectIdentity` is
 * refused there; the Windows fence is `expectWindowsIdentity`, taken from a held
 * handle by {@link proveClaudeTranscriptWindowsIdentity}. No trusted System32
 * Windows PowerShell 5.1 or helper environment means no proof: false.
 *
 * Privacy: record text never leaves this function; only a boolean returns.
 */

import { basename, isAbsolute } from "node:path";

import { isNativeConversationId } from "./native-conversation";
import { MAX_NATIVE_JSONL_WINDOW_BYTES, readNativeJsonlTail, type NativeJsonlFileIdentity } from "./native-jsonl-tail";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "./native-windows-claude-host-composition";
import {
  createWindowsClaudeTranscriptReader,
  windowsClaudeTranscriptRecords,
  type WindowsClaudeTranscriptIdentity,
  type WindowsClaudeTranscriptReader,
} from "./native-windows-claude-transcript-reader";

export type { WindowsClaudeTranscriptIdentity } from "./native-windows-claude-transcript-reader";

/** The provider's record type for an Agents-view continuation. */
export const CLAUDE_CONTINUED_IN_RECORD_TYPE = "continued-in";

export interface ClaudeConversationContinuationQuery {
  /** Absolute path of the ORIGINAL conversation's own transcript. */
  readonly transcriptPath: string;
  /** Original conversation UUID; the transcript basename must be `${fromSessionId}.jsonl`. */
  readonly fromSessionId: string;
  /** Expected successor (fork) conversation UUID. */
  readonly toSessionId: string;
  /** Wall-clock epoch milliseconds floor (launch or current binding time). */
  readonly notBeforeMs: number;
  /**
   * POSIX: when supplied, the opened file must still be this exact file.
   * Refused on native Windows, where it cannot be mapped exactly.
   */
  readonly expectIdentity?: NativeJsonlFileIdentity;
  /**
   * Native Windows: when supplied, the proved handle must still be this exact
   * file (from {@link proveClaudeTranscriptWindowsIdentity}). Refused elsewhere.
   */
  readonly expectWindowsIdentity?: WindowsClaudeTranscriptIdentity;
  /**
   * Wall-clock epoch milliseconds "now" used to refuse future timestamps.
   * Defaults to `Date.now()` at the time the window was read; tests inject it.
   */
  readonly nowMs?: number;
}

const CONTINUED_IN_KEYS: readonly string[] = ["continuedInSessionId", "sessionId", "timestamp", "type"];

/** Strict UTC ISO 8601 form the provider writes (`Date#toISOString`-shaped). */
// Millisecond precision at most: `Date.parse` would silently truncate finer
// digits and could round a future instant down past the clock comparison.
const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** Parse one strict UTC timestamp to epoch ms, or null when it is not one real instant. */
function parseStrictUtcTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // Refuse calendar overflow (for example February 30) that a lenient parser
  // might roll forward into a different real instant.
  if (new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return ms;
}

function isFiniteEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const JSON_WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

function skipJsonWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && JSON_WHITESPACE.has(text[i] as string)) i += 1;
  return i;
}

/** Index just past the string literal opening at `index` (text is valid JSON). */
function skipJsonString(text: string, index: number): number {
  let i = index + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") i += 2;
    else if (c === "\"") return i + 1;
    else i += 1;
  }
  return -1;
}

/** Index just past the value starting at `index` (text is valid JSON). */
function skipJsonValue(text: string, index: number): number {
  let i = skipJsonWhitespace(text, index);
  const first = text[i];
  if (first === "\"") return skipJsonString(text, i);
  if (first === "{" || first === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "\"") {
        i = skipJsonString(text, i);
        if (i < 0) return -1;
        continue;
      }
      if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return -1;
  }
  while (i < text.length && !JSON_WHITESPACE.has(text[i] as string) && text[i] !== "," && text[i] !== "}" && text[i] !== "]") i += 1;
  return i;
}

/**
 * True when an object with any top-level `continued-in` type value repeats a
 * top-level key, or when the structure cannot be walked. Keys and type values
 * are escape-decoded; ordinary objects with duplicate keys return false.
 */
function hasAmbiguousContinuationKeys(text: string): boolean {
  let i = skipJsonWhitespace(text, 0);
  if (text[i] !== "{") return false;
  i = skipJsonWhitespace(text, i + 1);
  if (text[i] === "}") return false;
  const seen = new Set<string>();
  let duplicate = false;
  let continuation = false;
  for (;;) {
    if (text[i] !== "\"") return true;
    const end = skipJsonString(text, i);
    if (end < 0) return true;
    const key: unknown = JSON.parse(text.slice(i, end));
    if (typeof key !== "string") return true;
    if (seen.has(key)) duplicate = true;
    seen.add(key);
    i = skipJsonWhitespace(text, end);
    if (text[i] !== ":") return true;
    const start = skipJsonWhitespace(text, i + 1);
    i = skipJsonValue(text, start);
    if (i < 0) return true;
    if (key === "type" && text[start] === "\""
      && JSON.parse(text.slice(start, i)) === CLAUDE_CONTINUED_IN_RECORD_TYPE) {
      continuation = true;
    }
    i = skipJsonWhitespace(text, i);
    if (text[i] === "}") return duplicate && continuation;
    if (text[i] !== ",") return true;
    i = skipJsonWhitespace(text, i + 1);
  }
}

/**
 * ONE no-follow, NON-BLOCKING open of the exact path, with the regular-file
 * and optional identity checks on that handle, then one bounded read of the
 * tail window through the same handle. Returns the complete records of the
 * window in file order, or null for any failure, mismatch, truncation,
 * invalid UTF-8, or trailing partial record (an append still in flight).
 */
async function readBoundedTranscriptTail(
  path: string,
  expectIdentity: NativeJsonlFileIdentity | undefined,
): Promise<readonly string[] | null> {
  const window = await readNativeJsonlTail({ path, from: 0, maxLineBytes: MAX_NATIVE_JSONL_WINDOW_BYTES,
    ...(expectIdentity === undefined ? {} : { expectIdentity }) });
  return window.ok && !window.trailingPartial && window.oversizedLines === 0 ? window.records : null;
}

type RecordClass =
  | { readonly kind: "ordinary" }
  | { readonly kind: "unparseable" }
  | { readonly kind: "continuation"; readonly record: Readonly<Record<string, unknown>> };

function classify(text: string): RecordClass {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unparseable" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "ordinary" };
  // Duplicate names were already collapsed by JSON.parse: refuse to guess.
  if (hasAmbiguousContinuationKeys(text)) return { kind: "unparseable" };
  const record = value as Readonly<Record<string, unknown>>;
  if (record.type !== CLAUDE_CONTINUED_IN_RECORD_TYPE) return { kind: "ordinary" };
  return { kind: "continuation", record };
}

/** Optional seams; production omits them. */
export interface ClaudeConversationContinuationDependencies {
  /**
   * Native Windows only: the exact handle reader. Default: the reader over the
   * trusted System32 Windows PowerShell 5.1 and the allowlisted helper
   * environment, resolved per call; none resolvable means false.
   */
  readonly windowsReader?: WindowsClaudeTranscriptReader;
}

/** The production Windows reader for this call, or undefined when no proof is possible. */
function hostWindowsTranscriptReader(): WindowsClaudeTranscriptReader | undefined {
  const powershellPath = resolveWindowsClaudePowerShell();
  if (powershellPath === undefined) return undefined;
  try {
    return createWindowsClaudeTranscriptReader({
      powershellPath,
      helperEnvironment: () => buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE),
    });
  } catch {
    return undefined;
  }
}

/** The exact transcript path named for `fromSessionId`, or null. */
function admittedTranscriptPath(transcriptPath: unknown, fromSessionId: unknown): string | null {
  if (!isNativeConversationId(fromSessionId)) return null;
  if (typeof transcriptPath !== "string" || !isAbsolute(transcriptPath)) return null;
  const expectedName = `${fromSessionId}.jsonl`;
  if (!transcriptPath.endsWith(expectedName) || basename(transcriptPath) !== expectedName) return null;
  return transcriptPath;
}

/**
 * Native Windows: the bounded tail records read by the exact proved handle, or
 * null. The reader returns nothing unless every handle proof held for the
 * handle that read the bytes.
 */
async function readWindowsTranscriptTail(
  path: string,
  expectWindowsIdentity: WindowsClaudeTranscriptIdentity | undefined,
  reader: WindowsClaudeTranscriptReader | undefined,
): Promise<readonly string[] | null> {
  if (reader === undefined) return null;
  const result = await reader.read({ path, mode: "read", maxWindowBytes: MAX_NATIVE_JSONL_WINDOW_BYTES,
    ...(expectWindowsIdentity === undefined ? {} : { expectIdentity: expectWindowsIdentity }) });
  if (result === null || result.mode !== "read") return null;
  return windowsClaudeTranscriptRecords(result.window);
}

/**
 * Native Windows binding-time identity of the exact transcript, taken from a
 * held, fully proved handle (the same path proofs as the read; no content is
 * read), or undefined. Undefined on every other platform, where the caller's
 * existing numeric identity applies unchanged.
 */
export async function proveClaudeTranscriptWindowsIdentity(
  query: { readonly transcriptPath: string; readonly fromSessionId: string },
  dependencies: ClaudeConversationContinuationDependencies = {},
): Promise<WindowsClaudeTranscriptIdentity | undefined> {
  try {
    if (process.platform !== "win32") return undefined;
    const path = admittedTranscriptPath(query.transcriptPath, query.fromSessionId);
    if (path === null) return undefined;
    const reader = dependencies.windowsReader ?? hostWindowsTranscriptReader();
    if (reader === undefined) return undefined;
    const result = await reader.read({ path, mode: "identity" });
    return result !== null && result.mode === "identity" ? result.identity : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the original conversation's transcript and confirm that its newest
 * continuation record names exactly `fromSessionId` -> `toSessionId` with a
 * timestamp in `[notBeforeMs, now]`. Every other outcome is `false`.
 */
export async function readClaudeConversationContinuation(
  query: ClaudeConversationContinuationQuery,
  dependencies: ClaudeConversationContinuationDependencies = {},
): Promise<boolean> {
  try {
    const { transcriptPath, fromSessionId, toSessionId, notBeforeMs, expectIdentity, expectWindowsIdentity, nowMs } = query;
    if (!isNativeConversationId(fromSessionId) || !isNativeConversationId(toSessionId)) return false;
    if (fromSessionId.toLowerCase() === toSessionId.toLowerCase()) return false;
    if (!isFiniteEpochMs(notBeforeMs)) return false;
    if (nowMs !== undefined && !isFiniteEpochMs(nowMs)) return false;
    if (admittedTranscriptPath(transcriptPath, fromSessionId) === null) return false;

    let records: readonly string[] | null;
    if (process.platform === "win32") {
      // A numeric identity cannot be mapped exactly onto the handle's identity.
      if (expectIdentity !== undefined) return false;
      records = await readWindowsTranscriptTail(transcriptPath, expectWindowsIdentity,
        dependencies.windowsReader ?? hostWindowsTranscriptReader());
    } else {
      if (expectWindowsIdentity !== undefined) return false;
      records = await readBoundedTranscriptTail(transcriptPath, expectIdentity);
    }
    if (records === null) return false;
    const now = nowMs ?? Date.now();

    for (let index = records.length - 1; index >= 0; index -= 1) {
      const text = records[index];
      if (text === undefined) return false;
      const classified = classify(text);
      if (classified.kind === "ordinary") continue;
      if (classified.kind === "unparseable") return false;
      // The newest continuation decides; it is never searched past.
      const { record } = classified;
      const keys = Object.keys(record).sort();
      if (keys.length !== CONTINUED_IN_KEYS.length) return false;
      for (let k = 0; k < keys.length; k += 1) if (keys[k] !== CONTINUED_IN_KEYS[k]) return false;
      if (record.sessionId !== fromSessionId) return false;
      if (record.continuedInSessionId !== toSessionId) return false;
      const timestampMs = parseStrictUtcTimestamp(record.timestamp);
      if (timestampMs === null) return false;
      return timestampMs >= notBeforeMs && timestampMs <= now;
    }
    return false;
  } catch {
    return false;
  }
}
