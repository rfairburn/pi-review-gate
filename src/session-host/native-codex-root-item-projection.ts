/**
 * #796: the bounded projection of the relay's private root-item capture edge.
 *
 * Every function here is a pure read of an already-decoded provider message: it
 * bounds, clips, and redacts one root item's identity, payload, or stop-hook
 * notice. The relay (`native-codex-tui-relay.ts`) keeps the sockets, bearer,
 * metadata tap, correlation, and every decision about which notice to emit. It
 * re-exports this module's public names, so consumers import them from there.
 * This module never imports the relay.
 */

import {
  CODEX_SPECIAL_ITEM_TYPES,
  CODEX_ROOT_ITEM_IDENTITY_MAX_NAME_CHARS,
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  MAX_OBSERVED_CONTENT_CHARS,
  OMITTED_DIFF_EVIDENCE,
  clipMiddle,
  codexRootItemIdentity,
  omitEvidenceMedia,
  retainedPositions,
  type CodexRootItemIdentity,
} from "../evidence";
import { commandEvidenceText } from "../command-evidence";
import { projectCodexSpecialItem } from "../execution/adapters/codex-app-server";
import type { ExecutorToolObservation } from "../execution/types";
import { isRecord } from "../record-guard";
import { redactSensitiveText, redactSensitiveValue } from "../redaction";
import { redactSessionSpawnToolInput, SESSION_SPAWN_WITHHELD_CLONE } from "./spawn-evidence";

/** Provider ids are short; a longer one is not projected. */
export const NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS = 256;

/* Bounds for the private root-item capture edge. Like the metadata budget, they
 * cap only what the tap READS: none is a transport cap and none limits what is
 * forwarded. */

/** Command text and aggregated output. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS = 16 * 1024;
/** Names, paths, and queries: server, tool, status, file path, search query. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_NAME_CHARS = CODEX_ROOT_ITEM_IDENTITY_MAX_NAME_CHARS;
/** Page references inside a web-search action. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_URL_CHARS = 2_048;
/** File-change entries retained from one item. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_PATHS = 64;
/** Nested depth, entries, and string length of one retained JSON value. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_DEPTH = 3;
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES = 16;
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS = 1_024;
/** Pretty-encoded JSON detail headroom below the shared projector's limits. */
export const NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_JSON_DETAIL_CHARS = 12 * 1_024;

/** Opaque provider ids: bounded, printable, no control characters. */
export function readBoundedId(value: unknown): string | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value;
  } else {
    return null;
  }
  if (text.length === 0 || text.length > NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS) return null;
  if (/[\u0000-\u001F\u007F]/.test(text)) return null;
  return text;
}

/* ------------------------------------------------- private root-item capture */

/**
 * The provider item types that may reach the private capture edge. Safe payload
 * fields are read here for the first five only. The rest are collaboration,
 * image, and sleep calls (#1222): this edge selects none of their fields itself,
 * and the shared executor projection decides what is safe to keep (#1260). Every
 * other item type (`agentMessage`, `reasoning`, `plan`,
 * `todoList`, `userMessage`, `approvalRequest`, `error`, `subAgentActivity`) is
 * not in this vocabulary, so a child's or the operator's own conversation data
 * is never read here.
 */
const CAPTURED_ITEM_TYPES: ReadonlySet<NativeCodexTuiRelayRootItemType> = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  ...CODEX_SPECIAL_ITEM_TYPES,
]);

const SPECIAL_ITEM_TYPES: ReadonlySet<NativeCodexTuiRelayRootItemType> = new Set(CODEX_SPECIAL_ITEM_TYPES);

/** True for a tool item read through `readSpecial()`, never through `readPayload()`. */
export function isNativeCodexIdentityOnlyItem(itemType: NativeCodexTuiRelayRootItemType): boolean {
  return SPECIAL_ITEM_TYPES.has(itemType);
}

/** Codex rust-v0.171.0 preserves `unifiedExecStartup` for model `exec_command`. */
const AGENT_ITEM_SOURCES: ReadonlySet<string> = new Set(["agent", "unifiedExecStartup"]);
/** The operator's shell and interactions without proved agent origin stay excluded. */
const FOREIGN_ITEM_SOURCES: ReadonlySet<string> = new Set(["userShell", "unifiedExecInteraction"]);

/** The one hook event that bounds a turn's capture. Any other event is ignored. */
const STOP_HOOK_EVENT_NAME = "stop";

/** The closed `source` verdict for one captured item. */
export type NativeCodexTuiRelayItemSourceScope =
  /** The provider named this item as the agent's own tool work. */
  | "agent"
  /**
   * The item carried no `source` at all. The pinned provider schema always
   * carries one, so this is an unrecognized shape rather than a proved agent
   * origin; the exact root-thread and root-turn fence, not this field, is what
   * limits the scope, and the consumer is told the origin is unproven.
   */
  | "unspecified";

/** A JSON value retained by the capture, after bounding. */
export type NativeCodexTuiRelayJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly NativeCodexTuiRelayJsonValue[]
  | { readonly [key: string]: NativeCodexTuiRelayJsonValue };

/**
 * A retained JSON value, where `undefined` means this tap could not read the
 * entry within its bounds. The item's `truncated` flag always says when that
 * happened, so an omitted entry is a disclosure and never a silent loss.
 */
export type NativeCodexTuiRelayBoundedValue = NativeCodexTuiRelayJsonValue | undefined;

export type NativeCodexTuiRelayRootItemType =
  | "commandExecution"
  | "fileChange"
  | "mcpToolCall"
  | "dynamicToolCall"
  | "webSearch"
  | typeof CODEX_SPECIAL_ITEM_TYPES[number];

/**
 * The identity half of one provider tool item, read BEFORE any payload field.
 *
 * The private edge is deliberately split in two: the envelope names what this
 * item IS (thread, turn, exact item id, closed item type, phase, and the
 * provider's own origin tag), and nothing else. Nothing here required reading a
 * command, an output, a diff, or a nested tool payload, so a child-thread or
 * otherwise out-of-scope item can be rejected on identity alone.
 */
