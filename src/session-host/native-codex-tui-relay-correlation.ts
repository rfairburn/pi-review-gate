/**
 * #796: JSON-RPC correlation for one relayed Codex TUI connection generation.
 *
 * It is handed decoded messages and appends closed projections to its
 * generation's log. It has no socket, no scanner, and no way to write: a
 * projection's order, delivery, and the generation's lifetime belong to
 * `native-codex-tui-relay-observation.ts`.
 *
 * ## Closed metadata projections
 *
 * The tap only ever emits the closed {@link NativeCodexTuiRelayMetadataEvent}
 * union: recognized projection keys carrying opaque ids, closed enums,
 * booleans, and counts. There is no raw-frame, send, reply, or generic message
 * callback.
 *
 * - Metadata is gated on the connection's own genuine `initialize`, which must
 *   carry BOTH the native TUI's client name and the human-approval capability.
 *   A client that omits the capability or sets it false is never treated as the
 *   native TUI, and frames from any other client on the relay produce no
 *   session metadata at all.
 * - `backend-initialize` (#682) is the owned backend's own response to that
 *   genuine `initialize`, correlated by its request id: the relay generates no
 *   request and opens no connection of its own for it. Only a stable numeric
 *   version triple read from the result's `userAgent` is projected (the
 *   process-wide originator and every other field are dropped); an error or an
 *   unreadable version projects the event without a version. It carries
 *   `correlated: true` only for a genuine, id-correlated success reply on
 *   well-formed text when the connection carried no client frame at all before
 *   the genuine initialize (and nothing reused its id).
 * - `thread-candidate` and `turn-work-target` name a WORK TARGET: a thread or
 *   turn that this connection's own successful response named. They are NOT a
 *   root selection, NOT proof of the row's primary session, and NOT a claim that
 *   any thread is the root. Native helper request ids are labelled so a consumer
 *   can exclude them; nothing here infers a root from the last success. A
 *   resume/fork candidate also carries the request's own original
 *   `params.threadId` as `requestedThreadId`, so a consumer can compare what
 *   was asked for with what the success named; it is an id only. A resume
 *   candidate also carries the response's closed `thread.status.type` as
 *   `threadStatus` (the backend's live-resume state at that response).
 * - `resume-anchor-turn` names the newest turn the backend knew at this
 *   connection's latest exact native resume: the first turn of the genuine
 *   TUI's own `desc`, `itemsView: "notLoaded"` `thread/turns/list` page
 *   requested from exactly that resume's `turnsBackwardsCursor` (compared by
 *   digest, never parsed), with its closed status. Only the item-free shape
 *   counts: the resume must carry an empty `thread.turns` list and every turn
 *   on the page an empty `items` list. It is projected at most once per resume and is a read
 *   the TUI itself made; the relay originates nothing for it.
 * - `thread-status` projects a live `thread/status/changed` notification's
 *   thread id and closed `status.type` (absent when unreadable) only.
 * - `input-request` / `input-response` cover only the allowlisted human-input
 *   and approval methods. Other backend requests (a clock read, a tool call,
 *   an auth refresh, any future method) are forwarded untouched and are never
 *   projected as operator input. The relay records only that the backend asked
 *   the TUI something, and whether the TUI's own reply carried an error. It
 *   never answers, never forwards an answer it did not see the TUI send, and
 *   never reads the question, its options, or the answer. `input-response` is
 *   projected only for a well-formed JSON-RPC response to the exact open
 *   request. An allowlisted request the relay cannot key or prove fresh, a
 *   request reusing an open id, an operator request reusing any backend request
 *   id already seen on the generation, a malformed reply to an open operator
 *   request, and a TUI reply
 *   naming no open backend request each project a payload-free
 *   `input-uncertain` instead (#911); a reply positively matched to an open
 *   non-operator backend request projects nothing. Both input projections
 *   carry the id's JSON type (`requestIdType`), because the number `7` and the
 *   string `"7"` are distinct requests; a malformed reply to a matched open
 *   operator request names that request's correlation so its attribution is
 *   kept. `input-response` is projected when the reply is scanned, before its
 *   write to the backend completes (`forwardingPending: true`); only a later
 *   `input-responses-forwarded` receipt, emitted when the backend-bound write
 *   of the chunk that completed the reply succeeds (with no earlier
 *   backend-bound write failure on the generation), proves it was forwarded.
 * - Asynchronous questions are NOT server requests. `async-questions` projects a
 *   completed `agentMessage` item carrying `delivery: "async"` questions as its
 *   item id, envelope thread/turn ids, and question count only.
 *   `async-question-reply` projects a committed `userMessage` whose single text
 *   is the native reply envelope as the answered question identities only; the
 *   envelope is parsed transiently with the native parser's whole-shape rules,
 *   and its question and answer strings are dropped. `async-input-unreadable`
 *   reports a question or user item that could not be read in full, and
 *   `turn-terminal` projects a live `turn/completed` terminal status (the native
 *   TUI's own queue retirement point). `ordinary-input` reports that this
 *   connection's own client `turn/start`/`turn/steer` carried ordinary model
 *   input (anything but exactly the reply envelope), observed on the client
 *   frame itself: the native TUI clears its unanswered queue on such a
 *   submission, so earlier questions may have been dropped locally. None of
 *   these is a reply or a control.
 * - Turn lifecycle (#682): `turn-started` projects a live `turn/started`
 *   notification's thread and turn ids; `turn-interrupt-request` projects this
 *   connection's own client `turn/interrupt` REQUEST (its original
 *   `params.threadId`/`params.turnId` and id kind) at the moment the client
 *   frame is observed, before it is forwarded; and `turn-lifecycle-unreadable`
 *   reports a `turn/started` or `turn/completed` notification this tap could
 *   not read in full (including an unrecognized completion status), so a
 *   consumer never mistakes it for "nothing happened". A `turn-work-target`
 *   also carries `requestAfterSequence`, the generation's last event sequence
 *   when its `turn/start` request frame was observed, so a consumer can order
 *   the request against earlier and later events even when the reply is
 *   delayed. They are passive observations of traffic the relay already
 *   forwards: never a reply, a control, or a request the relay originates.
 * - Prompts, previews, thread names, cwds, rollout paths, model text, commands,
 *   diffs, outputs, error MESSAGES, questions, options, answers, auth headers,
 *   and secrets are never placed in an event, a status value, or an error. Raw
 *   bytes exist transiently inside the tap while it extracts bounded projection
 *   keys and are dropped immediately.
 *
 * ## Private root-item capture edge (#772)
 *
 * A relay started with the optional `onRootItemEdge` input gets a SECOND,
 * strictly separate projection at the SAME already-bounded backend-to-client
 * JSON decode edge, for one owner-private review lane. It is read-only and
 * passive exactly like the metadata tap: the same genuine-`initialize` gate, the
 * same frame scanner, the same well-formed-text proof, the same byte budget, and
 * zero new subscription, request, reply, hook argument, trust decision, or
 * permission.
 *
 * - It projects only the five provider TOOL item types' safe fields, as a
 *   closed, strictly typed, bounded structured notice — never a raw payload, a
 *   diff, or an unbounded value. Every clipped or unreadable field sets the
 *   payload's `truncated` flag instead of vanishing silently, and a field the
 *   pinned schema REQUIRES for that type that is missing or malformed voids the
 *   read (`null`) rather than yielding an observation that looks complete.
 * - Identity is handed over BEFORE payload. The notice carries the envelope —
 *   thread, turn, exact item id, closed item type, phase, origin tag — and a
 *   `readPayload()` thunk. Nothing extracts a command, an output, or a nested
 *   tool payload until the caller's own scope check has passed, so an
 *   out-of-scope item's payload is never read at all, let alone delivered.
 * - A `commandExecution` item's own `source` gates whether its payload is read
 *   at all: only explicitly agent sources are captured, operator or unproven
 *   interaction sources are withheld with a closed reason, and an unreadable source is
 *   never assumed to be the agent's. An ABSENT or null `source` is `unspecified`:
 *   an UNPROVEN origin, not an agent origin, which the caller may only read
 *   where the pinned schema permits and the same exact item id was already
 *   positively attested as the agent's.
 * - Collaboration, image, and sleep items carry a separate `readSpecial()` thunk
 *   (#1260): the shared executor projection of that item, and the agent threads
 *   a collaboration call names. The caller reads it only after its scope check.
 *   Sub-agent activity items are not in the vocabulary at all.
 * - A frame that is not a well-formed text message (binary opcode, invalid
 *   UTF-8, non-shortest length) cannot produce evidence on this path: it is a
 *   closed `frame-unproven` gap, and its bytes still forward untouched.
 * - It also forwards the ordered `hook/started` projection of a `stop` hook run
 *   (thread and turn ids only), which is what lets the owner cut a turn's
 *   capture at the provider's own before-terminal Stop point. This relay never
 *   emits a hook, answers one, or reads a hook's output.
 * - Nothing from this edge enters a metadata event, a status value, an error, a
 *   log, or the wire: its only destination is the caller's own sink, and a throw
 *   from that sink is contained. Like the metadata tap, it stops when the stream
 *   can no longer be followed, so a lost stream can never yield a half-read item.
 *
 * ## Private accepted-steer signal (#1220)
 *
 * A relay started with the optional `onAcceptedUserSteer` input is told, with
 * the thread and turn ids only, when the backend ACCEPTED one ordinary native
 * TUI `turn/steer`. It rides the same genuine-`initialize` gate, frame scanner,
 * well-formed-text proof, id correlation, and tap lifecycle as the metadata
 * tap; it adds no request, reply, wire field, event, or status value.
 *
 * - Only a NATIVE (never helper) `turn/steer` request on this connection whose
 *   readable input is ordinary (not the async-question reply envelope, not
 *   empty, not unreadable), with string `params.threadId` and
 *   `params.expectedTurnId`, is correlated, and only its thread and expected
 *   turn are retained until its reply; the input itself is never retained.
 * - It fires once, on that request's own matched success envelope (no
 *   `method`, no `error`, well-formed text) whose string `result.turnId` is
 *   exactly the expected turn. An error, a mismatched or missing turn, a
 *   duplicate reply, or any reused/overflowed id this generation (after which
 *   no reply can be attributed) fires nothing. Queue methods, `turn/start`,
 *   and the owned callback transport's managed steers (its own separate
 *   backend connection, never this relay) are never candidates.
 * - It is observed before the acknowledgement is forwarded to the TUI. A throw
 *   from the sink is contained, and detaching or withdrawing the tap stops it.
 */

import { createHash } from "node:crypto";
import { isRecord } from "../record-guard";
import { nativePeerModel } from "./native-peer-model";
import { isUserGuidance } from "./native-review-guidance";
import {
  providerNotificationId,
  readBoundedId,
  readRootItemEnvelope,
  readStopHookNotice,
  type NativeCodexTuiRelayRootEdgeNotice,
} from "./native-codex-root-item-projection";
import type {
  NativeCodexTuiRelayAsyncQuestionAnswer,
  NativeCodexTuiRelayInputRequestMethod,
  NativeCodexTuiRelayProjection,
  NativeCodexTuiRelayRequestIdType,
  NativeCodexTuiRelayThreadOrigin,
  NativeCodexTuiRelayThreadStatus,
  NativeCodexTuiRelayToolCategory,
  NativeCodexTuiRelayTurnStatus,
} from "./native-codex-tui-relay-metadata";

/** Bounded pending correlation windows, per connection generation. */
export const NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS = 64;
export const NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS = 32;

/**
 * #911: backend request ids remembered per generation (operator and ordinary
 * alike, never evicted) so an operator request can be proved FRESH: a reused id
 * could let a late duplicate of an earlier reply look like its answer. Once
 * full, ordinary traffic still flows, but an unseen operator request has no
 * freshness proof and is reported as uncertain.
 */
const MAX_SEEN_SERVER_REQUEST_IDS = 4096;

/** The native interactive client's own `initialize` name. */
export const NATIVE_CODEX_TUI_RELAY_GENUINE_CLIENT_NAME = "codex-tui";

/**
 * #682: the backend's `initialize` result `userAgent` is read only when it is
 * at most this long; a longer value projects no version.
 */
export const NATIVE_CODEX_TUI_RELAY_MAX_USER_AGENT_CHARS = 512;

/**
 * #682: the owned app-server's own `initialize` result `userAgent` is
 * `<originator>/<CARGO_PKG_VERSION> (<os>; <arch>)`, optionally followed by a
 * space and a terminal/client suffix. The whole platform block must be present
 * and closed, so a truncated value proves nothing, and this grammar requires
 * exactly one `/`, so the originator/version boundary is unambiguous; OS names
 * and terminal identifiers are not otherwise pinned. The originator is process-wide and
 * client-influenced, so it is never read; only a stable numeric triple is
 * captured (a pre-release, build suffix, or sanitized originator-only value
 * matches nothing).
 */
const BACKEND_USER_AGENT_VERSION = /^[^/\s]+\/(\d{1,6}\.\d{1,6}\.\d{1,6}) \([^();\s][^();]*; [^();\s]+\)(?: .*)?$/u;

/**
 * #682: macOS is the one host whose real interactive-client handshake was
 * observed to append a terminal token that itself contains a `/`:
 * `<originator>/<version> (Mac OS <os-version>; <arch>) <terminal>/<version>`.
 * The legacy grammar above still refuses every second slash, because a
 * two-slash value could otherwise hide the backend's actual version behind a
 * client-influenced token. Rather than relaxing that rule, this additional
 * grammar is anchored and platform-specific:
 *
 * - the stable triple is still the first `/` after the opaque originator,
 *   whose characters are product tokens so the separator cannot be swallowed;
 * - the platform block must be the complete observed macOS shape (a `Mac OS`
 *   version followed by an identifier-shaped arch token), so a truncated or
 *   differently shaped block proves nothing;
 * - exactly one further `/` is allowed, and only inside a single trailing
 *   `<product-token>/<product-token>` terminal token;
 * - that terminal token may be followed by exactly one anchored client
 *   decoration, ` (codex-tui; <version>)`, as observed from the live macOS
 *   interactive client. Its version must be the identical stable triple
 *   already read at the leading originator boundary (a backreference), so the
 *   decoration only corroborates the authoritative leading triple and never
 *   supplies, overrides, or loosens it.
 *
 * Anything else on this branch proves nothing: an extra or misplaced slash, a
 * non-macOS or malformed platform block, more than that one terminal token, a
 * different, repeated, mismatched, or unstable decoration, any other trailing
 * data, or an unstable version (the shared checks already refuse controls and
 * oversize values).
 */
const BACKEND_USER_AGENT_DARWIN_TERMINAL_SUFFIX =
  /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/(\d{1,6}\.\d{1,6}\.\d{1,6}) \(Mac OS \d{1,3}(?:\.\d{1,3}){0,3}; [A-Za-z0-9_]+\) [!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?: \(codex-tui; \1\))?$/u;

/**
 * #682: the stable `major.minor.patch` the owned backend reported about itself
 * in an `initialize` result's `userAgent`, or `null` for anything else. Pure;
 * the raw string is never retained or returned. `platform` defaults to the
 * actual host, so production always reads the host it runs on; focused tests
 * pass a synthetic host explicitly instead of changing the environment.
 */
export function readNativeCodexBackendUserAgentVersion(
  result: unknown,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!isRecord(result)) return null;
  const userAgent = result.userAgent;
  if (typeof userAgent !== "string" || userAgent.length > NATIVE_CODEX_TUI_RELAY_MAX_USER_AGENT_CHARS) return null;
  if (/[\u0000-\u001F\u007F]/u.test(userAgent)) return null;
  // One slash is the only boundary the legacy grammar reads. A second slash
  // makes the originator/version boundary ambiguous: the optional suffix could
  // otherwise hide the backend's actual version behind a client-influenced
  // originator. Such a value proves nothing.
  if (userAgent.indexOf("/") === userAgent.lastIndexOf("/")) {
    const match = BACKEND_USER_AGENT_VERSION.exec(userAgent);
    return match === null ? null : match[1];
  }
  // A second slash is accepted only on Darwin, and only for the one observed
  // macOS terminal suffix grammar (with its optional matching `codex-tui`
  // decoration); every non-Darwin host keeps refusing it.
  if (platform !== "darwin") return null;
  // The shared guard above rejects C0 controls and DEL only, and JavaScript's
  // `\s` does not cover C1 controls (U+0080-U+009F). The added grammar is an
  // added proof surface, so every remaining control character refuses here.
  if (/\p{Cc}/u.test(userAgent)) return null;
  const darwin = BACKEND_USER_AGENT_DARWIN_TERMINAL_SUFFIX.exec(userAgent);
  return darwin === null ? null : darwin[1];
}

/**
 * Native helper traffic is identifiable by its request id prefix. Labelled, not
 * deleted: a consumer excludes helpers instead of this module guessing a root.
 */
export const NATIVE_CODEX_TUI_RELAY_HELPER_REQUEST_ID_PREFIXES: readonly string[] = Object.freeze([
  "temporary-structured-",
]);

/** Bounded length of a resume `turnsBackwardsCursor` the tap will digest. */
const MAX_RESUME_ANCHOR_CURSOR_CHARS = 8 * 1024;

const THREAD_STATUSES: ReadonlySet<unknown> = new Set<NativeCodexTuiRelayThreadStatus>([
  "idle", "active", "notLoaded", "systemError",
]);
const TURN_STATUSES: ReadonlySet<unknown> = new Set<NativeCodexTuiRelayTurnStatus>([
  "completed", "interrupted", "failed", "inProgress",
]);

function isThreadStatus(value: unknown): value is NativeCodexTuiRelayThreadStatus {
  return THREAD_STATUSES.has(value);
}

function isTurnStatus(value: unknown): value is NativeCodexTuiRelayTurnStatus {
  return TURN_STATUSES.has(value);
}

/** Digest of an opaque cursor: compared for equality only, never parsed or retained raw. */
function cursorDigest(cursor: unknown): string | null {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_RESUME_ANCHOR_CURSOR_CHARS) return null;
  return createHash("sha256").update(cursor, "utf8").digest("hex");
}