export interface NativeCodexTuiRelayRootItemEnvelope {
  readonly phase: "started" | "completed";
  readonly itemType: NativeCodexTuiRelayRootItemType;
  /** The provider's exact item id: the only pairing key between the phases. */
  readonly itemId: string;
  /** The envelope's exact thread id. Required by the pinned schema. */
  readonly threadId: string;
  /** The envelope's exact turn id. Required by the pinned schema. */
  readonly turnId: string;
  readonly sourceScope: NativeCodexTuiRelayItemSourceScope;
  /**
   * Set only while exactly ONE eligible native `turn/start` for this thread is
   * still unanswered. Naming the candidate or root thread is NOT enough to hold
   * an item: without this token the item belongs to no outstanding turn-start
   * window, so there is nothing it could be provisional FOR.
   *
   * A private correlation token, never a provider field: it exists only on this
   * edge, is never sent anywhere, and is settled by a matching
   * `turn-start-resolution` notice carrying the same token.
   */
  readonly pendingTurnStartToken?: number;
}

/**
 * One bounded structured read of a provider tool item's payload at one phase.
 * Each variant carries only that type's safe fields; no variant carries a raw
 * frame, a cwd, a process id, a plugin path, or any field outside this closed
 * shape. Only a completed file change carries its provider diff. `truncated` is true when any field was clipped, omitted, or
 * unreadable, so a partial read is a disclosure and never a silent loss.
 */
export type NativeCodexTuiRelayRootItemPayload =
  | {
      readonly itemType: "commandExecution";
      readonly truncated: boolean;
      /** The command is a display excerpt and must not supply write identities. */
      readonly inputClipped?: boolean;
      readonly command: string | null;
      readonly status: string | null;
      readonly exitCode: number | null;
      readonly output: string | null;
    }
  | {
      readonly itemType: "fileChange";
      readonly truncated: boolean;
      readonly status: string | null;
      readonly changes: readonly NativeCodexTuiRelayFileChange[];
    }
  | {
      readonly itemType: "mcpToolCall";
      readonly truncated: boolean;
      /** Argument excerpts are display-only and cannot supply write identities. */
      readonly inputClipped?: boolean;
      readonly server: string | null;
      readonly tool: string | null;
      readonly status: string | null;
      readonly arguments: NativeCodexTuiRelayBoundedValue;
      /** A bounded, redacted display projection of the provider's structured result. */
      readonly structuredContent?: NativeCodexTuiRelayBoundedValue;
      /**
       * CLOSED projection, not a JSON copy: only the text members this host
       * models survive, and `omitted` counts everything that did not. `_meta`
       * is arbitrary JSON and is never read; `structuredContent` has its own
       * bounded projection above rather than a compatibility mirror.
       */
      readonly result: NativeCodexTuiRelayOpaqueContent | null;
      readonly error: { readonly message: string | null } | null;
    }
  | {
      readonly itemType: "dynamicToolCall";
      readonly truncated: boolean;
      /** Argument excerpts are display-only and cannot supply write identities. */
      readonly inputClipped?: boolean;
      readonly namespace: string | null;
      readonly tool: string | null;
      readonly status: string | null;
      readonly success: boolean | null;
      readonly arguments: NativeCodexTuiRelayBoundedValue;
      /** CLOSED projection of `contentItems`, same rule as an MCP result. */
      readonly contentItems: NativeCodexTuiRelayOpaqueContent | null;
    }
  | {
      readonly itemType: "webSearch";
      readonly truncated: boolean;
      readonly query: string | null;
      /** CLOSED projection of the provider's closed `WebSearchAction` union. */
      readonly action: NativeCodexTuiRelayWebSearchAction | null;
    };

/** One file of a completed or proposed file change, or an explicit omitted
 * range. A range has no path or diff and is never a filesystem identity. */
export type NativeCodexTuiRelayFileChange = string | {
  readonly path: string;
  readonly kind: string | null;
  /**
   * The provider's own `diff` text, read at completion only. For an `update` it
   * is a unified diff; for an `add` or `delete` it is that file's whole content.
   * Absent before completion. Readable values are media-omitted and redacted
   * in full, then clipped once with an explicit omitted range when the shared
   * item budget requires it.
   */
  readonly diff?: string;
};

function fileChangeField(kind: string | null): "diff" | "newContent" | "oldContent" | undefined {
  return kind === "update" ? "diff" : kind === "add" ? "newContent" : kind === "delete" ? "oldContent" : undefined;
}

/**
 * Map one bounded relay change to the result shape used by the evidence
 * projector. The relay also uses this transient shape for its encoded-size
 * check; no second diff representation is retained.
 */
export function nativeCodexFileChangeResult(
  change: NativeCodexTuiRelayFileChange,
  applied: boolean,
): Record<string, unknown> | string {
  if (typeof change === "string") return change;
  const { path, kind, diff } = change;
  const field = fileChangeField(kind);
  if (diff === undefined || field === undefined) {
    return { path, kind, diffOmitted: OMITTED_DIFF_EVIDENCE };
  }
  return { path, kind, ...(applied ? { [field]: diff } : { proposed: { [field]: diff } }) };
}

/** The shared projector's compact result-detail budget. */
const MAX_FILE_CHANGE_DETAIL_CHARS = 45_000;
/** Control characters the shared projector refuses in native text. */
const FILE_CHANGE_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

/**
 * One item at one phase, as it crosses the private edge.
 *
 * `readPayload()` is a thunk, not a field bag, and that is the whole point: the
 * edge hands over IDENTITY first, and the payload is extracted only if and when
 * the caller's own scope check has passed. A foreign-thread, wrong-turn, or
 * unproven-origin item therefore never has its command, output, or nested tool
 * payload read at all — the private edge carries nothing of it. Reading is
 * pure and idempotent over the already-decoded message; it never touches the
 * wire, and it returns `null` (rather than a plausible-looking partial) when a
 * field the pinned schema requires is missing or malformed for this type.
 */
export interface NativeCodexTuiRelayRootItemNotice {
  readonly envelope: NativeCodexTuiRelayRootItemEnvelope;
  readPayload(): NativeCodexTuiRelayRootItemPayload | null;
  /** The tool's name and final outcome only, for an item whose payload is not captured. */
  readIdentity(): CodexRootItemIdentity;
  /** #1260: present on a collaboration, image, or sleep item only. A thunk for the same reason. */
  readSpecial?(): NativeCodexTuiRelaySpecialItem;
}