/** Methods whose successful responses are projected. Everything else passes. */
const PROJECTED_TUI_REQUEST_METHODS: ReadonlyMap<string, PendingTuiRequestOrigin> = new Map([
  ["thread/start", "thread-start"],
  ["thread/resume", "thread-resume"],
  ["thread/fork", "thread-fork"],
  ["turn/start", "turn-start"],
]);

/** Closed item-type vocabulary (provider wire discriminator `item.type`). An
 * unlisted type is ignored, never guessed. */
const PROJECTED_ITEM_TYPES: ReadonlyMap<string, NativeCodexTuiRelayToolCategory | undefined> = new Map([
  ["agentMessage", undefined],
  ["reasoning", undefined],
  ["plan", undefined],
  ["todoList", undefined],
  ["userMessage", undefined],
  ["approvalRequest", undefined],
  ["error", undefined],
  ["commandExecution", "command"],
  ["fileChange", "file-change"],
  ["mcpToolCall", "mcp-tool"],
  ["dynamicToolCall", "dynamic-tool"],
  ["webSearch", "web-search"],
]);

/**
 * The closed set of backend requests that ask the operator something through
 * the TUI, using the provider's own wire spellings. Anything else the backend
 * may request — `currentTime/read`, `item/tool/call`,
 * `chatgptAuthTokens/refresh`, `attestation/generate`, and every future method
 * — is forwarded untouched, is never projected as an operator input request,
 * and its reply is never correlated.
 */
export const NATIVE_CODEX_TUI_RELAY_INPUT_REQUEST_METHODS: readonly NativeCodexTuiRelayInputRequestMethod[] = Object.freeze([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
]);

const PROJECTED_INPUT_REQUEST_METHODS: ReadonlySet<string> = new Set<string>(
  NATIVE_CODEX_TUI_RELAY_INPUT_REQUEST_METHODS,
);

/** The four projected request shapes; `turn-start` is not a thread origin. */
type PendingTuiRequestOrigin = NativeCodexTuiRelayThreadOrigin | "turn-start" | "resume-anchor-list";

function isHelperRequestId(idText: string): boolean {
  return NATIVE_CODEX_TUI_RELAY_HELPER_REQUEST_ID_PREFIXES.some((prefix) => idText.startsWith(prefix));
}

/** One JSON-RPC id's correlation key (numeric and string ids never collide). */
function idKeyOf(value: unknown): { readonly key: string; readonly text: string } | null {
  const text = readBoundedId(value);
  if (text === null) return null;
  return typeof value === "number" ? { key: `n:${text}`, text } : { key: `s:${text}`, text };
}

/** #911: the JSON type of a keyed id (its key's private prefix). */
function idTypeOf(key: { readonly key: string }): NativeCodexTuiRelayRequestIdType {
  return key.key.startsWith("n:") ? "number" : "string";
}

/** The bounded thread and turn ids `params` names; an unreadable one is absent, never guessed. */
function readThreadTurnIds(params: Record<string, unknown>): { readonly threadId?: string; readonly turnId?: string } {
  const threadId = readBoundedId(params.threadId);
  const turnId = readBoundedId(params.turnId);
  return { ...(threadId === null ? {} : { threadId }), ...(turnId === null ? {} : { turnId }) };
}