/** What one collaboration, image, or sleep item says, read only after its scope was accepted. */
export interface NativeCodexTuiRelaySpecialItem {
  /** The shared executor projection, or undefined when it kept nothing. */
  readonly observation?: ExecutorToolObservation;
  /** The agent threads a collaboration call of this same thread names. */
  readonly agents?: {
    /** True only for a spawn the provider reports as completed. */
    readonly spawned: boolean;
    readonly threadIds: readonly string[];
  };
}

/**
 * The complete private capture-edge surface. There is no raw-payload callback:
 * every notice is one of these closed, payload-bounded shapes.
 */
export type NativeCodexTuiRelayRootEdgeNotice =
  | { readonly kind: "item"; readonly item: NativeCodexTuiRelayRootItemNotice }
  | {
      readonly kind: "excluded";
      /** Bounded identity from a well-formed item notification only; never payload. */
      readonly threadId?: string;
      readonly turnId?: string;
      readonly pendingTurnStartToken?: number;
      readonly reason:
        | "foreign-source"
        | "source-unreadable"
        | "item-shape"
        /**
         * The frame is not a well-formed JSON-RPC NOTIFICATION envelope this edge
         * can trust: a `jsonrpc` other than "2.0", an `id` (a request or a
         * response, never a notification), a co-present `result`/`error`, or a
         * missing/non-object `params`. Nothing is extracted from it.
         */
        | "envelope-unproven"
        /**
         * The frame was not a well-formed text message (a binary opcode, invalid
         * UTF-8, or a non-shortest length coding), so its decoded content cannot
         * be evidence. The bytes still forwarded untouched to the TUI.
         */
        | "frame-unproven"
    }
  | { readonly kind: "stop-hook"; readonly threadId: string; readonly turnId: string | null }
  /**
   * The outcome of the ONE pending native `turn/start` a token was issued for.
   * `turnId` is the turn the backend actually returned, or `null` when the
   * request errored, returned nothing usable, was retried, or was otherwise
   * settled without admitting anything. A token is settled exactly once.
   */
  | { readonly kind: "turn-start-resolution"; readonly token: number; readonly turnId: string | null }
  /**
   * Announced the instant an eligible native `turn/start` is OBSERVED, before any
   * reply exists. A provisional window belongs to the selection and connection
   * that SAW the request: without this, a request sent before a selection could
   * acquire capture authority after that selection moved on.
   */
  | { readonly kind: "turn-start-open"; readonly token: number; readonly threadId: string }
  /**
   * A `turn/completed` that this edge could not attribute to an exact thread AND
   * turn. It is reported rather than dropped because an unseeable terminal is the
   * one provider fact that can only make capture LESS trusting: the lane cannot
   * prove the root turn is still live, so it stops rather than publishing
   * post-terminal material as if it were.
   *
   * `threadId` is the thread the frame DID name, or `null` when it named none
   * readably. A positively foreign thread is never reported here, because that
   * terminal provably fences nothing of ours.
   */
  | { readonly kind: "terminal-unproven"; readonly threadId: string | null };

interface CaptureValueOptions {
  readonly input?: boolean;
  readonly redact?: boolean;
  /** Retain full strings only for a transient aggregate bounding pass. */
  readonly retainStrings?: boolean;
  /** Candidate per-string limit used only by the aggregate renderer. */
  readonly stringLimit?: number;
}

/** Preserve the incomplete indication when media omission hides a large string or a subtree. */
function mediaOmissionWasTruncating(original: unknown, projected: unknown, depth = 0): boolean {
  if (depth >= 32) return false;
  if (typeof projected === "string" && (Array.isArray(original) || isRecord(original))) return true;
  if (typeof original === "string" && typeof projected === "string") {
    return original !== projected && original.length > NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS;
  }
  if (Array.isArray(original) && Array.isArray(projected)) {
    return original.some((entry, index) => mediaOmissionWasTruncating(entry, projected[index], depth + 1));
  }
  if (isRecord(original) && isRecord(projected)) {
    return Object.keys(original).some((key) =>
      mediaOmissionWasTruncating(original[key], projected[key], depth + 1));
  }
  return false;
}

/** Accumulates one item read and records that something had to be left out. */
class CaptureReader {
  truncated = false;
  /**
   * How many fields were PRESENT BUT MALFORMED — a wrong type where the pinned
   * schema names a type. This is kept apart from `truncated`, which also covers
   * a permitted absence or a clip: a caller that must tell "the provider
   * legitimately named nothing" from "the provider's data is not readable"
   * reads this, never `truncated`.
   */
  malformed = 0;
  /** True when an input string had to be retained only as a display excerpt. */
  inputClipped = false;

  /**
   * A bounded text field. `null` means the provider named none (a permitted
   * absence); a present value of the wrong type is a MALFORMED field, counted
   * so a required field cannot silently read as an ordinary absence.
   *
   * Identity-bearing fields keep the default exact-or-omitted behavior. Result
   * text opts into `clip`, retaining both ends only after redacting the whole
   * value and omitting media bytes: clipping first could split a PEM, token,
   * or data URL and defeat the later privacy handling.
   */
  text(value: unknown, maxChars: number, clip = false): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") {
      this.malformed += 1;
      this.truncated = true;
      return null;
    }
    // Binary or control-laden provider text is not evidence; drop it as a
    // disclosed gap instead of forwarding an unrenderable blob.
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value)) {
      this.truncated = true;
      return null;
    }
    if (value.length <= maxChars) return value;
    this.truncated = true;
    if (!clip) return null;
    // Omit media before redaction: an assignment redactor can otherwise remove
    // the data-URL prefix and leave its payload unrecognizable to the media bound.
    const safe = redactSensitiveText(omitEvidenceMedia(value) as string);
    return clipMiddle(safe, maxChars, () => { this.truncated = true; });
  }

  /**
   * A bounded integer. `null` is a permitted absence; a present non-integral or
   * unsafe number is a malformed field, counted as such.
   */
  integer(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      this.malformed += 1;
      this.truncated = true;
      return null;
    }
    return value;
  }

  /**
   * A closed boolean attestation. `null` means the provider gave none; a
   * present non-boolean is malformed, and is never guessed into `false`.
   */
  boolean(value: unknown): boolean | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "boolean") {
      this.malformed += 1;
      this.truncated = true;
      return null;
    }
    return value;
  }

  /** Pi projects object arguments only. An absent member is not an omission. */
  toolArguments(value: unknown, toolName: unknown): NativeCodexTuiRelayBoundedValue {
    if (value === undefined) return null;
    if (!isRecord(value)) {
      this.truncated = true;
      return undefined;
    }
    // #857: a SessionSpawn clone request and its destination are withheld BEFORE
    // the generic bounds run, so an overlong malformed creation field can never
    // be dropped while the destination is kept. The marker always survives.
    const safe = redactSessionSpawnToolInput(toolName, value);
    const bounded = this.#boundJson(safe, { input: true });
    const projected = bounded === undefined || isRecord(bounded) ? bounded : { input: bounded };
    if (safe === value) return projected;
    this.truncated = true;
    return {
      ...(isRecord(projected) ? projected as Record<string, NativeCodexTuiRelayJsonValue> : {}),
      createWorkspace: SESSION_SPAWN_WITHHELD_CLONE,
    };
  }

  /** Project structured result data without retaining raw media or secrets. */
  structuredValue(value: unknown): NativeCodexTuiRelayBoundedValue {
    return this.#boundJson(value, { redact: true });
  }

  /**
   * Bound a JSON subtree, with an aggregate fallback for values whose
   * individually clipped strings would exceed the shared detail budget. Every
   * candidate starts at the full redacted value, so no marker describes an excerpt.
   */
  #boundJson(value: unknown, options: CaptureValueOptions): NativeCodexTuiRelayBoundedValue {
    // Typed media objects must be reduced while they are still objects. Once
    // encoded as one display string, their byte fields are no longer recognizable.
    const source = omitEvidenceMedia(value);
    if (mediaOmissionWasTruncating(value, source)) this.truncated = true;
    const bounded = this.#value(source, 0, options);
    if (bounded === undefined) return undefined;
    const encode = (candidate: unknown): string => JSON.stringify(candidate, null, 2) ?? "";
    const limit = options.input ? MAX_OBSERVED_CONTENT_CHARS : NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_JSON_DETAIL_CHARS;
    if (encode(bounded).length <= limit) return bounded;
    const render = (stringLimit: number): NativeCodexTuiRelayBoundedValue =>
      this.#value(source, 0, { redact: true, stringLimit });
    const fits = (candidate: NativeCodexTuiRelayBoundedValue): boolean =>
      candidate !== undefined && encode(candidate).length <= limit;
    const atMaximum = render(NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS);
    if (fits(atMaximum)) return atMaximum;
    // The aggregate itself needs a smaller common string limit. Set the input
    // display-only bit even when the pressure came from many short fields.
    this.truncated = true;
    if (options.input) this.inputClipped = true;
    let low = 0;
    let high = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(render(middle))) low = middle;
      else high = middle - 1;
    }
    const candidate = render(low);
    if (fits(candidate)) return candidate;
    // If even minimal markers cannot fit, make one aggregate clip from the
    // complete safe encoding. This is not a clip of an earlier excerpt.
    const capped = this.#value(source, 0, { redact: true, retainStrings: true });
    return capped === undefined ? EVIDENCE_TEXT_TRUNCATION_MARKER : clipMiddle(encode(capped), limit);
  }

  /** A bounded JSON subtree. Anything outside the bounds becomes `undefined`. */
  #value(value: unknown, depth: number, options: CaptureValueOptions = {}): NativeCodexTuiRelayBoundedValue {
    if (value === null) return null;
    const kind = typeof value;
    if (kind === "string") {
      const original = value as string;
      const text = options.redact === true
        ? redactSensitiveText(omitEvidenceMedia(original) as string)
        : original;
      const stringLimit = options.stringLimit ?? NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS;
      const overLimit = original.length > stringLimit;
      if ((options.redact === true || overLimit) && /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(text)) {
        this.truncated = true;
        if (options.input) this.inputClipped = true;
        return undefined;
      }
      if (text.length <= stringLimit || options.retainStrings === true) return text;
      // Redact and omit media before retaining either end. The marker measures
      // the complete safe value, never an earlier clipped excerpt.
      this.truncated = true;
      if (options.input) this.inputClipped = true;
      const safe = options.redact === true ? text : redactSensitiveText(omitEvidenceMedia(original) as string);
      return clipMiddle(safe, stringLimit);
    }
    if (kind === "number") {
      const numeric = value as number;
      if (Number.isFinite(numeric)) return numeric;
      this.truncated = true;
      return null;
    }
    if (kind === "boolean") return value as boolean;
    if (depth >= NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_DEPTH) {
      this.truncated = true;
      return undefined;
    }
    if (Array.isArray(value)) {
      const entries = value as readonly unknown[];
      if (entries.length > NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES) this.truncated = true;
      const retained: NativeCodexTuiRelayJsonValue[] = [];
      for (const position of retainedPositions(entries.length, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES)) {
        if (typeof position === "string") {
          retained.push(position);
          continue;
        }
        // A dropped entry is recorded as an explicit null in the array, so the
        // consumer can see the hole rather than a silently shortened list.
        retained.push(this.#value(entries[position], depth + 1, options) ?? null);
      }
      return retained;
    }
    if (kind === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES) this.truncated = true;
      const kept: Record<string, NativeCodexTuiRelayJsonValue> = Object.create(null) as Record<string, NativeCodexTuiRelayJsonValue>;
      for (const position of retainedPositions(entries.length, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES)) {
        if (typeof position === "string") {
          kept[EVIDENCE_TEXT_TRUNCATION_MARKER.trimStart()] = position;
          continue;
        }
        const [key, child] = entries[position]!;
        // A nested NAME is a raw string too. Retaining a frame-sized key would
        // defeat the per-field bound even when its value is tiny, so the whole
        // entry is omitted and the read is marked incomplete — never clipped.
        if (key.length > NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS) {
          this.truncated = true;
          continue;
        }
        if (options.redact === true && redactSensitiveValue(null, key) === "[REDACTED]") {
          kept[key] = "[REDACTED]";
          continue;
        }
        const read = this.#value(child, depth + 1, options);
        if (read !== undefined) kept[key] = read;
        else this.truncated = true;
      }
      return kept;
    }
    // A decoded JSON message cannot produce anything else; if one ever does,
    // it is a gap, never a guess.
    this.truncated = true;
    return undefined;
  }
}