function parseJsonMessage(text: string): Record<string, unknown> | null {
  if (text.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(value) ? value : null;
}

function nestedValue(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/* ------------------------------------------------- async question metadata */

/** The native async-question tool name embedded in every question key. */
const ASYNC_QUESTION_TOOL_NAME = "request_user_input_async";
/** The native reply envelope markers (`AnsweredQuestion::type_markers`). */
const ASYNC_REPLY_START_MARKER = "<send_user_message_question_reply>";
const ASYNC_REPLY_END_MARKER = "</send_user_message_question_reply>";
/** The canonical IDE context prefix the native reply parser accepts. */
const IDE_CONTEXT_PREFIX = "# Context from my IDE setup:\n";
const IDE_REQUEST_DELIMITER = "\n## My request for Codex:\n";

/**
 * The native question key for one question: the exact string the provider UI
 * builds with `JSON.stringify([tool name, item id, question index])`.
 */
export function nativeCodexAsyncQuestionKey(itemId: string, index: number): string {
  return JSON.stringify([ASYNC_QUESTION_TOOL_NAME, itemId, index]);
}

/**
 * The number of questions in a fully readable native `questions` array (each a
 * `{ title: string, options?: string[] | null }`), or null when any part of the
 * shape is unreadable. Titles and options are inspected for type only and are
 * never retained.
 */
function readAsyncQuestionCount(value: unknown): number | null {
  if (!Array.isArray(value)) return null;
  for (const question of value) {
    if (!isRecord(question) || typeof question.title !== "string") return null;
    const options = question.options;
    if (options === undefined || options === null) continue;
    if (!Array.isArray(options) || !options.every((option) => typeof option === "string")) return null;
  }
  return value.length;
}

/**
 * The single text of a committed `userMessage` content list, following the
 * native reply reader: skill and mention attachments are ignored, and the
 * message qualifies only when exactly one text item remains. The result is
 * tagged, so no user text can ever be mistaken for the unreadable outcome.
 */
type UserTextRead =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "not-reply" }
  | { readonly kind: "unreadable" };

const USER_TEXT_NOT_REPLY: UserTextRead = Object.freeze({ kind: "not-reply" as const });
const USER_TEXT_UNREADABLE: UserTextRead = Object.freeze({ kind: "unreadable" as const });

function readSingleUserText(content: unknown): UserTextRead {
  if (!Array.isArray(content)) return USER_TEXT_UNREADABLE;
  let text: string | null = null;
  let count = 0;
  for (const entry of content) {
    if (!isRecord(entry) || typeof entry.type !== "string") return USER_TEXT_UNREADABLE;
    if (entry.type === "skill" || entry.type === "mention") continue;
    count += 1;
    if (entry.type === "text") {
      if (typeof entry.text !== "string") return USER_TEXT_UNREADABLE;
      if (count === 1) text = entry.text;
    }
  }
  return count === 1 && text !== null ? { kind: "text", text } : USER_TEXT_NOT_REPLY;
}

/** Rust `str::trim`: Unicode `White_Space` on both ends. */
function trimWhiteSpace(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

function isAsyncReplyRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && typeof value.questionItemId === "string"
    && typeof value.question === "string"
    && typeof value.answer === "string";
}

/**
 * Parse the canonical native reply envelope and project ONLY the answered
 * question identities. The whole envelope must have the native shape — the
 * markers around a non-empty array of (or one) `{questionItemId, question,
 * answer}` record(s) — or nothing is projected. The question and answer
 * strings are type-checked and discarded. An identity that is neither an exact
 * canonical question key nor a bounded whole-item id cannot equal any native
 * pending key, so it is skipped rather than guessed at.
 */
function parseAsyncQuestionReplyIds(text: string): NativeCodexTuiRelayAsyncQuestionAnswer[] | null {
  let body = trimWhiteSpace(text);
  if (body.startsWith(IDE_CONTEXT_PREFIX)) {
    const at = body.lastIndexOf(IDE_REQUEST_DELIMITER);
    if (at < 0) return null;
    body = trimWhiteSpace(body.slice(at + IDE_REQUEST_DELIMITER.length));
  }
  if (!body.startsWith(ASYNC_REPLY_START_MARKER) || !body.endsWith(ASYNC_REPLY_END_MARKER)) return null;
  const json = body.slice(ASYNC_REPLY_START_MARKER.length, body.length - ASYNC_REPLY_END_MARKER.length);
  if (json.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const replies: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  if (replies.length === 0 || !replies.every(isAsyncReplyRecord)) return null;
  const answers: NativeCodexTuiRelayAsyncQuestionAnswer[] = [];
  const seen = new Set<string>();
  for (const reply of replies as Record<string, unknown>[]) {
    const id = reply.questionItemId as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const answer = readAsyncQuestionIdentity(id);
    if (answer !== null) answers.push(answer);
  }
  return answers;
}

/** The native TUI's client requests that submit model input. */
const MODEL_INPUT_TUI_REQUEST_METHODS: ReadonlySet<string> = new Set(["turn/start", "turn/steer"]);

/**
 * Classify one client model-input list (the native `UserInput` items) without
 * retaining any of it: no model content at all, exactly the canonical native
 * reply envelope (the TUI's own question-answer submission, which never clears
 * its queue), ordinary model input, or input that could not be read in full.
 */
function classifyTuiModelInput(input: unknown): "none" | "question-answer" | "ordinary" | "unreadable" {
  const single = readSingleUserText(input);
  if (single.kind === "unreadable") return "unreadable";
  if (single.kind === "text") {
    if (single.text.length === 0) return "none";
    return parseAsyncQuestionReplyIds(single.text) === null ? "ordinary" : "question-answer";
  }
  // Not a single text: ordinary multi-part or non-text model content, or only
  // skill/mention attachments with no model content at all.
  const entries = input as readonly Record<string, unknown>[];
  return entries.some((entry) => entry.type !== "skill" && entry.type !== "mention") ? "ordinary" : "none";
}

function readAsyncQuestionIdentity(id: string): NativeCodexTuiRelayAsyncQuestionAnswer | null {
  if (id.startsWith("[")) {
    let key: unknown;
    try {
      key = JSON.parse(id);
    } catch {
      key = undefined;
    }
    if (
      Array.isArray(key)
      && key.length === 3
      && key[0] === ASYNC_QUESTION_TOOL_NAME
      && typeof key[1] === "string"
      && typeof key[2] === "number"
      && Number.isSafeInteger(key[2])
      && key[2] >= 0
    ) {
      const itemId = readBoundedId(key[1]);
      // Only the exact native spelling matches; a re-spaced key never would.
      if (itemId !== null && nativeCodexAsyncQuestionKey(itemId, key[2]) === id) {
        return Object.freeze({ itemId, index: key[2] });
      }
    }
  }
  const whole = readBoundedId(id);
  return whole === null ? null : Object.freeze({ itemId: whole });
}

/* ------------------------------------------------------------- correlation */

interface PendingTuiRequest {
  readonly origin: PendingTuiRequestOrigin;
  readonly idText: string;
  readonly threadId: string | null;
  /** The generation's last emitted sequence when the request frame was observed. */
  readonly afterSequence: number;
  /**
   * Non-null only for the one eligible pending native `turn/start` whose window
   * the private capture edge may hold items for. Never a provider field.
   */
  readonly evidenceToken: number | null;
}

/** Where one generation's projections go, in the order they are appended. */
export interface RelayProjectionLog {
  append(projection: NativeCodexTuiRelayProjection): void;
  /** The sequence of the generation's last appended event; 0 before the first. */
  position(): number;
}

/**
 * Turns one connection generation's decoded JSON-RPC messages into the closed
 * metadata union. It retains only bounded ids, method names, and flags, and it
 * is the only place in the relay that reads a payload at all.
 */
export class RelayTrafficCorrelation {
  readonly #log: RelayProjectionLog;
  /** The private capture edge, or null when this relay was started without one. */
  readonly #rootEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null;
  /** #1220: the owner's private accepted-steer sink, or null when absent. */
  readonly #acceptedUserSteer: ((threadId: string, turnId: string) => void) | null;
  /**
   * #1220: correlation key of each pending ordinary native `turn/steer` to its
   * own string thread and expected turn ids. Bounded; no input is retained.
   */
  readonly #pendingUserSteers = new Map<string, { readonly threadId: string; readonly turnId: string }>();
  readonly #pendingTuiRequests = new Map<string, PendingTuiRequest>();
  // One selection on this genuine TUI connection. Keep model metadata outside
  // the event stream so a settings change cannot affect callback sequencing.
  #peerThreadId: string | undefined;
  #peerModel: string | undefined;

  /**
   * The latest successful exact, non-helper `thread/resume` of this generation
   * whose response carried a readable `turnsBackwardsCursor`: the thread and a
   * digest of that cursor only. Consumed by the first matching anchored
   * `thread/turns/list` request, and replaced by any later resume success.
   */
  #resumeAnchor: { readonly threadId: string; readonly cursorDigest: string } | null = null;
  /** Monotonic private token for provisional capture windows. Never a wire value. */
  #nextEvidenceToken = 0;
  readonly #pendingInputRequests = new Map<string, NativeCodexTuiRelayInputRequestMethod>();
  /**
   * #911: correlation keys of open backend requests OUTSIDE the operator
   * allowlist (bounded), so the TUI's positively matched replies to them stay
   * harmless. Once a request could not be keyed or retained here, an unmatched
   * reply can no longer be told apart from one, so it is reported as uncertain.
   */
  readonly #pendingOtherServerRequests = new Set<string>();
  #otherServerRequestsUnbounded = false;
  /**
   * #911: every backend request id this generation projected or forwarded
   * (bounded by {@link MAX_SEEN_SERVER_REQUEST_IDS}, never evicted: an evicted
   * id could make a duplicate reply look fresh). Ids only, no content.
   */
  readonly #seenServerRequestIds = new Set<string>();
  /**
   * Close completeness only: correlation keys of genuine-generation requests
   * still awaiting their answer, client to backend and backend to client
   * (bounded). Any request it cannot key or retain latches `#inFlightUnbounded`.
   */
  readonly #inFlightClientRequests = new Set<string>();
  readonly #inFlightServerRequests = new Set<string>();
  #inFlightUnbounded = false;
  #genuineInitializeObserved = false;
  /** #682: correlation key of the genuine `initialize` request until its response is seen. */
  #pendingInitializeKey: string | null = null;
  /**
   * #682: a client request (or an unreadable client frame, which may be one)
   * was observed before the genuine initialize. Its id could own the reply the
   * tap would otherwise credit to the genuine initialize, so no proof is made.
   */
  #clientRequestBeforeGenuine = false;
  /**
   * Any decoded or unreadable client frame (request, notification, or reply)
   * arrived before the genuine initialize. Such a prelude reached the backend
   * unprojected, so this connection's initialize is never `correlated`.
   */
  #clientFrameBeforeGenuine = false;

  constructor(
    log: RelayProjectionLog,
    rootEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null,
    acceptedUserSteer: ((threadId: string, turnId: string) => void) | null,
  ) {
    this.#log = log;
    this.#rootEdge = rootEdge;
    this.#acceptedUserSteer = acceptedUserSteer;
  }

  observeClientToBackend(text: string, isWellFormedText: () => boolean): void {
    const message = parseJsonMessage(text);
    if (message === null) {
      // #682: an unreadable client frame may be a request reusing any id, so it
      // makes the initialize reply unattributable (before or while pending).
      if (!this.#genuineInitializeObserved) {
        this.#clientRequestBeforeGenuine = true;
        this.#clientFrameBeforeGenuine = true;
      } else this.#withholdInitializeProof();
      // A decoded message this tap cannot read is a coverage loss. It is
      // reported with a fixed, payload-free reason; forwarding is unaffected.
      this.#log.append({ kind: "metadata-unavailable", scope: "message", reason: "json-unreadable" });
      return;
    }
    const method = message.method;
    if (typeof method === "string") {
      if (!this.#genuineInitializeObserved) {
        // Until this connection identifies itself as the native TUI, nothing it
        // sends is metadata. Only the identifying frame is examined.
        if (method === "initialize") this.#handleInitialize(message, isWellFormedText);
        // #682: any other earlier request could own the genuine reply's id.
        if (!this.#genuineInitializeObserved && message.id !== undefined) this.#clientRequestBeforeGenuine = true;
        if (this.#genuineInitializeObserved) this.#trackInFlight(this.#inFlightClientRequests, message.id);
        else this.#clientFrameBeforeGenuine = true;
        return;
      }
      if (message.id === undefined) return; // A TUI notification carries no projection.
      this.#trackInFlight(this.#inFlightClientRequests, message.id);
      // #682: a later client request reusing the pending initialize id makes
      // the eventual reply unattributable.
      const reused = idKeyOf(message.id);
      if (reused !== null && reused.key === this.#pendingInitializeKey) this.#withholdInitializeProof();
      this.#handleTuiRequest(method, message, isWellFormedText);
      return;
    }
    if (!this.#genuineInitializeObserved) {
      this.#clientFrameBeforeGenuine = true;
      return;
    }
    if (message.id !== undefined) {
      this.#settleInFlight(this.#inFlightServerRequests, message.id);
      this.#handleTuiReply(message, isWellFormedText);
    }
  }

  /**
   * Close completeness only: whether every request of this genuine generation
   * was answered and nothing before the genuine initialize could have been a
   * request. Projection loss is tracked by the generation observation, not here.
   */
  quiescent(): boolean {
    return this.#genuineInitializeObserved && !this.#clientRequestBeforeGenuine && !this.#inFlightUnbounded
      && this.#inFlightClientRequests.size === 0 && this.#inFlightServerRequests.size === 0;
  }

  peerModel(threadId: string): string | undefined {
    return !this.#inFlightUnbounded && this.#peerThreadId === threadId ? this.#peerModel : undefined;
  }

  // This ledger is populated even when automatic review is off. Check every
  // outstanding start, since a reply to one need not resolve a second one.
  peerTurnStartClear(threadId: string): boolean {
    if (!this.#genuineInitializeObserved || this.#inFlightUnbounded) return false;
    for (const request of this.#pendingTuiRequests.values()) {
      if (request.origin === "turn-start" && (request.threadId === null || request.threadId === threadId)) return false;
    }
    return true;
  }

  /** A full correlation window retired its oldest entry, so a later reply can go unpaired. */
  #reportOverflow(): void {
    this.#log.append({ kind: "metadata-unavailable", scope: "connection", reason: "correlation-overflow" });
  }

  #trackInFlight(requests: Set<string>, id: unknown): void {
    if (id === undefined) return;
    const key = idKeyOf(id);
    if (key === null || this.#inFlightUnbounded) {
      this.#inFlightUnbounded = true;
      return;
    }
    if (requests.has(key.key) || requests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS) {
      // A reused id or an overflow leaves an answer this tap cannot pair.
      this.#inFlightUnbounded = true;
      return;
    }
    requests.add(key.key);
  }

  #settleInFlight(requests: Set<string>, id: unknown): void {
    const key = idKeyOf(id);
    if (key !== null) requests.delete(key.key);
  }

  observeBackendToClient(text: string, isWellFormedText: () => boolean): void {
    // Frames from a connection that never ran a genuine TUI `initialize` are
    // foreign: they are forwarded, but they are never metadata.
    if (!this.#genuineInitializeObserved) return;
    const message = parseJsonMessage(text);
    if (message === null) {
      this.#log.append({ kind: "metadata-unavailable", scope: "message", reason: "json-unreadable" });
      return;
    }
    const method = message.method;
    if (typeof method === "string") {
      this.#observePeerModel(method, message, isWellFormedText);
      // The private capture edge classifies BEFORE the legacy request/notification
      // split. Behind that split, a backend frame that carries an `id` is routed
      // down the request path and never reaches a private envelope check at all —
      // so an unreadable `turn/completed` of that shape could leave a held batch
      // to flush and later items to publish for a turn that may have ended.
      // Neither legacy branch is changed: both still see exactly what they saw
      // before, and the forwarded bytes are untouched.
      if (this.#rootEdge !== null) this.#observeRootEdge(method, message, isWellFormedText);
      if (message.id === undefined) this.#handleServerNotification(method, message);
      else {
        this.#trackInFlight(this.#inFlightServerRequests, message.id);
        this.#handleServerRequest(method, message);
      }
      return;
    }
    if (message.id === undefined) return;
    this.#settleInFlight(this.#inFlightClientRequests, message.id);
    const key = idKeyOf(message.id);
    if (key === null) return;
    if (this.#pendingInitializeKey !== null && key.key === this.#pendingInitializeKey) {
      // #682: the backend's own answer to the genuine initialize. Only the
      // stable version triple crosses the boundary; the raw userAgent, the
      // originator, and every other result field are dropped here.
      this.#pendingInitializeKey = null;
      // Only a valid success envelope (the callback transport's own rules: no
      // `method`, `jsonrpc` absent or exactly "2.0", no `error`) can carry the
      // proof; anything else projects the event without a version.
      const success = message.method === undefined
        && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && message.error === undefined
        // The reply's original bytes must be a well-formed text message: a
        // replaced invalid sequence must never survive into a proof.
        && isWellFormedText();
      const backendVersion = success ? readNativeCodexBackendUserAgentVersion(message.result) : null;
      const correlated = success && message.result !== undefined && !this.#clientFrameBeforeGenuine;
      this.#log.append({
        kind: "backend-initialize",
        ...(backendVersion === null ? {} : { backendVersion }),
        ...(correlated ? { correlated: true as const } : {}),
      });
      return;
    }
    if (this.#acceptedUserSteer !== null) this.#observeUserSteerReply(key.key, message, isWellFormedText);
    const pending = this.#pendingTuiRequests.get(key.key);
    if (pending === undefined) return;
    this.#pendingTuiRequests.delete(key.key);
    if (message.error !== undefined) {
      // An errored turn/start admits nothing: whatever was held for its window
      // is dropped rather than flushed into a turn that never started.
      this.#resolveEvidenceRequest(pending, null);
      return;
    }

    if (pending.origin === "resume-anchor-list") {
      // Only a genuine success envelope on well-formed text can name the anchor,
      // and never once any request id was reused or overflowed this
      // generation's correlation: the reply might answer another request.
      if (this.#inFlightUnbounded || pending.threadId === null || message.method !== undefined
        || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") || !isWellFormedText()) {
        return;
      }
      const data = nestedValue(message.result, ["data"]);
      // The proof relies on the page having loaded no item at all: a page that
      // carries any item (a question among them) proves nothing here.
      if (!Array.isArray(data) || data.length === 0 || !isRecord(data[0])
        || data.some((turn) => !isRecord(turn) || !Array.isArray(turn.items) || turn.items.length !== 0)) return;
      const first = data[0];
      const turnId = typeof first.id === "string" ? readBoundedId(first.id) : null;
      const status = first.status;
      if (turnId === null || !isTurnStatus(status)) return;
      this.#log.append({ kind: "resume-anchor-turn", threadId: pending.threadId, turnId, status });
      return;
    }

    if (pending.origin === "turn-start") {
      // The work target is the request's OWN threadId paired with the turn the
      // backend returned. It is not a root selection.
      if (pending.threadId === null) {
        this.#resolveEvidenceRequest(pending, null);
        return;
      }
      const rawTurnId = nestedValue(message.result, ["turn", "id"]);
      const turnId = readBoundedId(rawTurnId);
      if (turnId === null) {
        this.#resolveEvidenceRequest(pending, null);
        return;
      }
      this.#log.append({
        kind: "turn-work-target",
        requestIdKind: isHelperRequestId(pending.idText) ? "native-helper" : "native",
        threadId: pending.threadId,
        turnId,
        requestAfterSequence: pending.afterSequence,
      });
      // The binder's own metadata semantics are UNCHANGED above. The private
      // evidence window is held to a stricter proof than the binder is: a
      // success envelope must be a genuine response (no `method`), carry a real
      // string turn id, and arrive on well-formed text. Anything less binds the
      // binder as before but admits no evidence.
      this.#resolveEvidenceRequest(pending, pending.evidenceToken !== null
        && typeof rawTurnId === "string"
        && message.method === undefined
        && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && isWellFormedText()
        ? turnId
        : null);
      return;
    }

    const threadId = readBoundedId(nestedValue(message.result, ["thread", "id"]));
    if (threadId === null) return;
    const parentThreadId = readBoundedId(nestedValue(message.result, ["parentThreadId"]))
      ?? readBoundedId(nestedValue(message.result, ["thread", "parentThreadId"]));
    const ephemeral = nestedValue(message.result, ["thread", "ephemeral"]);
    if (!isHelperRequestId(pending.idText) && parentThreadId === null && ephemeral !== true) {
      // Replace even for a new visit to the same id. Only the app-server's
      // successful start/resume/fork response can seed that visit.
      this.#peerThreadId = undefined;
      this.#peerModel = undefined;
      if (message.method === undefined && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && isWellFormedText() && nestedValue(message.result, ["thread", "id"]) === threadId
        && (pending.origin !== "thread-resume" || pending.threadId === threadId)) {
        this.#peerThreadId = threadId;
        this.#peerModel = nativePeerModel(nestedValue(message.result, ["model"]));
      }
    }
    let threadStatus: NativeCodexTuiRelayThreadStatus | undefined;
    if (pending.origin === "thread-resume") {
      const status = nestedValue(message.result, ["thread", "status", "type"]);
      if (isThreadStatus(status)) threadStatus = status;
      // Any later resume success replaces the anchor. Only an exact, native
      // resume on well-formed text with a genuine success envelope keeps one.
      // Only the item-free (`excludeTurns`) resume shape keeps an anchor.
      const resumeTurns = nestedValue(message.result, ["thread", "turns"]);
      const digest = !isHelperRequestId(pending.idText) && pending.threadId === threadId
        && Array.isArray(resumeTurns) && resumeTurns.length === 0
        && message.method === undefined && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && isWellFormedText()
        ? cursorDigest(nestedValue(message.result, ["turnsBackwardsCursor"]))
        : null;
      this.#resumeAnchor = digest === null ? null : { threadId, cursorDigest: digest };
    }
    this.#log.append({
      kind: "thread-candidate",
      origin: pending.origin,
      requestIdKind: isHelperRequestId(pending.idText) ? "native-helper" : "native",
      threadId,
      // The requested thread is the request's own captured `params.threadId`,
      // correlated to THIS success only; an error response projected nothing
      // above. A thread/start carries no requested thread.
      ...(pending.origin !== "thread-start" && pending.threadId !== null ? { requestedThreadId: pending.threadId } : {}),
      ...(parentThreadId === null ? {} : { parentThreadId }),
      ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
      ...(threadStatus === undefined ? {} : { threadStatus }),
    });
  }

  #observePeerModel(method: string, message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    if (this.#peerThreadId === undefined) return;
    const params = isRecord(message.params) ? message.params : undefined;
    if (method === "thread/settings/updated") {
      // The subscribed TUI sees effective settings even between turns.
      const threadId = providerNotificationId(params?.threadId);
      if (threadId !== null && threadId !== this.#peerThreadId) return;
      this.#peerModel = threadId !== null && message.id === undefined
        && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && message.error === undefined && message.result === undefined && isWellFormedText()
        ? nativePeerModel(nestedValue(params, ["threadSettings", "model"])) : undefined;
    } else if (params?.threadId === this.#peerThreadId && (method === "thread/closed"
      || method === "thread/deleted" || method === "thread/archived"
      || (method === "thread/status/changed" && nestedValue(params, ["status", "type"]) === "notLoaded"))) {
      this.#peerThreadId = undefined;
      this.#peerModel = undefined;
    }
  }

  #handleInitialize(message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    // The genuine native TUI is identified by BOTH its client name and the
    // human-approval capability it asks for. A client that omits the capability
    // or sets it false stays unclassified: no gate, no session metadata.
    const params = isRecord(message.params) ? message.params : null;
    const clientInfo = params !== null && isRecord(params.clientInfo) ? params.clientInfo : null;
    const clientName = clientInfo !== null && typeof clientInfo.name === "string" ? clientInfo.name : null;
    if (clientName !== NATIVE_CODEX_TUI_RELAY_GENUINE_CLIENT_NAME) return;
    const capabilities = params !== null && isRecord(params.capabilities) ? params.capabilities : null;
    if (capabilities === null || capabilities.requiredHumanApproval !== true) return;
    this.#genuineInitializeObserved = true;
    // #682: the response to exactly this request is the backend's own
    // handshake answer. A request without a bounded id correlates nothing.
    this.#pendingInitializeKey = idKeyOf(message.id)?.key ?? null;
    // The genuine-tui-initialize event itself is emitted below; a withheld
    // proof is projected right after it so the consumer's fence holds.
    // A genuine initialize whose own bytes were not a well-formed text message
    // keeps its existing metadata role but can never anchor a version proof.
    // Likewise a request whose JSON-RPC version is present but not "2.0", or
    // that also carries response fields, is not a valid initialize request.
    const ambiguous = this.#clientRequestBeforeGenuine || !isWellFormedText()
      || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0")
      || message.result !== undefined || message.error !== undefined;
    this.#log.append({
      kind: "genuine-tui-initialize",
      clientName,
      // Always true: the capability is part of what makes this initialize
      // genuine, and the event is only emitted when it was requested.
      humanApprovalRequired: true,
    });
    if (ambiguous) this.#withholdInitializeProof();
  }

  /**
   * #682: the genuine initialize's reply can no longer be attributed to it
   * alone. Its correlation is retired and an explicit version-less
   * `backend-initialize` is projected once, so a consumer records "no proof"
   * instead of crediting whichever reply arrives with that id.
   */
  #withholdInitializeProof(): void {
    if (this.#pendingInitializeKey === null) return;
    this.#pendingInitializeKey = null;
    this.#log.append({ kind: "backend-initialize" });
  }

  #handleTuiRequest(
    method: string,
    message: Record<string, unknown>,
    isWellFormedText: () => boolean,
  ): void {
    if (this.#peerThreadId !== undefined && (method === "turn/start" || method === "thread/settings/update"
      || method === "turn/settings/update") && isRecord(message.params) && message.params.threadId === this.#peerThreadId) {
      // A differing override makes the previous label unsafe on backends
      // without settings notifications. Client intent never supplies a label.
      const direct = message.params.model;
      const collaboration = nestedValue(message.params, ["collaborationMode", "settings", "model"]);
      if ((direct != null && direct !== this.#peerModel) || (collaboration != null && collaboration !== this.#peerModel)) {
        this.#peerModel = undefined;
      }
    }
    if (MODEL_INPUT_TUI_REQUEST_METHODS.has(method)) this.#handleModelInputRequest(message, isWellFormedText);
    if (method === "turn/steer" && this.#acceptedUserSteer !== null) this.#trackUserSteerRequest(message, isWellFormedText);
    // Captured after this request's own input projection only: an accepted
    // start may clear the uncertainty its own submission projected, but any
    // later frame's evidence (its own interrupt projection below included)
    // has a greater sequence.
    const afterSequence = this.#log.position();
    if (method === "turn/interrupt") this.#handleInterruptRequest(message);
    const origin = PROJECTED_TUI_REQUEST_METHODS.get(method);
    const key = idKeyOf(message.id);
    if (key === null) return;
    // An id REUSED by a later frame settles whatever the earlier owner of that
    // id was, so a token can never outlive the request that earned it — even if
    // the reusing frame is one this tap otherwise ignores.
    const previous = this.#pendingTuiRequests.get(key.key);
    if (previous !== undefined && previous.evidenceToken !== null) {
      this.#resolveEvidenceRequest(previous, null);
      this.#pendingTuiRequests.set(key.key, { ...previous, evidenceToken: null });
    }
    if (method === "initialize") return;
    if (method === "thread/turns/list") {
      // Only a well-formed request can be the anchored read.
      if ((message.jsonrpc === undefined || message.jsonrpc === "2.0")
        && message.result === undefined && message.error === undefined && isWellFormedText()) {
        this.#handleTurnsListRequest(key, message, afterSequence);
      }
      return;
    }
    if (origin === undefined) return;
    const params = isRecord(message.params) ? message.params : null;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    if (this.#pendingTuiRequests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS) {
      // Retire the oldest fact. It is never reported as having completed.
      const oldest = this.#pendingTuiRequests.keys().next();
      if (!oldest.done) this.#pendingTuiRequests.delete(oldest.value);
      this.#reportOverflow();
    }
    /**
     * A provisional capture window is earned, not assumed: exactly one eligible
     * NATIVE (never helper) `turn/start` on a thread this frame itself names,
     * on a well-formed text frame, with nothing already pending under that id,
     * and only when a private edge actually exists to be told. Anything else
     * gets no token, so an item on that thread simply cannot be held for it.
     */
    const evidenceToken = this.#rootEdge !== null
      && origin === "turn-start"
      && previous === undefined
      && threadId !== null
      // The thread must be a string the provider actually named: a coerced
      // number is not proof of the thread this window belongs to.
      && typeof params?.threadId === "string"
      && !isHelperRequestId(key.text)
      && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
      && message.result === undefined
      && message.error === undefined
      && isWellFormedText()
      ? ++this.#nextEvidenceToken
      : null;
    this.#pendingTuiRequests.set(key.key, { origin, idText: key.text, threadId, afterSequence, evidenceToken });
    // The window opens the moment the request is SEEN, so the capture can bind
    // it to the selection and connection that witnessed it. A request that
    // predates the current selection therefore never gains authority over it.
    if (evidenceToken !== null && threadId !== null) {
      this.#rootEdge?.({ kind: "turn-start-open", token: evidenceToken, threadId });
    }
  }

  /**
   * Correlate a client `thread/turns/list` only when it is anchored on this
   * generation's latest exact resume: the same string thread id, a `desc`
   * direction, and exactly that resume's cursor (by digest). The anchor is
   * consumed by the request, so a later list (another page, a refresh, a retry)
   * never re-reads it. Any other list is forwarded untouched and never tracked.
   */
  #handleTurnsListRequest(
    key: { readonly key: string; readonly text: string },
    message: Record<string, unknown>,
    afterSequence: number,
  ): void {
    const anchor = this.#resumeAnchor;
    if (anchor === null || isHelperRequestId(key.text)) return;
    const params = isRecord(message.params) ? message.params : null;
    if (params === null || typeof params.threadId !== "string" || params.threadId !== anchor.threadId
      || params.itemsView !== "notLoaded"
      || params.sortDirection !== "desc" || cursorDigest(params.cursor) !== anchor.cursorDigest) {
      return;
    }
    this.#resumeAnchor = null;
    if (this.#pendingTuiRequests.has(key.key)) return;
    if (this.#pendingTuiRequests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS) {
      const oldest = this.#pendingTuiRequests.keys().next();
      if (!oldest.done) this.#pendingTuiRequests.delete(oldest.value);
      this.#reportOverflow();
    }
    this.#pendingTuiRequests.set(key.key, {
      origin: "resume-anchor-list", idText: key.text, threadId: anchor.threadId, afterSequence, evidenceToken: null,
    });
  }

  /**
   * Settle one request's provisional window on the private edge, exactly once.
   * `turnId` is the turn the backend returned; `null` means this window admits
   * nothing, and anything held for it is dropped by the capture.
   */
  #resolveEvidenceRequest(pending: PendingTuiRequest, turnId: string | null): void {
    if (pending.evidenceToken === null) return;
    this.#rootEdge?.({ kind: "turn-start-resolution", token: pending.evidenceToken, turnId });
  }

  /**
   * The one token whose window an item on this thread could belong to. Ambiguity
   * is refusal: two eligible turn-starts on one thread prove nothing about which
   * one an item belongs to, so neither gets a window.
   */
  #pendingEvidenceToken(threadId: string): number | undefined {
    let token: number | undefined;
    for (const request of this.#pendingTuiRequests.values()) {
      if (request.origin !== "turn-start" || request.threadId !== threadId) continue;
      if (token !== undefined || request.evidenceToken === null) return undefined;
      token = request.evidenceToken;
    }
    return token;
  }

  /**
   * Project an ordinary model-input submission at the moment the client frame
   * is observed. No correlation is registered: the backend's acknowledgement or
   * error never changes what the TUI already did to its local queue, and a
   * question arriving after this frame is a post-submission question.
   */
  #handleModelInputRequest(message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    const key = idKeyOf(message.id);
    if (key === null) return;
    const params = isRecord(message.params) ? message.params : null;
    const input = classifyTuiModelInput(params === null ? undefined : params.input);
    if (input === "none" || input === "question-answer") return;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    let steerTurnId: string | null = null;
    if (input === "ordinary" && message.method === "turn/steer"
      && typeof params?.threadId === "string" && threadId !== null
      && typeof params.expectedTurnId === "string" && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
      && message.result === undefined && message.error === undefined && isWellFormedText()) {
      steerTurnId = readBoundedId(params.expectedTurnId);
    }
    this.#log.append({
      kind: "ordinary-input",
      requestIdKind: isHelperRequestId(key.text) ? "native-helper" : "native",
      ...(threadId === null ? {} : { threadId }),
      ...(steerTurnId === null ? {} : { steerTurnId }),
    });
  }

  /**
   * #1220: correlate one ordinary native `turn/steer` request with its own
   * reply. Only the string thread and expected turn ids are kept; the input is
   * classified transiently and dropped. Anything this generation can no longer
   * pair exactly (a reused or overflowed id) is never registered.
   */
  #trackUserSteerRequest(message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    const key = idKeyOf(message.id);
    if (key === null || isHelperRequestId(key.text)) return;
    if (this.#inFlightUnbounded) {
      this.#pendingUserSteers.clear();
      return;
    }
    if (this.#pendingUserSteers.has(key.key)
      || this.#pendingUserSteers.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS) return;
    const params = isRecord(message.params) ? message.params : null;
    if (params === null || typeof params.threadId !== "string" || typeof params.expectedTurnId !== "string") return;
    if ((message.jsonrpc !== undefined && message.jsonrpc !== "2.0")
      || message.result !== undefined || message.error !== undefined) return;
    const threadId = readBoundedId(params.threadId);
    const turnId = readBoundedId(params.expectedTurnId);
    if (threadId === null || turnId === null) return;
    if (classifyTuiModelInput(params.input) !== "ordinary" || !isWellFormedText()) return;
    const content = readSingleUserText(params.input);
    if (content.kind === "text" && !isUserGuidance({ backend: "codex", prompt: content.text })) return;
    this.#pendingUserSteers.set(key.key, { threadId, turnId });
  }

  /**
   * #1220: settle a pending steer on its own reply, signalling only an exact
   * acceptance onto the expected turn. Any reply retires the entry, so a
   * duplicate reply finds nothing.
   */
  #observeUserSteerReply(key: string, message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    const steer = this.#pendingUserSteers.get(key);
    if (steer === undefined) return;
    this.#pendingUserSteers.delete(key);
    if (this.#inFlightUnbounded) {
      // A reused or overflowed id makes this reply unattributable.
      this.#pendingUserSteers.clear();
      return;
    }
    if (message.method !== undefined || message.error !== undefined
      || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0")) return;
    const result = message.result;
    if (!isRecord(result) || typeof result.turnId !== "string" || result.turnId !== steer.turnId) return;
    if (!isWellFormedText()) return;
    this.#acceptedUserSteer?.(steer.threadId, steer.turnId);
  }

  /**
   * Project a client stop request at the moment its frame is observed. No
   * correlation is registered and the acknowledgement adds nothing: the stop
   * was requested whether or not the backend later accepts it. An unbounded
   * request id is still a request; it is simply not labelled as a helper.
   */
  #handleInterruptRequest(message: Record<string, unknown>): void {
    const key = idKeyOf(message.id);
    const params = isRecord(message.params) ? message.params : null;
    this.#log.append({
      kind: "turn-interrupt-request",
      requestIdKind: key !== null && isHelperRequestId(key.text) ? "native-helper" : "native",
      ...(params === null ? {} : readThreadTurnIds(params)),
    });
  }

  #handleTuiReply(message: Record<string, unknown>, isWellFormedText: () => boolean): void {
    // The TUI replying to a server request is the only reply this relay reports,
    // and only because it first observed that server request. Its content is
    // never read: only the envelope's shape decides whether it answered.
    const key = idKeyOf(message.id);
    const method = key === null ? undefined : this.#pendingInputRequests.get(key.key);
    if (key === null || method === undefined) {
      // A positively matched reply to an open non-operator request is harmless.
      if (key !== null && this.#pendingOtherServerRequests.delete(key.key)) return;
      // #911: anything else may answer (or drop) operator input this relay
      // cannot name: unbalanced, foreign, duplicate, or unreadable.
      this.#log.append({ kind: "input-uncertain", reason: "reply-unmatched" });
      return;
    }
    this.#pendingInputRequests.delete(key.key);
    const hasResult = message.result !== undefined;
    const error = message.error;
    const hasError = error !== undefined;
    // A real JSON-RPC error still answers the request; `error: null` or a
    // malformed error object does not, and neither does a frame with `method`.
    const validError = !hasError
      || (isRecord(error) && Number.isSafeInteger(error.code) && typeof error.message === "string");
    if (message.method !== undefined || hasResult === hasError || !validError
      || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") || !isWellFormedText()) {
      // #911: not a well-formed answer, so nothing proves the operator answered.
      // The doubt is about this one matched request: it keeps its correlation,
      // so its own thread attribution survives.
      this.#log.append({
        kind: "input-uncertain", reason: "reply-malformed", requestId: key.text, requestIdType: idTypeOf(key), method,
      });
      return;
    }
    this.#log.append({
      kind: "input-response",
      forwardingPending: true,
      requestId: key.text,
      requestIdType: idTypeOf(key),
      method,
      hasError,
    });
  }

  #handleServerRequest(method: string, message: Record<string, unknown>): void {
    // Only the allowlisted human-input/approval methods are operator input.
    // Everything else the backend may request is forwarded untouched and is
    // never projected; its key is kept (#911) only so the TUI's reply to it
    // is recognized as harmless.
    const key = idKeyOf(message.id);
    const ambiguous = key !== null
      && (this.#pendingInputRequests.has(key.key) || this.#pendingOtherServerRequests.has(key.key));
    // #911: generation id history, so an operator request is admitted only
    // with an id never used before on this generation.
    const reused = key !== null && this.#seenServerRequestIds.has(key.key);
    const historyHasRoom = this.#seenServerRequestIds.size < MAX_SEEN_SERVER_REQUEST_IDS;
    if (key !== null && historyHasRoom && !reused) this.#seenServerRequestIds.add(key.key);
    if (!PROJECTED_INPUT_REQUEST_METHODS.has(method)) {
      if (ambiguous) {
        // A reply to this id could no longer be attributed to one request.
        this.#log.append({ kind: "input-uncertain", reason: "request-ambiguous" });
        return;
      }
      if (key === null || this.#pendingOtherServerRequests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS) {
        this.#otherServerRequestsUnbounded = true;
        return;
      }
      if (!this.#otherServerRequestsUnbounded) this.#pendingOtherServerRequests.add(key.key);
      return;
    }
    const inputMethod = method as NativeCodexTuiRelayInputRequestMethod;
    if (key === null || (!reused && !historyHasRoom)) {
      // #911: the TUI may show this operator request, but no reply could be
      // correlated with it (no key), or its id cannot be proved fresh. Never
      // silently forwarded as if nothing waited.
      this.#log.append({ kind: "input-uncertain", reason: "request-uncorrelated" });
      return;
    }
    if (ambiguous || reused) {
      // A late duplicate of an earlier reply to this id could look like its answer.
      this.#log.append({ kind: "input-uncertain", reason: "request-ambiguous" });
      return;
    }
    const params = isRecord(message.params) ? message.params : null;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    if (this.#pendingInputRequests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS) {
      const oldest = this.#pendingInputRequests.keys().next();
      if (!oldest.done) this.#pendingInputRequests.delete(oldest.value);
      this.#reportOverflow();
    }
    this.#pendingInputRequests.set(key.key, inputMethod);
    this.#log.append({
      kind: "input-request",
      requestId: key.text,
      requestIdType: idTypeOf(key),
      method: inputMethod,
      ...(threadId === null ? {} : { threadId }),
    });
  }

  #handleServerNotification(method: string, message: Record<string, unknown>): void {
    // Shared metadata handling is unchanged. The private capture edge is no
    // longer projected here: it now classifies ahead of the legacy
    // request/notification split, so an id-bearing frame cannot bypass it.
    if (method === "turn/completed") {
      this.#handleTurnCompleted(message);
      return;
    }
    if (method === "turn/started") {
      this.#handleTurnStarted(message);
      return;
    }
    if (method === "thread/status/changed") {
      const params = isRecord(message.params) ? message.params : null;
      const threadId = params === null ? null : readBoundedId(params.threadId);
      const status = params === null ? undefined : nestedValue(params.status, ["type"]);
      this.#log.append({
        kind: "thread-status",
        ...(threadId === null ? {} : { threadId }),
        ...(isThreadStatus(status) ? { status } : {}),
      });
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const params = isRecord(message.params) ? message.params : null;
    if (params === null) return;
    const item = isRecord(params.item) ? params.item : null;
    if (item === null) return;
    this.#handleItemPhase(method, params, item);
    // Async questions are registered by the native TUI from the COMPLETED item
    // only (a started item may already carry them but is not yet drawn), and
    // a reply is acknowledged only by the backend's committed user item.
    if (method === "item/completed") {
      if (item.type === "agentMessage") this.#handleAsyncQuestions(params, item);
      else if (item.type === "userMessage") this.#handleAsyncQuestionReply(params, item);
    }
  }

  #handleTurnCompleted(message: Record<string, unknown>): void {
    const params = isRecord(message.params) ? message.params : null;
    if (params === null) {
      this.#emitTurnLifecycleUnreadable("turn/completed", null);
      return;
    }
    const threadId = readBoundedId(params.threadId);
    const turn = isRecord(params.turn) ? params.turn : null;
    if (threadId === null || turn === null) {
      this.#emitTurnLifecycleUnreadable("turn/completed", threadId);
      return;
    }
    const turnId = readBoundedId(turn.id);
    const status = turn.status;
    if (turnId === null) {
      this.#emitTurnLifecycleUnreadable("turn/completed", threadId);
      return;
    }
    // `inProgress` and any unknown status are not terminal and retire nothing.
    // An unknown status is still a lifecycle gap: it might be a terminal.
    if (status !== "completed" && status !== "interrupted" && status !== "failed") {
      if (status !== "inProgress") this.#emitTurnLifecycleUnreadable("turn/completed", threadId);
      return;
    }
    this.#log.append({ kind: "turn-terminal", threadId, turnId, status });
  }

  #handleTurnStarted(message: Record<string, unknown>): void {
    const params = isRecord(message.params) ? message.params : null;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    const turnId = params === null ? null : readBoundedId(nestedValue(params.turn, ["id"]));
    if (threadId === null || turnId === null) {
      this.#emitTurnLifecycleUnreadable("turn/started", threadId);
      return;
    }
    this.#log.append({ kind: "turn-started", threadId, turnId });
  }

  #emitTurnLifecycleUnreadable(method: "turn/started" | "turn/completed", threadId: string | null): void {
    this.#log.append({ kind: "turn-lifecycle-unreadable", method, ...(threadId === null ? {} : { threadId }) });
  }

  #handleAsyncQuestions(params: Record<string, unknown>, item: Record<string, unknown>): void {
    const questions = item.questions;
    // An ordinary agent message carries no questions at all.
    if (questions === undefined || questions === null) return;
    const envelope = readThreadTurnIds(params);
    const count = readAsyncQuestionCount(questions);
    // The native question key embeds the item id verbatim, so only a bounded
    // string id can name a question.
    const itemId = typeof item.id === "string" ? readBoundedId(item.id) : null;
    if (item.delivery !== "async" || count === null || itemId === null) {
      // Question metadata this tap cannot read in full is a gap, never "none".
      // A readable item id scopes the gap to that one item.
      this.#log.append({
        kind: "async-input-unreadable",
        source: "questions",
        ...(itemId === null ? {} : { itemId }),
        ...envelope,
      });
      return;
    }
    // A complete empty list is projected too: the native queue ignores it, but
    // it is authoritative evidence about that one item's question set.
    this.#log.append({ kind: "async-questions", itemId, questionCount: count, ...envelope });
  }

  #handleAsyncQuestionReply(params: Record<string, unknown>, item: Record<string, unknown>): void {
    const envelope = readThreadTurnIds(params);
    const content = readSingleUserText(item.content);
    if (content.kind === "unreadable") {
      // An unreadable committed user item could have hidden a reply.
      this.#log.append({ kind: "async-input-unreadable", source: "user-input", ...envelope });
      return;
    }
    if (content.kind === "not-reply") return;
    const answers = parseAsyncQuestionReplyIds(content.text);
    if (answers === null || answers.length === 0) return;
    this.#log.append({ kind: "async-question-reply", answers: Object.freeze(answers), ...envelope });
  }

  #handleItemPhase(method: string, params: Record<string, unknown>, item: Record<string, unknown>): void {
    // The provider discriminates item payloads with the serde tag `type`; the
    // projection key stays the closed `itemKind`.
    const itemType = typeof item.type === "string" ? item.type : null;
    if (itemType === null || !PROJECTED_ITEM_TYPES.has(itemType)) return;
    const itemId = readBoundedId(item.id);
    if (itemId === null) return;
    const toolCategory = PROJECTED_ITEM_TYPES.get(itemType);
    this.#log.append({
      kind: "item-phase",
      phase: method === "item/started" ? "started" : "completed",
      itemKind: itemType,
      itemId,
      ...readThreadTurnIds(params),
      ...(toolCategory === undefined ? {} : { toolCategory }),
    });
  }

  /**
   * The private capture edge for this notification. It reads nothing outside
   * the two item methods and `hook/started`, and it never touches the metadata
   * projections above: the two paths share a decode edge and nothing else.
   *
   * The frame must be a well-formed TEXT message on this path too. A binary
   * opcode, invalid UTF-8, or a non-shortest length coding decodes to text that
   * may contain replacement characters, and such text is never evidence — it is
   * a disclosed `frame-unproven` gap, while the bytes themselves still forward
   * untouched.
   */
  #observeRootEdge(
    method: string,
    message: Record<string, unknown>,
    isWellFormedText: () => boolean,
  ): void {
    if (method !== "item/started" && method !== "item/completed"
      && method !== "hook/started" && method !== "turn/completed") return;
    const edge = this.#rootEdge;
    if (edge === null) return;
    // PRIVATE ENVELOPE PROOF, done here and not inherited from the shared
    // router. Legacy metadata routing and the forwarded bytes are untouched;
    // this lane simply refuses to extract ANY recognized payload from a frame it
    // cannot prove is a genuine JSON-RPC notification.
    if (message.id !== undefined
      || message.result !== undefined
      || message.error !== undefined
      || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0")) {
      if (method === "turn/completed") {
        // Identity can EXCLUDE a foreign terminal, never admit its payload or
        // retire a turn. A frame that fails the envelope test may still name its
        // thread readably, and throwing that away would let a provably foreign
        // terminal disable root capture for this selection.
        const threadId = isWellFormedText() && isRecord(message.params)
          ? providerNotificationId(message.params.threadId)
          : null;
        edge({ kind: "terminal-unproven", threadId });
      } else edge({ kind: "excluded", reason: "envelope-unproven" });
      return;
    }
    const params = isRecord(message.params) ? message.params : null;
    if (params === null) {
      if (method === "turn/completed") {
        // A terminal whose params are unreadable may still be OUR turn's end.
        edge({ kind: "terminal-unproven", threadId: null });
        return;
      }
      // A recognized item method whose params are not an object is a known
      // malformed notification, not an ordinary quiet moment: tell the lane.
      if (method !== "hook/started") edge({ kind: "excluded", reason: "item-shape" });
      return;
    }
    if (method === "turn/completed") {
      // TERMINAL CLASSIFICATION, on this edge and not inherited. Parsing the two
      // ids is not enough to retire a turn: the legacy router additionally
      // requires a status inside its closed terminal set, and reports
      // `turn-lifecycle-unreadable` when the status is absent or unknown. If
      // this branch returned the moment both ids parsed, a root terminal the
      // legacy path refused to treat as terminal would silently leave capture
      // live — and a held batch could then flush, or a later item publish, for a
      // turn that may already have ended.
      //
      // The same well-formed-text gate that guards item notifications applies:
      // a frame with invalid UTF-8 proves nothing here either.
      if (!isWellFormedText()) {
        edge({ kind: "terminal-unproven", threadId: null });
        return;
      }
      const threadId = providerNotificationId(params.threadId);
      const turn = isRecord(params.turn) ? params.turn : null;
      const turnId = turn === null ? null : providerNotificationId(turn.id);
      if (threadId === null || turnId === null) {
        edge({ kind: "terminal-unproven", threadId });
        return;
      }
      const status = (turn as { readonly status?: unknown }).status;
      if (status === "completed" || status === "interrupted" || status === "failed") {
        // A provable terminal: the shared binder retires it, exactly as before.
        return;
      }
      if (status === "inProgress") return; // proven NOT terminal
      // Absent, non-string, or outside the closed set: it may well be our turn's
      // end, and the legacy path already called this unreadable. Fence.
      edge({ kind: "terminal-unproven", threadId });
      return;
    }
    if (method === "hook/started") {
      // A cutoff is a fact about ordering, not a payload: an unproven frame
      // cannot cut anything, so it yields nothing rather than a guess.
      if (!isWellFormedText()) return;
      const notice = readStopHookNotice(params);
      if (notice !== null) edge(notice);
      return;
    }
    if (!isWellFormedText()) {
      edge({ kind: "excluded", reason: "frame-unproven" });
      return;
    }
    const read = readRootItemEnvelope(method, params);
    if (read.kind !== "notice") return;
    const notice = read.notice;
    if (notice.kind !== "item") {
      const token = notice.kind === "excluded" && notice.threadId !== undefined && notice.turnId !== undefined
        ? this.#pendingEvidenceToken(notice.threadId) : undefined;
      edge(notice.kind === "excluded" && token !== undefined ? { ...notice, pendingTurnStartToken: token } : notice);
      return;
    }
    // The window token is attached here, at the edge, and nowhere else: an item
    // whose thread has no single eligible unanswered turn/start arrives without
    // one, and the capture cannot hold it.
    const token = this.#pendingEvidenceToken(notice.item.envelope.threadId);
    edge(token === undefined
      ? notice
      : {
        kind: "item",
        item: { ...notice.item, envelope: { ...notice.item.envelope, pendingTurnStartToken: token } },
      });
  }
}