/** The closed file-change kind, or `null` when the provider's shape is unknown. */
function readChangeKind(value: unknown, reader: CaptureReader): string | null {
  if (!isRecord(value)) {
    reader.truncated = true;
    return null;
  }
  const kind = value.type;
  if (kind === "add" || kind === "delete" || kind === "update") return kind;
  reader.truncated = true;
  return null;
}

/**
 * Read the IDENTITY half of one `item/started` or `item/completed` notification.
 *
 * Nothing in this function reads a command, an output, a diff, or a nested tool
 * payload: the envelope is built from the closed identity fields alone. An
 * out-of-scope item is therefore rejected on identity, and its payload is never
 * extracted at all — which is what keeps a child thread's command from crossing
 * the private edge intact.
 *
 * Returns `ignore` for anything outside the tool vocabulary, and a closed
 * `excluded` notice for a tool item this tap must not read. It never throws.
 */
export function readRootItemEnvelope(
  method: "item/started" | "item/completed",
  params: Record<string, unknown>,
): { readonly kind: "ignore" } | { readonly kind: "notice"; readonly notice: NativeCodexTuiRelayRootEdgeNotice } {
  // Carry independently readable scope even when the item itself is malformed.
  // Do not recover identity from a frame that failed the notification/text gates.
  const threadId = providerNotificationId(params.threadId);
  const turnId = providerNotificationId(params.turnId);
  const excluded = (reason: "foreign-source" | "source-unreadable" | "item-shape") => ({
    kind: "notice" as const,
    notice: {
      kind: "excluded" as const, reason,
      ...(threadId === null ? {} : { threadId }),
      ...(turnId === null ? {} : { turnId }),
    },
  });
  const rawItem = isRecord(params.item) ? params.item : null;
  if (rawItem === null || typeof rawItem.type !== "string") return excluded("item-shape");
  const itemType = rawItem.type as NativeCodexTuiRelayRootItemType;
  if (!CAPTURED_ITEM_TYPES.has(itemType)) return { kind: "ignore" };
  /**
   * The provider's own origin tag, read as identity because it decides whether a
   * payload may be read at all. An ABSENT or null `source` is recorded as
   * `unspecified`, which is an UNPROVEN origin, not an agent origin: the caller
   * may only read such an item's payload where the pinned schema permits it and
   * the same exact item id was positively attested as the agent's at an earlier
   * phase. A present value that is not a readable known source is never assumed
   * to be the agent's.
   */
  // Only `commandExecution` carries an origin at all in the pinned schema — it
  // is the one captured item type that may be the OPERATOR's shell rather than
  // the agent's tool. The other captured types are inherently agent tool work,
  // so demanding a source field they never send would reject real evidence; they
  // stay `unspecified`, and the caller's fence for them is the exact root/turn.
  let sourceScope: NativeCodexTuiRelayItemSourceScope = "unspecified";
  if (itemType === "commandExecution"
    && rawItem.source !== undefined
    && rawItem.source !== null) {
    if (typeof rawItem.source !== "string") return excluded("source-unreadable");
    if (AGENT_ITEM_SOURCES.has(rawItem.source)) sourceScope = "agent";
    else if (FOREIGN_ITEM_SOURCES.has(rawItem.source)) return excluded("foreign-source");
    else return excluded("source-unreadable");
  }

  const itemId = providerNotificationId(rawItem.id);
  if (itemId === null || threadId === null || turnId === null) return excluded("item-shape");
  const phase = method === "item/started" ? ("started" as const) : ("completed" as const);
  const envelope: NativeCodexTuiRelayRootItemEnvelope = Object.freeze({
    phase,
    itemType,
    itemId,
    threadId,
    turnId,
    sourceScope,
  });
  return {
    kind: "notice",
    notice: {
      kind: "item",
      item: {
        envelope,
        // A thunk: identity crosses the edge now, payload only on the caller's
        // say-so, and never at all for an item the caller rejects on identity.
        readPayload: () => readRootItemPayload(itemType, phase, rawItem),
        readIdentity: () => codexRootItemIdentity(itemType, rawItem),
        ...(SPECIAL_ITEM_TYPES.has(itemType)
          ? { readSpecial: () => readSpecialItem(phase, threadId, rawItem) } : {}),
      },
    },
  };
}

/** Read one special item. Collaboration threads count only when this same thread sent the call. */
function readSpecialItem(
  phase: "started" | "completed",
  threadId: string,
  rawItem: Record<string, unknown>,
): NativeCodexTuiRelaySpecialItem {
  const observation = projectCodexSpecialItem(rawItem, phase === "started" ? "start" : "end");
  const { receiverThreadIds } = rawItem;
  const agents = rawItem.type === "collabAgentToolCall" && rawItem.senderThreadId === threadId
    && Array.isArray(receiverThreadIds)
    ? {
      spawned: rawItem.tool === "spawnAgent" && phase === "completed" && rawItem.status === "completed",
      threadIds: receiverThreadIds.slice(0, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_PATHS)
        .map(providerNotificationId).filter((id): id is string => id !== null),
    }
    : undefined;
  return { ...(observation === undefined ? {} : { observation }), ...(agents === undefined ? {} : { agents }) };
}

/**
 * Extract one item type's bounded safe payload fields, by type AND phase.
 *
 * Returns `null` — never a plausible-looking partial — when a field the pinned
 * schema REQUIRES for this type is missing or malformed, so malformed provider
 * data cannot masquerade as a complete observation. A permitted absence reads as
 * `null` in that field with the shape still valid, and any clip, omission, or
 * unreadable optional field sets `truncated` so the consumer is told.
 *
 * A file change's `diff` is read only at completion. Each value has the usual
 * text bound, and the available values share one bounded item budget; oversized
 * values are redacted and middle-clipped with an explicit omitted range (#1260).
 * The workspace diff cannot stand in for it: that diff misses files outside the
 * workspace and does not exist under Tools only.
 */
function readRootItemPayload(
  itemType: NativeCodexTuiRelayRootItemType,
  phase: "started" | "completed",
  rawItem: Record<string, unknown>,
): NativeCodexTuiRelayRootItemPayload | null {
  if (SPECIAL_ITEM_TYPES.has(itemType)) return null;
  const reader = new CaptureReader();
  /** How many REQUIRED fields for this type were present-but-malformed. */
  let requiredMalformed = 0;
  const reqText = (value: unknown, maxChars: number, clip = false, input = false): string | null => {
    // A required field is checked as a RAW value BEFORE any nullable conversion:
    // absent, null, and wrong-type all fail the shape instead of reading as an
    // ordinary "the provider named none".
    if (typeof value !== "string") {
      requiredMalformed += 1;
      return null;
    }
    const text = reader.text(value, maxChars, clip);
    if (input && clip && typeof value === "string" && value.length > maxChars) reader.inputClipped = true;
    return text;
  };
  const reqName = (value: unknown): string | null =>
    reqText(value, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_NAME_CHARS);
  /**
   * A status is validated against the closed vocabulary the pinned schema names,
   * and against the PHASE: `inProgress` is only meaningful while the call is
   * open. An unknown status string is a shape gap, never passed through as if
   * the provider had said something it did not.
   */
  const reqStatus = (value: unknown): string | null => {
    if (value === "completed" || value === "failed" || value === "declined"
      || (phase === "started" && value === "inProgress")) return value;
    requiredMalformed += 1;
    return null;
  };
  /**
   * A RESULT-side field: while the call is still open its absence is normal, so
   * a wrong type there is only a disclosed omission. At the COMPLETED phase the
   * provider is reporting the outcome, so a present-but-malformed result field
   * voids the read instead of yielding a result that looks complete.
   */
  const resultSide = <T>(read: () => T | null): T | null => {
    const before = reader.malformed;
    const value = read();
    if (phase === "completed" && reader.malformed > before) requiredMalformed += 1;
    return value;
  };
  const done = <T extends { readonly itemType: NativeCodexTuiRelayRootItemType }>(
    fields: T,
  ): NativeCodexTuiRelayRootItemPayload | null =>
    requiredMalformed > 0
      ? null
      : (Object.freeze({ ...fields, truncated: reader.truncated,
        ...(reader.inputClipped ? { inputClipped: true } : {}) }) as unknown as NativeCodexTuiRelayRootItemPayload);

  if (itemType === "commandExecution") {
    // The pinned provider uses explicit null output for a silent exit. A missing
    // output field or exit code still leaves a non-declined result incomplete.
    if (phase === "completed" && rawItem.status !== "declined"
      && (rawItem.aggregatedOutput === undefined || rawItem.exitCode == null)) {
      reader.truncated = true;
    }
    return done({
      itemType,
      command: reqText(rawItem.command, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS, true, true),
      status: reqStatus(rawItem.status),
      exitCode: resultSide(() => reader.integer(rawItem.exitCode)),
      output: resultSide(() => {
        const rawOutput = rawItem.aggregatedOutput;
        const output = typeof rawOutput === "string"
          ? commandEvidenceText(rawOutput, "output", () => { reader.truncated = true; })
          : rawOutput;
        return reader.text(output, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS, true);
      }),
    });
  }

  if (itemType === "fileChange") {
    const status = reqStatus(rawItem.status);
    const applied = status === "completed";
    const changes: NativeCodexTuiRelayFileChange[] = [];
    if (Array.isArray(rawItem.changes)) {
      const entries = rawItem.changes as readonly unknown[];
      // Let the shared projector handle complete lists. When the relay
      // itself has to omit entries, fit both ends and one original-range
      // marker inside the projector's 20 slots so it cannot recount them.
      const limit = entries.length > NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_PATHS ? 18 : NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_PATHS;
      const readable: NativeCodexTuiRelayFileChange[] = [];
      for (const position of retainedPositions(entries.length, limit)) {
        if (typeof position === "string") {
          reader.truncated = true;
          readable.push(position);
          continue;
        }
        const entry = entries[position];
        if (!isRecord(entry)) {
          reader.malformed += 1;
          reader.truncated = true;
          continue;
        }
        const path = reader.text(entry.path, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_NAME_CHARS);
        if (path === null) {
          reader.truncated = true;
          continue;
        }
        const kind = readChangeKind(entry.kind, reader);
        if (phase !== "completed") { readable.push({ path, kind }); continue; }
        // Read the complete value with a separate reader. Clipping is deferred
        // until the encoded item budget is known, and never marks the item
        // truncated merely because a diff was middle-clipped.
        const rawDiff = entry.diff;
        const diffReader = new CaptureReader();
        const text = typeof rawDiff === "string" && FILE_CHANGE_CONTROL_CHARS.test(rawDiff)
          ? null
          : diffReader.text(rawDiff, Number.MAX_SAFE_INTEGER);
        // Omit media before redaction, then measure and clip the safe value.
        // Every candidate starts at this full safe text, never at an earlier
        // clipped result, so the marker always describes the original omission.
        const safe = text === null ? undefined : redactSensitiveText(omitEvidenceMedia(text) as string);
        const diff = safe !== undefined && !FILE_CHANGE_CONTROL_CHARS.test(safe) ? safe : undefined;
        readable.push({ path, kind, ...(diff === undefined ? {} : { diff }) });
      }
      if (phase === "completed") {
        const render = (limit: number): NativeCodexTuiRelayFileChange[] => readable.map((change) => {
          if (typeof change === "string" || change.diff === undefined) return change;
          return {
            ...change,
            diff: change.diff.length <= limit ? change.diff : clipMiddle(change.diff, limit),
          };
        });
        const fits = (candidate: readonly NativeCodexTuiRelayFileChange[]): boolean =>
          JSON.stringify({
            status,
            // Include the actual result fields and proposed wrapper, not just
            // raw diff lengths: escaping and field names consume the budget.
            changes: candidate.map((change) => nativeCodexFileChangeResult(change, applied)),
          }).length <= MAX_FILE_CHANGE_DETAIL_CHARS;
        let bounded = render(NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS);
        if (!fits(bounded)) {
          // Find the largest common per-diff limit. Short values remain whole;
          // every candidate is clipped from the full safe text only once.
          let low = 0;
          let high = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS;
          while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (fits(render(middle))) low = middle;
            else high = middle - 1;
          }
          bounded = render(low);
        }
        if (!fits(bounded)) {
          // If even the smallest markers cannot fit, preserve paths and kinds
          // with explicit omissions rather than exceeding the item bound.
          bounded = readable.map(change => typeof change === "string" ? change : { path: change.path, kind: change.kind });
        }
        changes.push(...bounded);
      } else {
        changes.push(...readable);
      }
    } else {
      // `changes` is required by the pinned schema: absent or not-an-array
      // fails the shape rather than reading as "this item changed nothing".
      requiredMalformed += 1;
    }
    return done({ itemType, status, changes });
  }

  if (itemType === "mcpToolCall") {
    let structuredContent: NativeCodexTuiRelayBoundedValue = undefined;
    let structuredOmitted = false;
    if (isRecord(rawItem.result) && rawItem.result.structuredContent !== undefined && rawItem.result.structuredContent !== null) {
      structuredContent = reader.structuredValue(rawItem.result.structuredContent);
      structuredOmitted = structuredContent === undefined;
      // Keep the old partial-view indication even when the bounded structured
      // value is useful; a retained excerpt is not a complete provider result.
      reader.truncated = true;
    }
    const rawError = rawItem.error;
    const error = rawError == null ? null : {
      message: isRecord(rawError) ? reader.text(rawError.message, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS, true) : null,
    };
    // The schema permits nullable outcomes. In an executed completion, neither
    // outcome being reported is missing evidence, not an explicit empty result.
    // Preserve partial projections, including an error with an unreadable message.
    if (phase === "completed" && (error?.message === null
      || (rawItem.status !== "declined" && rawItem.result == null && error === null))) {
      reader.truncated = true;
    }
    return done({
      itemType,
      server: reqName(rawItem.server),
      tool: reqName(rawItem.tool),
      status: reqStatus(rawItem.status),
      arguments: reader.toolArguments(rawItem.arguments, rawItem.tool),
      // CLOSED projections. The provider's MCP result is `{ content: JsonValue[],
      // structuredContent: JsonValue | null, _meta: JsonValue | null }` and its
      // error is `{ message }`: arbitrary JSON members other than the separately
      // bounded structuredContent are never read, and an unmodeled block is counted rather than copied.
      result: rawItem.result === undefined || rawItem.result === null
        ? null
        : (() => {
            const projected = projectOpaqueContent(
              isRecord(rawItem.result) ? rawItem.result.content : rawItem.result,
              reader,
              "text",
            );
            if (isRecord(rawItem.result)) {
              if (structuredOmitted) projected.omitted += 1;
              if (rawItem.result._meta !== undefined && rawItem.result._meta !== null) {
                projected.omitted += 1;
              }
            } else {
              projected.omitted += 1;
            }
            // Every counted omission — an opaque block, structuredContent, _meta,
            // an extra member inside a text block, or an over-cap entry — makes
            // this result a KNOWN partial view, not a clean one.
            if (projected.omitted > 0) reader.truncated = true;
            return projected;
          })(),
      ...(structuredContent === undefined ? {} : { structuredContent }),
      error,
    });
  }

  if (itemType === "dynamicToolCall") {
    // A non-declined completion needs both outcome fields. Keep whatever was
    // reported, but distinguish a missing field from explicit empty content.
    if (phase === "completed" && rawItem.status !== "declined"
      && (rawItem.success == null || rawItem.contentItems == null)) {
      reader.truncated = true;
    }
    return done({
      itemType,
      namespace: reader.text(rawItem.namespace, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_NAME_CHARS),
      tool: reqName(rawItem.tool),
      status: reqStatus(rawItem.status),
      success: resultSide(() => reader.boolean(rawItem.success)),
      arguments: reader.toolArguments(rawItem.arguments, rawItem.tool),
      // CLOSED projection of `contentItems`: the pinned element union is
      // `inputText | inputImage | inputAudio`, and only text is copied. Image and
      // audio references are opaque pointers, so they are counted, not carried.
      contentItems: rawItem.contentItems === undefined || rawItem.contentItems === null
        ? null
        : projectOpaqueContent(rawItem.contentItems, reader, "inputText"),
    });
  }

  // webSearch: the provider names both fields, so either being unreadable makes
  // the whole read a shape gap rather than a search with nothing in it.
  const actionBefore = reader.malformed;
  const action = rawItem.action === undefined || rawItem.action === null
    ? null
    : projectWebSearchAction(rawItem.action, reader);
  if (rawItem.action !== undefined && rawItem.action !== null && action === null) {
    reader.malformed += 1;
  }
  if (reader.malformed > actionBefore) requiredMalformed += 1;
  return done({
    itemType,
    query: reqText(rawItem.query, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS),
    action,
  });
}

/**
 * One CLOSED projection of a provider-defined opaque content array (an MCP
 * `result.content`, a dynamic tool's `contentItems`).
 *
 * Only the text members this host models are copied, and only their text: an
 * unrecognized block, an opaque image or audio reference, and any EXTRA key
 * riding inside an otherwise-recognized block are all counted and dropped, never
 * passed through. A size limit alone cannot do this job — an unsupported member
 * of any length would otherwise survive into review evidence. `omitted` is what
 * tells the review lane its view of this result is partial.
 */
export interface NativeCodexTuiRelayOpaqueContent {
  readonly texts: readonly string[];
  readonly omitted: number;
}

/**
 * One CLOSED projection of the provider's `WebSearchAction` union —
 * `search | open_page | find_in_page | other`, and nothing else. Members beyond
 * the pinned schema are never copied, and an action this host does not recognize
 * is reported as `unrecognized` rather than reshaped into something plausible.
 */
export type NativeCodexTuiRelayWebSearchAction =
  | { readonly kind: "search"; readonly query: string | null; readonly queries: readonly string[] }
  | { readonly kind: "open_page"; readonly url: string | null }
  | { readonly kind: "find_in_page"; readonly url: string | null; readonly pattern: string | null }
  | { readonly kind: "other" }
  | { readonly kind: "unrecognized" };

/** Mutable working form of {@link NativeCodexTuiRelayOpaqueContent}. */
interface MutableOpaqueContent {
  texts: string[];
  omitted: number;
}

/**
 * Project one opaque provider content array through a closed text-only lens.
 * `textDiscriminator` is the shape's own tag for a text block (`"text"` for MCP
 * content, `"inputImage"`-sibling `"inputText"` for dynamic tool output).
 */
function projectOpaqueContent(
  value: unknown,
  reader: CaptureReader,
  textDiscriminator: string,
): MutableOpaqueContent {
  const texts: string[] = [];
  let omitted = 0;
  if (!Array.isArray(value)) {
    // Present but not an array is a coverage gap, never silence: the caller
    // cannot tell "nothing" from "unreadable" unless this says so.
    reader.truncated = true;
    return { texts, omitted: 1 };
  }
  // Entries are BOUNDED BEFORE they are retained. Without this cap a provider
  // could hand over a content array as large as the frame limit and the lane
  // would store all of it on the way to a provisional batch. Keep both ends and
  // put the shared omission-range marker in the text collection itself. The
  // marker describes the range; `omitted` remains the canonical total count.
  const cap = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES;
  omitted = Math.max(0, value.length - cap);
  // The shared projector also has an aggregate result budget. Only shrink text
  // when the retained blocks exceed that budget; short blocks give their unused
  // share to long ones instead of forcing every block through an equal split.
  const lengths: number[] = [];
  for (const position of retainedPositions(value.length, cap)) {
    if (typeof position === "string") continue;
    const entry = value[position];
    if (isRecord(entry) && entry.type === textDiscriminator && typeof entry.text === "string") {
      lengths.push(entry.text.length);
    }
  }
  lengths.sort((a, b) => a - b);
  let room = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS * 3;
  let left = lengths.length;
  let textLimit = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS;
  for (const length of lengths) {
    const share = Math.floor(room / left);
    if (length > share) {
      textLimit = Math.min(textLimit, share);
      break;
    }
    room -= length;
    left -= 1;
  }
  for (const position of retainedPositions(value.length, cap)) {
    if (typeof position === "string") {
      texts.push(position);
      continue;
    }
    const entry = value[position];
    // A recognized tag is required, and only its text is read: every other
    // member of that entry is dropped, and COUNTED, along with it. Otherwise a
    // block carrying nothing but an unsupported extra key would report a clean,
    // complete projection.
    if (isRecord(entry) && entry.type === textDiscriminator && typeof entry.text === "string") {
      const text = reader.text(entry.text, textLimit, true);
      if (text === null) omitted += 1;
      else texts.push(text);
      omitted += Object.keys(entry).filter((key) => key !== "type" && key !== "text").length;
      continue;
    }
    omitted += 1;
  }
  // A known omission always marks the view partial, whatever else happened.
  if (omitted > 0) reader.truncated = true;
  return { texts, omitted };
}

/**
 * Project one provider `WebSearchAction` through its closed union. The pinned
 * schema is exactly `search | open_page | find_in_page | other`; anything else
 * is reported, never copied.
 */
function projectWebSearchAction(
  value: unknown,
  reader: CaptureReader,
): NativeCodexTuiRelayWebSearchAction | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    reader.truncated = true;
    return { kind: "unrecognized" };
  }
  switch (value.type) {
    case "search": {
      // Same bound as any other retained array: a search action may carry an
      // arbitrarily long query list, and it is stored before any scope check.
      const cap = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES;
      if (Array.isArray(value.queries) && value.queries.length > cap) reader.truncated = true;
      const rawQueries = value.queries;
      const queries: string[] = [];
      if (Array.isArray(rawQueries)) {
        for (const position of retainedPositions(rawQueries.length, cap)) {
          if (typeof position === "string") {
            queries.push(position);
            continue;
          }
          const query = reader.text(rawQueries[position], NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS);
          if (query !== null) queries.push(query);
        }
      }
      return {
        kind: "search",
        query: reader.text(value.query, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS),
        queries,
      };
    }
    case "open_page":
      return { kind: "open_page", url: reader.text(value.url, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_URL_CHARS) };
    case "find_in_page":
      return {
        kind: "find_in_page",
        url: reader.text(value.url, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_URL_CHARS),
        pattern: reader.text(value.pattern, NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS),
      };
    case "other":
      return { kind: "other" };
    default:
      // An action tag outside the closed set is disclosed, not invented.
      reader.truncated = true;
      return { kind: "unrecognized" };
  }
}

/**
 * A notification identity this edge may trust: a string the provider actually
 * sent, bounded. A number or object is NOT coerced — an unreadable identity is
 * reported as unreadable, never guessed into something plausible.
 */
export function providerNotificationId(value: unknown): string | null {
  return typeof value === "string" ? readBoundedId(value) : null;
}

/**
 * Project one `hook/started` notification's cutoff facts: the run's closed
 * event name, and the thread and turn ids it names. Only a `stop` run produces a
 * notice; every other event, an unreadable run, or an unreadable thread proves
 * nothing and yields nothing. The hook's command, output, and trust fields are
 * never read.
 */
export function readStopHookNotice(params: Record<string, unknown>): NativeCodexTuiRelayRootEdgeNotice | null {
  const threadId = readBoundedId(params.threadId);
  if (threadId === null) return null;
  const run = isRecord(params.run) ? params.run : null;
  if (run === null || run.eventName !== STOP_HOOK_EVENT_NAME) return null;
  const rawTurn = params.turnId;
  if (rawTurn === null || rawTurn === undefined) return { kind: "stop-hook", threadId, turnId: null };
  const turnId = readBoundedId(rawTurn);
  // A present-but-unreadable turn id cannot be matched to the root turn, so it
  // must not cut anything: an unattributable cutoff is no cutoff.
  return turnId === null ? null : { kind: "stop-hook", threadId, turnId };
}
