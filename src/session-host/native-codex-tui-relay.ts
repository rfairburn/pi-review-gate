/**
 * Private, authenticated relay between the genuine native Codex TUI and ONE
 * owned app-server backend, with a PASSIVE WebSocket frame metadata tap.
 *
 * ## Why a relay exists
 *
 * A hosted native Codex row needs correlated provider facts about its own live
 * TUI session: which thread that TUI actually started or resumed, which turn a
 * `turn/start` opened on which thread, which server approval or question is
 * pending and whether the TUI answered it, and which typed items started or
 * completed. The provider only exposes those facts on the connection that
 * produced them, and the read-only observer lane (`native-codex-rpc.ts`)
 * deliberately never subscribes, so it can never see them. This module puts a
 * private relay in front of ONE owned backend so the genuine TUI's own RPC
 * traffic passes a tap that reads metadata without ever becoming a participant.
 *
 * Nothing here patches the provider, installs a provider hook, changes provider
 * trust or configuration, or invents a codec. The TUI is launched with the
 * native `--remote <relay endpoint>` flag plus the SAME private auth environment
 * the backend lease already produces, so the provider speaks its own protocol
 * unchanged and the backend still receives the native auth secret.
 *
 * ## Ownership and authentication
 *
 * - The relay only ever dials the exact loopback endpoint of the
 *   {@link OwnedCodexBackendReady} capability the caller supplies. It never
 *   accepts a user URL, never adopts a shared or unauthenticated daemon, and
 *   never scans a port.
 * - The relay listens on `127.0.0.1:0`: numeric IPv4 loopback with an ephemeral
 *   port chosen by the operating system. It never binds a routable address.
 * - Every inbound handshake is authenticated by a constant-time comparison of
 *   the presented bearer against `backend.readObserverBearer()`, read only at
 *   the moment of comparison. The bearer never enters argv, a file, a log line,
 *   an error message, this module's status, or the process environment.
 * - At most ONE TUI connection is active at a time. A second concurrent
 *   handshake is refused at the HTTP layer. Each accepted handshake is a new
 *   connection generation with fresh correlation state, so ids and metadata
 *   never bleed across a reconnect.
 *
 * ## Unchanged-bytes invariant (transport authority is byte-level)
 *
 * The relay is an opaque TCP/HTTP-Upgrade forwarder with a read-only frame tap:
 *
 * - the client's request line, header order, header case, unknown headers, and
 *   WebSocket extension offers are forwarded verbatim. The ONLY rewrite is the
 *   `Host` header, replaced with the exact owned backend authority because the
 *   dial target differs from the address the TUI was given;
 * - after the handshake, bytes are copied chunk-by-chunk in both directions with
 *   real backpressure. Frames are never re-encoded, re-fragmented, coalesced,
 *   re-masked, reordered, or dropped. The provider's own ceilings (the 16 MiB
 *   advertised unfragmented-message bound and the 128 MiB frame/message caps)
 *   stay the provider's business: this module imposes no transport cap, and its
 *   metadata budgets only ever reduce what the TAP reads;
 * - a stateful compressed stream (a negotiated extension, or any frame carrying
 *   an RSV bit) is copied untouched and the tap withdraws its metadata with a
 *   closed reason. No compression feature is forced, disabled, downgraded, or
 *   re-implemented here;
 * - the relay generates ZERO application-layer bytes. It never emits a JSON-RPC
 *   request, response, error, `subscribe`, `resume`, `start`, `fork`, retry, or
 *   automatic approval. The only bytes it originates are the rewritten handshake
 *   head and the refused-handshake HTTP status lines. Every client control frame
 *   seen by the backend is a byte-forwarded frame the genuine TUI originated.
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
 * - `generation-closed` carries `clientMetadataComplete: true` only when the
 *   relay can attest that it projected the whole generation: the tap stayed
 *   enabled with no metadata-unavailable notice of any scope, the genuine
 *   initialize came first with no earlier request, the TUI's close signal came
 *   first (its WebSocket Close frame or EOF before any backend Close frame or
 *   EOF), both readable sides reached orderly EOF and both sockets' writes
 *   drained (no socket error, relay stop, handshake failure, or teardown
 *   before the peer's own close, which is awaited only briefly), both
 *   scanners stopped at a frame boundary, and every request in either
 *   direction was answered (and nothing scanned was dropped unforwarded). It
 *   is an attestation about this relay's own view, never a provider fact. A
 *   close where scanned bytes may never have reached their peer (dropped
 *   because the destination no longer accepted writes, a failed write, or a
 *   write still undrained at teardown) carries `forwardingIncomplete: true`
 *   instead.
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
 *
 * ## Failure containment
 *
 * A metadata failure is never a transport failure. An unreadable, oversized, or
 * unknown projection withdraws metadata (per message, or for the whole
 * connection with its pending correlation retired) and always carries a closed
 * reason while forwarding continues. A throwing consumer is contained.
 * Detaching the tap removes observation only; it never disconnects the TUI or
 * the backend.
 *
 * ## Settlement
 *
 * `requestStop()` is idempotent and settles on real close events only: the
 * listener's own close completion and every socket this relay created's own
 * `close`. No acknowledgement, timer, or `destroyed` flag is treated as proof.
 */

import { isUtf8 } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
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
import { nativePeerModel } from "./native-peer-model";
import { isUserGuidance } from "./native-review-guidance";
import { redactSessionSpawnToolInput, SESSION_SPAWN_WITHHELD_CLONE } from "./spawn-evidence";
import type { OwnedCodexBackendReady, OwnedCodexTuiConnection } from "./native-codex-backend";

/* ------------------------------------------------------------------ bounds */

/** Bounded client handshake head. A native handshake is small. */
export const NATIVE_CODEX_TUI_RELAY_MAX_REQUEST_HEADER_BYTES = 32 * 1024;
/** Bounded backend handshake response head. */
export const NATIVE_CODEX_TUI_RELAY_MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
/** Bytes the client may queue while the relay dials the owned backend. */
export const NATIVE_CODEX_TUI_RELAY_MAX_PREFLIGHT_BYTES = 64 * 1024;

export const NATIVE_CODEX_TUI_RELAY_DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const NATIVE_CODEX_TUI_RELAY_MIN_HANDSHAKE_TIMEOUT_MS = 250;

/**
 * Metadata READ budget only. This is not a transport cap and never limits what
 * is forwarded: a larger message is simply not projected, and its bytes are
 * copied unchanged.
 */
export const NATIVE_CODEX_TUI_RELAY_METADATA_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const NATIVE_CODEX_TUI_RELAY_MIN_METADATA_MESSAGE_BYTES = 1_024;

/** Bounded pending correlation windows, per connection generation. */
export const NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS = 64;
/**
 * Bound on waiting for the peer's own orderly close after one side closed, and
 * only while that close could still attest complete client metadata.
 */
export const NATIVE_CODEX_TUI_RELAY_CLOSE_ATTESTATION_WAIT_MS = 500;
export const NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS = 32;

/**
 * #911: backend request ids remembered per generation (operator and ordinary
 * alike, never evicted) so an operator request can be proved FRESH: a reused id
 * could let a late duplicate of an earlier reply look like its answer. Once
 * full, ordinary traffic still flows, but an unseen operator request has no
 * freshness proof and is reported as uncertain.
 */
const MAX_SEEN_SERVER_REQUEST_IDS = 4096;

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

const THREAD_STATUSES: ReadonlySet<string> = new Set<NativeCodexTuiRelayThreadStatus>([
  "idle", "active", "notLoaded", "systemError",
]);
const TURN_STATUSES: ReadonlySet<string> = new Set<NativeCodexTuiRelayTurnStatus>([
  "completed", "interrupted", "failed", "inProgress",
]);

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

/* ------------------------------------------------------------------- types */

/** Closed reasons the relay itself can fail to start. */
export type NativeCodexTuiRelayFailureCode =
  | "backend-capability-invalid"
  | "backend-endpoint-invalid"
  | "listen-failed"
  | "stopped";

/** Closed reasons the tap stops projecting metadata. */
export type NativeCodexTuiRelayMetadataUnavailableReason =
  | "compressed-stream"
  | "frame-protocol-invalid"
  | "message-oversize"
  | "json-unreadable"
  | "correlation-overflow";

/** Closed reasons one connection generation ended. */
export type NativeCodexTuiRelayGenerationCloseReason =
  | "client-closed"
  | "backend-closed"
  | "backend-handshake-rejected"
  | "handshake-timeout"
  | "preflight-overflow"
  | "relay-stopped";

export type NativeCodexTuiRelayToolCategory =
  | "command"
  | "file-change"
  | "mcp-tool"
  | "dynamic-tool"
  | "web-search";

export type NativeCodexTuiRelayThreadOrigin = "thread-start" | "thread-resume" | "thread-fork";

/** The closed operator-input request surface (see the allowlist constant). */
export type NativeCodexTuiRelayInputRequestMethod =
  | "item/commandExecution/requestApproval"
  | "item/fileChange/requestApproval"
  | "item/permissions/requestApproval"
  | "item/tool/requestUserInput"
  | "mcpServer/elicitation/request";

/** The four projected request shapes; `turn-start` is not a thread origin. */
type PendingTuiRequestOrigin = NativeCodexTuiRelayThreadOrigin | "turn-start" | "resume-anchor-list";

/**
 * `native-helper` marks a request id with a known native helper prefix. It is a
 * fact about the id, not a judgement about the session.
 */
export type NativeCodexTuiRelayRequestIdKind = "native" | "native-helper";

interface NativeCodexTuiRelayEventBase {
  /** Opaque id of one connection generation; the consumer's fence. */
  readonly connectionId: string;
  /** Strictly increasing within one generation. */
  readonly sequence: number;
}

/** The connection ran a genuine native TUI `initialize`. */
export interface NativeCodexTuiRelayGenuineInitializeEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "genuine-tui-initialize";
  readonly clientName: string;
  /** The `requiredHumanApproval` capability the TUI itself asked for. */
  readonly humanApprovalRequired: boolean;
}

/**
 * #682: the owned backend's own response to THIS connection's genuine TUI
 * `initialize`, correlated by that request's id. `backendVersion` is present
 * only for a successful result whose `userAgent` carried a stable numeric
 * triple; an error response or an unreadable/absent version omits it. It is a
 * self-report of the exact backend this relay fronts, never an attestation
 * that the version is supported: the consumer decides that.
 */
export interface NativeCodexTuiRelayBackendInitializeEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "backend-initialize";
  readonly backendVersion?: string;
  /**
   * Present (only ever `true`) when this answer is the backend's genuine success
   * reply to the genuine initialize, correlated by its id, on well-formed text,
   * and the connection carried NO client frame of any kind (request,
   * notification, reply, or unreadable bytes) before that initialize, nor any
   * later request reusing its id. Independent of whether a version was readable.
   */
  readonly correlated?: true;
}

/**
 * This connection's own successful thread RPC named a thread. A CANDIDATE only:
 * not a root selection and not proof of the row's primary session.
 */
export interface NativeCodexTuiRelayThreadCandidateEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "thread-candidate";
  readonly origin: NativeCodexTuiRelayThreadOrigin;
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId: string;
  /**
   * For `thread-resume` and `thread-fork` only: the request's OWN original
   * `params.threadId` (the thread the TUI asked to resume, or forked from),
   * paired with this exact successful response. It is never copied from the
   * response and is absent when the request named no bounded id. An id only:
   * no other request parameter is retained or projected.
   */
  readonly requestedThreadId?: string;
  readonly parentThreadId?: string;
  readonly ephemeral?: boolean;
  /**
   * For `thread-resume` only: the closed `thread.status.type` the backend
   * reported in this exact successful resume response (its live-resume state
   * at that moment), or absent when it was missing or unrecognized. A closed
   * enum only; `activeFlags` and every other status field are not projected.
   */
  readonly threadStatus?: NativeCodexTuiRelayThreadStatus;
}

/** Closed provider thread status discriminator (`thread.status.type`). */
export type NativeCodexTuiRelayThreadStatus = "idle" | "active" | "notLoaded" | "systemError";

/** Closed provider turn status (`Turn.status`). */
export type NativeCodexTuiRelayTurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

/**
 * The resume anchor's latest turn: this connection's own successful native
 * `thread/turns/list` whose request asked for `sortDirection: "desc"` from
 * EXACTLY the `turnsBackwardsCursor` the backend returned in this connection's
 * latest successful exact, non-helper `thread/resume` of the same thread. The
 * provider documents that this first page includes the turn the cursor
 * identifies, and the genuine 0.171 TUI's reconnect issues exactly this request
 * right after its `excludeTurns` resume, so the page's FIRST turn is the
 * newest turn the backend knew at that resume. Only that turn's id and closed
 * status are projected (never items, text, or another turn), at most once per
 * resume. The relay compares the cursor by digest only and never parses it.
 * Only the item-free shape counts: a resume whose `thread.turns` is not an
 * empty list, a list request without `itemsView: "notLoaded"`, or a page with
 * any turn carrying an item projects nothing.
 */
export interface NativeCodexTuiRelayResumeAnchorTurnEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "resume-anchor-turn";
  readonly threadId: string;
  readonly turnId: string;
  readonly status: NativeCodexTuiRelayTurnStatus;
}

/**
 * A live `thread/status/changed` notification on this connection: the thread
 * id and the closed `status.type` only, or no status when it was missing or
 * unrecognized (a gap a consumer must not read as idle). `activeFlags` and
 * every other field are not projected; the RPC lane keeps authority over them.
 */
export interface NativeCodexTuiRelayThreadStatusEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "thread-status";
  readonly threadId?: string;
  readonly status?: NativeCodexTuiRelayThreadStatus;
}

/**
 * This connection's own successful `turn/start` correlated the request's
 * ORIGINAL `params.threadId` with the returned turn id. A WORK TARGET only.
 */
export interface NativeCodexTuiRelayTurnWorkTargetEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-work-target";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId: string;
  readonly turnId: string;
  /**
   * Request-order evidence (#682): the `sequence` of the last event this
   * generation emitted through the correlated `turn/start` request's own input
   * projection (0 when none). Any event with a greater sequence is from a
   * later frame, whatever order the replies arrive in. The relay always
   * supplies it; a consumer treats its absence as order not proven.
   */
  readonly requestAfterSequence?: number;
}

/**
 * #911: the JSON type of a backend request's id. JSON-RPC treats the number
 * `7` and the string `"7"` as different ids, so `requestId` (the id's text)
 * correlates a request with its reply only together with this type.
 */
export type NativeCodexTuiRelayRequestIdType = "number" | "string";

/** The backend asked the TUI something (approval, question, elicitation). */
export interface NativeCodexTuiRelayInputRequestEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-request";
  readonly requestId: string;
  /** #911: always supplied by the relay; a consumer treats absence as its own untyped key. */
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method: NativeCodexTuiRelayInputRequestMethod;
  readonly threadId?: string;
}

/**
 * The TUI itself replied to that server request. Only the presence of an error
 * is reported; the reply's content is never read.
 */
export interface NativeCodexTuiRelayInputResponseEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-response";
  /**
   * #911: the relay projects a reply when it scans it, before its write to the
   * backend completes, and always sets this. The reply reached the backend only
   * once a later `input-responses-forwarded` covers this event's `sequence`.
   */
  readonly forwardingPending?: true;
  readonly requestId: string;
  /** #911: the answered request's id type (see {@link NativeCodexTuiRelayRequestIdType}). */
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method: NativeCodexTuiRelayInputRequestMethod;
  readonly hasError: boolean;
}

/**
 * #911: every client-to-backend chunk up to and including the one that carried
 * the `input-response` with sequence `replyThrough` was written to the backend
 * successfully (its write callback completed without error), and no earlier
 * backend-bound write of this generation failed. Socket writes complete in
 * order, so it acknowledges every reply scanned at or before that sequence. It
 * is emitted only while the generation is still open; a reply whose write
 * never completed before the close is never acknowledged.
 */
export interface NativeCodexTuiRelayInputResponsesForwardedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-responses-forwarded";
  readonly replyThrough: number;
}

/**
 * #911: closed reasons this generation's operator-input balance can no longer
 * be proved. `request-uncorrelated`: an allowlisted request whose id the relay
 * cannot key or prove fresh (its id history is full); `request-ambiguous`: a
 * backend request reusing an open id, or an operator request reusing any
 * backend request id already seen on this generation; `reply-malformed`: the
 * TUI's reply to an open operator request was not a well-formed JSON-RPC
 * response (no `method`, exactly one of `result`/`error`, an `error` that is
 * an object with an integer `code` and a string `message`, `jsonrpc` absent or
 * `"2.0"`, well-formed text);
 * `reply-unmatched`: a TUI reply naming no request this relay saw open (or an
 * unreadable id), including a second reply to one already answered.
 */
export type NativeCodexTuiRelayInputUncertainReason =
  | "request-uncorrelated"
  | "request-ambiguous"
  | "reply-malformed"
  | "reply-unmatched";

/**
 * #911: payload-free evidence that the TUI may hold, or may have dropped,
 * operator input the relay could not account for exactly. It names no thread
 * or content, never changes forwarding, and means only that a consumer must
 * stop treating this generation's request/response balance as proved. A TUI
 * reply positively matched to a non-operator backend request is never
 * reported.
 *
 * Only a `reply-malformed` for the one open operator request its id matched
 * also names that request's correlation (`requestId`, `requestIdType`, and
 * `method`, exactly as its `input-request` carried them), so a consumer can
 * keep that request's own attribution instead of treating the doubt as
 * unattributable. Every other uncertainty names no request.
 */
export interface NativeCodexTuiRelayInputUncertainEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-uncertain";
  readonly reason: NativeCodexTuiRelayInputUncertainReason;
  readonly requestId?: string;
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method?: NativeCodexTuiRelayInputRequestMethod;
}

/** A typed item started or completed on this connection. */
export interface NativeCodexTuiRelayItemPhaseEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "item-phase";
  readonly phase: "started" | "completed";
  readonly itemKind: string;
  readonly itemId: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly toolCategory?: NativeCodexTuiRelayToolCategory;
}

/**
 * A completed backend `agentMessage` item carrying asynchronous questions
 * (`delivery: "async"` plus a fully readable `questions` array, possibly empty:
 * the native queue ignores an empty list, which still completes that item's
 * question set). It is
 * NOT a server request and has no reply frame: the native TUI registers the
 * questions from the completed item under `itemId` and keys each one by its
 * index. Only the item id, the envelope's thread/turn ids, and the question count
 * are projected — never a title, an option, or any other text.
 */
export interface NativeCodexTuiRelayAsyncQuestionsEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-questions";
  readonly itemId: string;
  readonly questionCount: number;
  readonly threadId?: string;
  readonly turnId?: string;
}

/** One answered async question named by a committed native reply envelope. */
export interface NativeCodexTuiRelayAsyncQuestionAnswer {
  /** The asking `agentMessage` item id. */
  readonly itemId: string;
  /**
   * The question's index inside that item. Absent when the reply named the whole
   * item (the older native whole-message reply identity).
   */
  readonly index?: number;
}

/**
 * A committed backend `userMessage` item whose content is exactly the native
 * async-question reply envelope. Only the answered question identities are
 * projected; the question and answer strings are parsed transiently and dropped.
 */
export interface NativeCodexTuiRelayAsyncQuestionReplyEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-question-reply";
  readonly answers: readonly NativeCodexTuiRelayAsyncQuestionAnswer[];
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * A completed item that could have published async questions (`questions`) or
 * committed a reply to them (`user-input`) could not be read in full. It is an
 * input-knowledge gap for that thread only, never a statement that nothing is
 * pending.
 */
export interface NativeCodexTuiRelayAsyncInputUnreadableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-input-unreadable";
  readonly source: "questions" | "user-input";
  /**
   * For `questions` only: the asking item's bounded id when it was readable, so
   * the gap is scoped to that item. Absent when the id itself was unreadable.
   */
  readonly itemId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * This connection's own client `turn/start` or `turn/steer` REQUEST carried
 * non-empty model input that is NOT exactly the native async-question reply
 * envelope (an ordinary prompt), or input this tap could not read in full.
 *
 * The native TUI clears its unanswered async question queue when it submits an
 * ordinary model prompt, so this is emitted when the client frame is observed —
 * never on the backend's acknowledgement or error — and it means only that the
 * questions held BEFORE this submission may have been dropped locally. It is
 * not proof that any question was dropped (one still in flight toward the TUI
 * was not), not an answer, not a root selection, and not a reply or control.
 * Only the request's ORIGINAL `params.threadId` and its id kind are projected;
 * the input itself is read transiently and dropped.
 */
export interface NativeCodexTuiRelayOrdinaryInputEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "ordinary-input";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId?: string;
  /** Exact expected turn on a readable ordinary steer; never a dismissal receipt. */
  readonly steerTurnId?: string;
}

/**
 * A live `turn/completed` notification whose turn reached a terminal status.
 * The native TUI retires its remaining async questions on exactly this event; it
 * is a queue retirement, never a human answer.
 */
export interface NativeCodexTuiRelayTurnTerminalEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-terminal";
  readonly threadId: string;
  readonly turnId: string;
  readonly status: "completed" | "interrupted" | "failed";
}

/**
 * A live `turn/started` notification named a thread and the turn that started
 * on it. Who started the turn is not claimed: it is thread activity, not a root
 * selection and not this connection's own work.
 */
export interface NativeCodexTuiRelayTurnStartedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-started";
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * This connection's own client `turn/interrupt` REQUEST (a stop request),
 * projected when the client frame is observed — before the relay forwards it
 * and independent of the backend's acknowledgement or error. Only the request's
 * ORIGINAL bounded `params.threadId`/`params.turnId` and its id kind are
 * projected; either is absent when unreadable, never guessed.
 */
export interface NativeCodexTuiRelayTurnInterruptRequestEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-interrupt-request";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * A `turn/started` or `turn/completed` notification could not be read in full
 * (missing or unbounded ids, or a completion status outside the known closed
 * set). A turn-lifecycle knowledge gap for that thread (or, without a readable
 * thread id, any thread), never a statement that nothing changed.
 */
export interface NativeCodexTuiRelayTurnLifecycleUnreadableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-lifecycle-unreadable";
  readonly method: "turn/started" | "turn/completed";
  readonly threadId?: string;
}

/** Metadata was withdrawn; forwarding is unaffected. */
export interface NativeCodexTuiRelayMetadataUnavailableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "metadata-unavailable";
  readonly scope: "connection" | "message";
  readonly reason: NativeCodexTuiRelayMetadataUnavailableReason;
}

/** One connection generation ended. */
export interface NativeCodexTuiRelayGenerationClosedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "generation-closed";
  readonly reason: NativeCodexTuiRelayGenerationCloseReason;
  /**
   * Present (and only ever `true`) when this relay can attest that it projected
   * the generation's COMPLETE client metadata through to its end: the tap
   * stayed enabled with no metadata loss of any scope, the genuine initialize
   * was observed first, the TUI's close signal came first (its WebSocket Close
   * frame or EOF before any backend Close frame or EOF), BOTH readable sides
   * reached orderly EOF and BOTH sockets' writes drained (no socket error,
   * relay stop, handshake failure, or early teardown), both
   * frame scanners stopped at a frame boundary, and no request in either
   * direction was left unanswered. It names nothing and carries no payload.
   */
  readonly clientMetadataComplete?: true;
  /**
   * Present (only ever `true`) when some scanned bytes may never have reached
   * their peer: they arrived after their destination stopped accepting writes,
   * their write failed, or they were still buffered (undrained) when the
   * generation was torn down. No idle or empty-queue evidence may be carried
   * across this close; stop evidence they carried still counts.
   */
  readonly forwardingIncomplete?: true;
}

/** The complete closed metadata surface. There is no raw-frame callback. */
export type NativeCodexTuiRelayMetadataEvent =
  | NativeCodexTuiRelayGenuineInitializeEvent
  | NativeCodexTuiRelayBackendInitializeEvent
  | NativeCodexTuiRelayThreadCandidateEvent
  | NativeCodexTuiRelayResumeAnchorTurnEvent
  | NativeCodexTuiRelayThreadStatusEvent
  | NativeCodexTuiRelayTurnWorkTargetEvent
  | NativeCodexTuiRelayInputRequestEvent
  | NativeCodexTuiRelayInputResponseEvent
  | NativeCodexTuiRelayInputResponsesForwardedEvent
  | NativeCodexTuiRelayInputUncertainEvent
  | NativeCodexTuiRelayItemPhaseEvent
  | NativeCodexTuiRelayAsyncQuestionsEvent
  | NativeCodexTuiRelayAsyncQuestionReplyEvent
  | NativeCodexTuiRelayAsyncInputUnreadableEvent
  | NativeCodexTuiRelayOrdinaryInputEvent
  | NativeCodexTuiRelayTurnTerminalEvent
  | NativeCodexTuiRelayTurnStartedEvent
  | NativeCodexTuiRelayTurnInterruptRequestEvent
  | NativeCodexTuiRelayTurnLifecycleUnreadableEvent
  | NativeCodexTuiRelayMetadataUnavailableEvent
  | NativeCodexTuiRelayGenerationClosedEvent;

/** Read-only observation of this relay's lifecycle and resource counts. */
export interface NativeCodexTuiRelayStatus {
  readonly phase: "starting" | "listening" | "stopping" | "stopped";
  readonly listening: boolean;
  readonly stopRequested: boolean;
  /** 0 or 1: one TUI connection at a time. */
  readonly activeConnections: number;
  /** Total accepted generations since start. */
  readonly connectionGenerations: number;
  /** Sockets this relay created that have not reported their own `close`. */
  readonly openSockets: number;
  readonly refusedUnauthenticated: number;
  readonly refusedBusy: number;
  readonly refusedMalformed: number;
  readonly metadataTapEnabled: boolean;
  readonly metadataCallbackErrors: number;
  /** Post-handshake payload bytes copied from the TUI toward the backend. */
  readonly forwardedBytesToBackend: number;
  /** Post-handshake payload bytes copied from the backend toward the TUI. */
  readonly forwardedBytesToClient: number;
}

/** Positive settlement proof: real close events, nothing else. */
export interface NativeCodexTuiRelaySettlement {
  readonly status: "settled";
  readonly listenerClosed: true;
  readonly socketsClosed: true;
  readonly connectionGenerations: number;
}

/** Owner-private readiness value: the relay endpoint plus TUI material. */
export interface NativeCodexTuiRelayReadiness {
  /** `ws://127.0.0.1:<ephemeral port>` — the only address the TUI is given. */
  readonly endpoint: string;
  readonly port: number;
  /**
   * Sensitive: fresh child-only TUI material whose `--remote` points at the
   * RELAY and whose auth environment is the backend lease's own private clone.
   * Never log or persist the returned environment.
   */
  createTuiConnection(): OwnedCodexTuiConnection;
}

export interface NativeCodexTuiRelayInput {
  /** The exact owned backend capability this relay may front. */
  readonly backend: OwnedCodexBackendReady;
  /** Closed metadata sink. A throw is contained and never affects forwarding. */
  readonly onMetadata: (event: NativeCodexTuiRelayMetadataEvent) => void;
  /**
   * Optional owner-private root-item capture edge: a second, strictly separate
   * closed projection at the SAME bounded backend-to-client decode edge, for one
   * review lane's own use. It is passive and read-only like the metadata tap,
   * carries only the bounded structured notices, and a throw from it is equally
   * contained. Absent is every existing launch: no second path is built at all.
   */
  readonly onRootItemEdge?: (notice: NativeCodexTuiRelayRootEdgeNotice) => void;
  /**
   * Optional owner-private signal (#1220): the backend accepted one ordinary
   * native TUI `turn/steer` onto exactly its expected turn. Ids only; a throw is
   * contained and never affects forwarding. Absent builds no correlation state.
   */
  readonly onAcceptedUserSteer?: (threadId: string, turnId: string) => void;
  /** Narrow seams; both are clamped and neither weakens an invariant. */
  readonly handshakeTimeoutMs?: number;
  readonly metadataMaxMessageBytes?: number;
}

export interface NativeCodexTuiRelayLease {
  /** Fulfills only after the relay's own listener reports `listening`. */
  readonly readinessPromise: Promise<NativeCodexTuiRelayReadiness>;
  /** Never rejects; resolves only on real listener and socket close events. */
  readonly settlementPromise: Promise<NativeCodexTuiRelaySettlement>;
  status(): NativeCodexTuiRelayStatus;
  /** Idempotent. Requests the relay's own close; settles on real close. */
  requestStop(): void;
  /**
   * Removes the metadata tap ONLY. The native TUI connection, the backend
   * connection, and all forwarding keep running. The optional private capture
   * edge rides the same tap, so it is removed with it: a stream this relay can
   * no longer follow cannot yield a half-read item either.
   */
  detachMetadataTap(): void;
  /** Owner-only, payload-free check against this generation's live TUI requests. */
  peerTurnStartClear?(connectionId: string, threadId: string): boolean;
  /** Display only. The caller independently proves the selected thread and generation. */
  peerModel?(connectionId: string, threadId: string): string | undefined;
}

/** Sanitized relay failure; no provider text, header, or secret is captured. */
export class NativeCodexTuiRelayError extends Error {
  readonly code: NativeCodexTuiRelayFailureCode;

  constructor(code: NativeCodexTuiRelayFailureCode) {
    super(`native Codex TUI relay failed: ${code}`);
    this.name = "NativeCodexTuiRelayError";
    this.code = code;
  }
}

/* --------------------------------------------------------------- utilities */

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time bearer comparison. Both sides are digested first, so neither the
 * presented length nor a prefix match is observable, and the expected value is
 * read only at the moment of comparison.
 */
function bearerMatches(presented: string, expected: string): boolean {
  try {
    return timingSafeEqual(sha256(presented), sha256(expected));
  } catch {
    return false;
  }
}

/** Opaque provider ids: bounded, printable, no control characters. */
function readBoundedId(value: unknown): string | null {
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

/** Locate `\r\n\r\n` in a bounded buffer, or -1. */
function findHeaderEnd(buffer: Buffer): number {
  const limit = buffer.length - 3;
  for (let index = 0; index < limit; index += 1) {
    if (
      buffer[index] === 0x0d
      && buffer[index + 1] === 0x0a
      && buffer[index + 2] === 0x0d
      && buffer[index + 3] === 0x0a
    ) {
      return index;
    }
  }
  return -1;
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

/* --------------------------------------------------- handshake header work */

interface ParsedUpgradeHead {
  readonly requestLine: Buffer;
  /** Raw header lines in original order and case, without their CRLF. */
  readonly headerLines: readonly Buffer[];
  readonly authorizationToken: string | null;
  readonly websocketUpgrade: boolean;
  readonly hasWebSocketKey: boolean;
  readonly hostCount: number;
}

/**
 * Parse the bounded client handshake head. Unknown headers, duplicate headers,
 * header order, and header case are retained as raw bytes; only the fields the
 * relay must act on are decoded.
 */
function parseUpgradeHead(head: Buffer): ParsedUpgradeHead | null {
  const lines = head.toString("latin1").split("\r\n");
  const requestLine = lines[0] as string;
  if (!/^GET [^\s]+ HTTP\/1\.1$/.test(requestLine)) return null;

  const headerLines: Buffer[] = [];
  let authorizationToken: string | null = null;
  let websocketUpgrade = false;
  let hasWebSocketKey = false;
  let hostCount = 0;

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.length === 0) continue;
    // Obsolete line folding and a missing colon are never native handshakes.
    if (/^[ \t]/.test(line)) return null;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headerLines.push(Buffer.from(line, "latin1"));
    if (name === "host") {
      hostCount += 1;
    } else if (name === "upgrade") {
      const tokens = value.toLowerCase().split(",").map((token) => token.trim());
      if (tokens.includes("websocket")) websocketUpgrade = true;
    } else if (name === "sec-websocket-key") {
      hasWebSocketKey = true;
    } else if (name === "authorization" && authorizationToken === null) {
      const match = /^Bearer[ \t]+(\S+)$/i.exec(value);
      if (match !== null) authorizationToken = match[1] as string;
    }
  }

  return {
    requestLine: Buffer.from(requestLine, "latin1"),
    headerLines,
    authorizationToken,
    websocketUpgrade,
    hasWebSocketKey,
    hostCount,
  };
}

/** Re-issue the client's handshake with ONLY the `Host` authority rewritten. */
function rebuildHeadForBackend(parsed: ParsedUpgradeHead, backendAuthority: string): Buffer {
  const parts: Buffer[] = [parsed.requestLine, Buffer.from("\r\n", "latin1")];
  let hostWritten = false;
  for (const line of parsed.headerLines) {
    const name = line.toString("latin1").slice(0, line.indexOf(":")).trim().toLowerCase();
    if (name === "host") {
      if (!hostWritten) {
        parts.push(Buffer.from(`Host: ${backendAuthority}\r\n`, "latin1"));
        hostWritten = true;
      }
      // A duplicate Host would be ambiguous for the backend, so it is dropped.
      continue;
    }
    parts.push(line, Buffer.from("\r\n", "latin1"));
  }
  if (!hostWritten) parts.push(Buffer.from(`Host: ${backendAuthority}\r\n`, "latin1"));
  parts.push(Buffer.from("\r\n", "latin1"));
  return Buffer.concat(parts);
}

interface ParsedResponseHead {
  readonly statusCode: number;
  readonly compressionNegotiated: boolean;
}

/** Decode only the status code and whether a stateful stream was negotiated. */
function parseResponseHead(head: Buffer): ParsedResponseHead | null {
  const lines = head.toString("latin1").split("\r\n");
  const match = /^HTTP\/1\.[01][ \t]+([0-9]{3})(?:[ \t]|$)/.exec(lines[0] as string);
  if (match === null) return null;
  let compressionNegotiated = false;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.length === 0) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (line.slice(colon + 1).trim().length === 0) continue;
    if (name === "sec-websocket-extensions" || /compress|deflate|zstd/i.test(name)) {
      compressionNegotiated = true;
    }
  }
  return { statusCode: Number(match[1]), compressionNegotiated };
}

/**
 * Refuse a handshake at the HTTP layer. Never a JSON-RPC byte. The status line
 * is flushed before the socket is destroyed, so the peer always sees a real
 * transport refusal instead of a truncated read.
 */
function refuseHttp(socket: net.Socket, statusCode: number): void {
  const reason = statusCode === 401
    ? "Unauthorized"
    : statusCode === 400
      ? "Bad Request"
      : "Service Unavailable";
  const destroy = (): void => {
    try {
      socket.destroy();
    } catch {
      // Contained.
    }
  };
  if (!socket.writable) {
    destroy();
    return;
  }
  const timer = setTimeout(destroy, 250);
  timer.unref?.();
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
      clearTimeout(timer);
      destroy();
    });
  } catch {
    clearTimeout(timer);
    destroy();
  }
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
function readRootItemEnvelope(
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
function providerNotificationId(value: unknown): string | null {
  return typeof value === "string" ? readBoundedId(value) : null;
}

/**
 * Project one `hook/started` notification's cutoff facts: the run's closed
 * event name, and the thread and turn ids it names. Only a `stop` run produces a
 * notice; every other event, an unreadable run, or an unreadable thread proves
 * nothing and yields nothing. The hook's command, output, and trust fields are
 * never read.
 */
function readStopHookNotice(params: Record<string, unknown>): NativeCodexTuiRelayRootEdgeNotice | null {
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

/* ------------------------------------------------------------ frame scanner */

interface ScannedFrame {
  readonly opcode: number;
  readonly fin: boolean;
  readonly masked: boolean;
  readonly maskKey: Buffer | null;
  readonly length: number;
}

/**
 * Read-only RFC6455 frame scanner for ONE direction. It never mutates, buffers
 * for retransmission, or re-encodes anything: it walks the bytes it is handed,
 * accounts for every frame, and hands the projector the payload of a complete
 * uncompressed data message.
 *
 * When the stream is compressed, structurally invalid, or a message exceeds the
 * metadata read budget, the scanner withdraws metadata (per message or for the
 * whole direction) and stops parsing. The caller keeps copying bytes either way.
 */
class WebSocketFrameScanner {
  readonly #expectMasked: boolean;
  readonly #budgetBytes: number;
  /**
   * The decoded message, plus a LAZY check that the original bytes were a
   * well-formed WebSocket text message (text opcode, shortest valid length
   * coding on every data fragment, valid UTF-8). Decoding
   * replaces invalid sequences with U+FFFD, so only the #682 handshake proof,
   * which must not attribute a malformed frame, asks for it.
   */
  readonly #onMessage: (text: string, isWellFormedText: () => boolean) => void;
  readonly #onUnavailable: (
    scope: "connection" | "message",
    reason: NativeCodexTuiRelayMetadataUnavailableReason,
  ) => void;

  readonly #header = Buffer.alloc(14);
  #headerLength = 0;
  #frame: ScannedFrame | null = null;
  #frameRead = 0;
  #maskPosition = 0;
  #activeOpcode = 0;
  #messageChunks: Buffer[] = [];
  #messageBytes = 0;
  #messageDropped = false;
  /**
   * #682 proof only: some data frame of the current message used a longer
   * length coding than RFC 6455 requires. Forwarding and legacy metadata
   * ignore it; the handshake proof refuses such a message.
   */
  #messageNonMinimalLength = false;
  #disabled = false;
  /** Close completeness only: a complete WebSocket Close control frame was scanned. */
  #closeFrameSeen = false;

  constructor(
    expectMasked: boolean,
    budgetBytes: number,
    onMessage: (text: string, isWellFormedText: () => boolean) => void,
    onUnavailable: (
      scope: "connection" | "message",
      reason: NativeCodexTuiRelayMetadataUnavailableReason,
    ) => void,
  ) {
    this.#expectMasked = expectMasked;
    this.#budgetBytes = budgetBytes;
    this.#onMessage = onMessage;
    this.#onUnavailable = onUnavailable;
  }

  /** Close completeness only: whether this direction already sent its WebSocket Close frame. */
  closeFrameSeen(): boolean {
    return this.#closeFrameSeen;
  }

  /** Close completeness only: still projecting, and no frame or message is part-read. */
  atFrameBoundary(): boolean {
    return !this.#disabled && this.#headerLength === 0 && this.#frame === null && this.#activeOpcode === 0;
  }

  /** Stop projecting; the caller keeps copying bytes unchanged. */
  disable(): void {
    this.#reset();
    this.#disabled = true;
  }

  observe(chunk: Buffer): void {
    if (this.#disabled) return;
    let position = 0;
    while (position < chunk.length) {
      let frame = this.#frame;
      if (frame === null) {
        this.#header[this.#headerLength] = chunk[position];
        this.#headerLength += 1;
        position += 1;
        if (this.#headerLength < 2) continue;
        const lengthFlag = this.#header[1] & 0x7f;
        const masked = (this.#header[1] & 0x80) !== 0;
        const extended = lengthFlag === 126 ? 2 : lengthFlag === 127 ? 8 : 0;
        const required = 2 + extended + (masked ? 4 : 0);
        if (this.#headerLength < required) continue;
        frame = this.#decodeFrame(extended, masked);
        if (this.#disabled) return;
        this.#frame = frame;
        if (frame === null) continue;
      }

      const take = Math.min(frame.length - this.#frameRead, chunk.length - position);
      if (take <= 0) continue;
      // Only data and continuation frames carry message bytes. RFC6455 permits
      // ping/pong/close between fragments, and a control-frame payload must
      // never join the reconstructed message.
      if (this.#activeOpcode !== 0 && frame.opcode <= 0x02 && !this.#messageDropped) {
        const copy = Buffer.from(chunk.subarray(position, position + take));
        const maskKey = frame.maskKey;
        if (frame.masked && maskKey !== null) {
          for (let index = 0; index < copy.length; index += 1) {
            copy[index] ^= maskKey[(this.#maskPosition + index) & 0x03];
          }
          this.#maskPosition = (this.#maskPosition + copy.length) & 0x03;
        }
        this.#messageChunks.push(copy);
        this.#messageBytes += copy.length;
        if (this.#messageBytes > this.#budgetBytes) {
          this.#messageDropped = true;
          this.#messageChunks = [];
          this.#messageBytes = 0;
          this.#onUnavailable("message", "message-oversize");
        }
      }
      this.#frameRead += take;
      position += take;
      if (this.#frameRead >= frame.length) {
        this.#frame = null;
        this.#headerLength = 0;
        this.#completeFrame(frame);
      }
    }
  }

  /** Decode one complete frame header; returns the frame to stream, or null. */
  #decodeFrame(extended: number, masked: boolean): ScannedFrame | null {
    const header = this.#header;
    const first = header[0];
    const opcode = first & 0x0f;
    const fin = (first & 0x80) !== 0;

    if ((first & 0x70) !== 0) {
      // A stateful compressed stream is copied untouched and never decoded here.
      this.#withdrawConnection("compressed-stream");
      return null;
    }
    if (masked !== this.#expectMasked) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if (!(opcode <= 0x02 || (opcode >= 0x08 && opcode <= 0x0b))) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }

    let length: number;
    if (extended === 0) {
      length = header[1] & 0x7f;
    } else if (extended === 2) {
      length = ((header[2] << 8) | header[3]) >>> 0;
    } else {
      if (header[2] >= 0x80) {
        this.#withdrawConnection("frame-protocol-invalid");
        return null;
      }
      length = 0;
      for (let index = 2; index < 10; index += 1) length = length * 256 + header[index];
      if (!Number.isSafeInteger(length)) {
        this.#withdrawConnection("frame-protocol-invalid");
        return null;
      }
    }

    // Control frames are never fragmented, and a data frame must continue an
    // existing message or start a new one, never both.
    if (opcode >= 0x08 && (!fin || length > 125)) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if (opcode === 0x00 && this.#activeOpcode === 0) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if ((opcode === 0x01 || opcode === 0x02) && this.#activeOpcode !== 0) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }

    const maskKey = masked ? Buffer.from(header.subarray(2 + extended, 2 + extended + 4)) : null;
    this.#headerLength = 0;
    this.#frameRead = 0;
    this.#maskPosition = 0;

    // #682: the shortest valid length coding, tracked across every data
    // fragment of the message (a 16-bit length under 126, or a 64-bit length
    // under 65536, is not the shortest coding).
    const nonMinimalLength = (extended === 2 && length < 126) || (extended === 8 && length < 65_536);
    if (opcode === 0x00 && nonMinimalLength) this.#messageNonMinimalLength = true;

    if (opcode === 0x01 || opcode === 0x02) {
      this.#activeOpcode = opcode;
      this.#messageNonMinimalLength = nonMinimalLength;
      this.#messageChunks = [];
      this.#messageBytes = 0;
      this.#messageDropped = false;
      if (length > this.#budgetBytes) {
        this.#messageDropped = true;
        this.#onUnavailable("message", "message-oversize");
      }
    }

    const frame: ScannedFrame = { opcode, fin, masked, maskKey, length };
    if (length === 0) {
      // Nothing to stream: this frame is already complete.
      this.#completeFrame(frame);
      return null;
    }
    return frame;
  }

  #completeFrame(frame: ScannedFrame): void {
    if (frame.opcode === 0x08) this.#closeFrameSeen = true;
    if (frame.opcode > 0x02) return; // Control frames carry no projected metadata.
    if (!frame.fin) return;

    const chunks = this.#messageChunks;
    const dropped = this.#messageDropped;
    const opcode = this.#activeOpcode;
    const minimalLength = !this.#messageNonMinimalLength;
    this.#messageChunks = [];
    this.#messageBytes = 0;
    this.#messageDropped = false;
    this.#messageNonMinimalLength = false;
    this.#activeOpcode = 0;
    if (dropped) return;
    const payload = Buffer.concat(chunks);
    this.#onMessage(payload.toString("utf8"), () => opcode === 0x01 && minimalLength && isUtf8(payload));
  }

  #reset(): void {
    this.#headerLength = 0;
    this.#frame = null;
    this.#frameRead = 0;
    this.#maskPosition = 0;
    this.#activeOpcode = 0;
    this.#messageChunks = [];
    this.#messageBytes = 0;
    this.#messageDropped = false;
    this.#messageNonMinimalLength = false;
  }

  #withdrawConnection(reason: NativeCodexTuiRelayMetadataUnavailableReason): void {
    this.#reset();
    this.#disabled = true;
    this.#onUnavailable("connection", reason);
  }
}

/* ------------------------------------------------------------- metadata tap */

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

/**
 * Turns one connection generation's decoded JSON-RPC messages into the closed
 * metadata union. It retains only bounded ids, method names, and flags, and it
 * is the only place in this module that reads a payload at all.
 */
class MetadataTap {
  readonly #emit: (event: Record<string, unknown>) => void;
  readonly #onOverflow: () => void;
  /** The generation's last emitted event sequence; read only, never advanced here. */
  readonly #currentSequence: () => number;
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
    emit: (event: Record<string, unknown>) => void,
    onOverflow: () => void,
    currentSequence: () => number,
    rootEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null = null,
    acceptedUserSteer: ((threadId: string, turnId: string) => void) | null = null,
  ) {
    this.#emit = emit;
    this.#onOverflow = onOverflow;
    this.#currentSequence = currentSequence;
    this.#rootEdge = rootEdge;
    this.#acceptedUserSteer = acceptedUserSteer;
  }

  observeClientToBackend(text: string, isWellFormedText: () => boolean = () => false): void {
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
      this.#emit({ kind: "metadata-unavailable", scope: "message", reason: "json-unreadable" });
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
   * request. Projection loss is tracked by the connection, not here.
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

  observeBackendToClient(text: string, isWellFormedText: () => boolean = () => false): void {
    // Frames from a connection that never ran a genuine TUI `initialize` are
    // foreign: they are forwarded, but they are never metadata.
    if (!this.#genuineInitializeObserved) return;
    const message = parseJsonMessage(text);
    if (message === null) {
      this.#emit({ kind: "metadata-unavailable", scope: "message", reason: "json-unreadable" });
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
      this.#emit({
        kind: "backend-initialize",
        ...(backendVersion === null ? {} : { backendVersion }),
        ...(correlated ? { correlated: true } : {}),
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
      if (turnId === null || typeof status !== "string" || !TURN_STATUSES.has(status)) return;
      this.#emit({ kind: "resume-anchor-turn", threadId: pending.threadId, turnId, status });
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
      this.#emit({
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
    const event: Record<string, unknown> = {
      kind: "thread-candidate",
      origin: pending.origin,
      requestIdKind: isHelperRequestId(pending.idText) ? "native-helper" : "native",
      threadId,
    };
    // The requested thread is the request's own captured `params.threadId`,
    // correlated to THIS success only; an error response projected nothing
    // above. A thread/start carries no requested thread.
    if (pending.origin !== "thread-start" && pending.threadId !== null) event.requestedThreadId = pending.threadId;
    const parentThreadId = readBoundedId(nestedValue(message.result, ["parentThreadId"]))
      ?? readBoundedId(nestedValue(message.result, ["thread", "parentThreadId"]));
    if (parentThreadId !== null) event.parentThreadId = parentThreadId;
    const ephemeral = nestedValue(message.result, ["thread", "ephemeral"]);
    if (typeof ephemeral === "boolean") event.ephemeral = ephemeral;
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
    if (pending.origin === "thread-resume") {
      const status = nestedValue(message.result, ["thread", "status", "type"]);
      if (typeof status === "string" && THREAD_STATUSES.has(status)) event.threadStatus = status;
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
    this.#emit(event);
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
    this.#emit({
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
    this.#emit({ kind: "backend-initialize" });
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
    const afterSequence = this.#currentSequence();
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
      this.#onOverflow();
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
      this.#onOverflow();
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
    const event: Record<string, unknown> = {
      kind: "ordinary-input",
      requestIdKind: isHelperRequestId(key.text) ? "native-helper" : "native",
    };
    const threadId = params === null ? null : readBoundedId(params.threadId);
    if (threadId !== null) event.threadId = threadId;
    if (input === "ordinary" && message.method === "turn/steer"
      && typeof params?.threadId === "string" && threadId !== null
      && typeof params.expectedTurnId === "string" && (message.jsonrpc === undefined || message.jsonrpc === "2.0")
      && message.result === undefined && message.error === undefined && isWellFormedText()) {
      const turnId = readBoundedId(params.expectedTurnId);
      if (turnId !== null) event.steerTurnId = turnId;
    }
    this.#emit(event);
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
    const event: Record<string, unknown> = {
      kind: "turn-interrupt-request",
      requestIdKind: key !== null && isHelperRequestId(key.text) ? "native-helper" : "native",
    };
    const threadId = params === null ? null : readBoundedId(params.threadId);
    if (threadId !== null) event.threadId = threadId;
    const turnId = params === null ? null : readBoundedId(params.turnId);
    if (turnId !== null) event.turnId = turnId;
    this.#emit(event);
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
      this.#emit({ kind: "input-uncertain", reason: "reply-unmatched" });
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
      this.#emit({
        kind: "input-uncertain", reason: "reply-malformed", requestId: key.text, requestIdType: idTypeOf(key), method,
      });
      return;
    }
    this.#emit({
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
        this.#emit({ kind: "input-uncertain", reason: "request-ambiguous" });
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
      this.#emit({ kind: "input-uncertain", reason: "request-uncorrelated" });
      return;
    }
    if (ambiguous || reused) {
      // A late duplicate of an earlier reply to this id could look like its answer.
      this.#emit({ kind: "input-uncertain", reason: "request-ambiguous" });
      return;
    }
    const params = isRecord(message.params) ? message.params : null;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    if (this.#pendingInputRequests.size >= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS) {
      const oldest = this.#pendingInputRequests.keys().next();
      if (!oldest.done) this.#pendingInputRequests.delete(oldest.value);
      this.#onOverflow();
    }
    this.#pendingInputRequests.set(key.key, inputMethod);
    const event: Record<string, unknown> = {
      kind: "input-request", requestId: key.text, requestIdType: idTypeOf(key), method: inputMethod,
    };
    if (threadId !== null) event.threadId = threadId;
    this.#emit(event);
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
      const event: Record<string, unknown> = { kind: "thread-status" };
      if (threadId !== null) event.threadId = threadId;
      if (typeof status === "string" && THREAD_STATUSES.has(status)) event.status = status;
      this.#emit(event);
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
    this.#emit({ kind: "turn-terminal", threadId, turnId, status });
  }

  #handleTurnStarted(message: Record<string, unknown>): void {
    const params = isRecord(message.params) ? message.params : null;
    const threadId = params === null ? null : readBoundedId(params.threadId);
    const turnId = params === null ? null : readBoundedId(nestedValue(params.turn, ["id"]));
    if (threadId === null || turnId === null) {
      this.#emitTurnLifecycleUnreadable("turn/started", threadId);
      return;
    }
    this.#emit({ kind: "turn-started", threadId, turnId });
  }

  #emitTurnLifecycleUnreadable(method: "turn/started" | "turn/completed", threadId: string | null): void {
    this.#emit({ kind: "turn-lifecycle-unreadable", method, ...(threadId === null ? {} : { threadId }) });
  }

  #handleAsyncQuestions(params: Record<string, unknown>, item: Record<string, unknown>): void {
    const questions = item.questions;
    // An ordinary agent message carries no questions at all.
    if (questions === undefined || questions === null) return;
    const envelope: Record<string, unknown> = {};
    const threadId = readBoundedId(params.threadId);
    if (threadId !== null) envelope.threadId = threadId;
    const turnId = readBoundedId(params.turnId);
    if (turnId !== null) envelope.turnId = turnId;
    const count = readAsyncQuestionCount(questions);
    // The native question key embeds the item id verbatim, so only a bounded
    // string id can name a question.
    const itemId = typeof item.id === "string" ? readBoundedId(item.id) : null;
    if (item.delivery !== "async" || count === null || itemId === null) {
      // Question metadata this tap cannot read in full is a gap, never "none".
      // A readable item id scopes the gap to that one item.
      this.#emit({
        kind: "async-input-unreadable",
        source: "questions",
        ...(itemId === null ? {} : { itemId }),
        ...envelope,
      });
      return;
    }
    // A complete empty list is projected too: the native queue ignores it, but
    // it is authoritative evidence about that one item's question set.
    this.#emit({ kind: "async-questions", itemId, questionCount: count, ...envelope });
  }

  #handleAsyncQuestionReply(params: Record<string, unknown>, item: Record<string, unknown>): void {
    const envelope: Record<string, unknown> = {};
    const threadId = readBoundedId(params.threadId);
    if (threadId !== null) envelope.threadId = threadId;
    const turnId = readBoundedId(params.turnId);
    if (turnId !== null) envelope.turnId = turnId;
    const content = readSingleUserText(item.content);
    if (content.kind === "unreadable") {
      // An unreadable committed user item could have hidden a reply.
      this.#emit({ kind: "async-input-unreadable", source: "user-input", ...envelope });
      return;
    }
    if (content.kind === "not-reply") return;
    const answers = parseAsyncQuestionReplyIds(content.text);
    if (answers === null || answers.length === 0) return;
    this.#emit({ kind: "async-question-reply", answers: Object.freeze(answers), ...envelope });
  }

  #handleItemPhase(method: string, params: Record<string, unknown>, item: Record<string, unknown>): void {
    // The provider discriminates item payloads with the serde tag `type`; the
    // projection key stays the closed `itemKind`.
    const itemType = typeof item.type === "string" ? item.type : null;
    if (itemType === null || !PROJECTED_ITEM_TYPES.has(itemType)) return;
    const itemId = readBoundedId(item.id);
    if (itemId === null) return;
    const event: Record<string, unknown> = {
      kind: "item-phase",
      phase: method === "item/started" ? "started" : "completed",
      itemKind: itemType,
      itemId,
    };
    const threadId = readBoundedId(params.threadId);
    if (threadId !== null) event.threadId = threadId;
    const turnId = readBoundedId(params.turnId);
    if (turnId !== null) event.turnId = turnId;
    const category = PROJECTED_ITEM_TYPES.get(itemType);
    if (category !== undefined) event.toolCategory = category;
    this.#emit(event);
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

/* ------------------------------------------------------------------ relay */

/** Start one private relay in front of one owned backend capability. */
export function startNativeCodexTuiRelay(input: NativeCodexTuiRelayInput): NativeCodexTuiRelayLease {
  return new NativeCodexTuiRelayLeaseImpl(input);
}

interface OwnedBackendTarget {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly authority: string;
}

/** The only dial target this relay will ever accept: the owned loopback cap. */
function resolveOwnedBackendTarget(backend: OwnedCodexBackendReady): OwnedBackendTarget | null {
  if (!isRecord(backend)) return null;
  if (typeof backend.readObserverBearer !== "function") return null;
  if (typeof backend.createTuiConnection !== "function") return null;
  const endpoint = backend.endpoint;
  if (typeof endpoint !== "string") return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "ws:") return null;
  // Numeric IPv4 loopback only: no DNS name, no `localhost`, no `::1`, no host.
  if (url.hostname !== "127.0.0.1") return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  if (url.search.length > 0 || url.hash.length > 0) return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  const port = Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  return { host: "127.0.0.1", port, authority: `127.0.0.1:${port}` };
}

/**
 * Derive the backend lease's reserved TUI auth environment NAME from its own
 * connection material. The value is never retained by this module.
 */
function deriveAuthEnvName(backend: OwnedCodexBackendReady): string | null {
  let material: OwnedCodexTuiConnection;
  try {
    material = backend.createTuiConnection();
  } catch {
    return null;
  }
  if (!isRecord(material) || !Array.isArray(material.args) || !isRecord(material.env)) return null;
  const index = material.args.indexOf("--remote-auth-token-env");
  if (index < 0) return null;
  const name = material.args[index + 1];
  if (typeof name !== "string" || name.length === 0 || name.length > 256) return null;
  if (/[\u0000-\u001F\u007F]/.test(name)) return null;
  const value = material.env[name];
  if (typeof value !== "string" || value.length === 0) return null;
  return name;
}

/** Internal plumbing handed to one connection; never part of the public lease. */
interface RelayConnectionHooks {
  readonly deliver: (event: NativeCodexTuiRelayMetadataEvent) => void;
  readonly countForwardedBytes: (direction: "to-backend" | "to-client", bytes: number) => void;
  readonly registerSocket: (socket: net.Socket) => void;
  readonly releaseSocket: (socket: net.Socket) => void;
  readonly clearActive: (connection: RelayConnection) => void;
  readonly tapEnabled: () => boolean;
}

class NativeCodexTuiRelayLeaseImpl implements NativeCodexTuiRelayLease {
  readonly #backend: OwnedCodexBackendReady;
  readonly #onMetadata: (event: NativeCodexTuiRelayMetadataEvent) => void;
  /** The owner's private capture edge, or null when this relay has none. */
  readonly #rootItemEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null;
  readonly #acceptedUserSteer: ((threadId: string, turnId: string) => void) | null;
  readonly #handshakeTimeoutMs: number;
  readonly #metadataMaxMessageBytes: number;
  readonly #readiness: Promise<NativeCodexTuiRelayReadiness>;
  readonly #settlement: Promise<NativeCodexTuiRelaySettlement>;
  readonly #listener: net.Server;
  readonly #sockets = new Set<net.Socket>();
  readonly #hooks: RelayConnectionHooks;

  #readinessResolve!: (value: NativeCodexTuiRelayReadiness) => void;
  #readinessReject!: (error: Error) => void;
  #settlementResolve!: (value: NativeCodexTuiRelaySettlement) => void;
  #readinessState: "pending" | "fulfilled" | "rejected" = "pending";
  #settlementState: "pending" | "settled" = "pending";

  #phase: "starting" | "listening" | "stopping" | "stopped" = "starting";
  #stopRequested = false;
  #listening = false;
  #listenerClosed = false;
  #active: RelayConnection | null = null;
  #connectionGenerations = 0;
  #refusedUnauthenticated = 0;
  #refusedBusy = 0;
  #refusedMalformed = 0;
  #metadataTapEnabled = true;
  #metadataCallbackErrors = 0;
  #forwardedToBackend = 0;
  #forwardedToClient = 0;

  constructor(input: NativeCodexTuiRelayInput) {
    if (typeof input?.onMetadata !== "function") {
      throw new NativeCodexTuiRelayError("backend-capability-invalid");
    }
    const target = resolveOwnedBackendTarget(input.backend);
    if (target === null) throw new NativeCodexTuiRelayError("backend-endpoint-invalid");

    this.#backend = input.backend;
    this.#onMetadata = input.onMetadata;
    this.#rootItemEdge = typeof input.onRootItemEdge === "function" ? input.onRootItemEdge : null;
    this.#acceptedUserSteer = typeof input.onAcceptedUserSteer === "function" ? input.onAcceptedUserSteer : null;
    const requestedTimeout = input.handshakeTimeoutMs ?? NATIVE_CODEX_TUI_RELAY_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#handshakeTimeoutMs = Number.isSafeInteger(requestedTimeout)
        && requestedTimeout >= NATIVE_CODEX_TUI_RELAY_MIN_HANDSHAKE_TIMEOUT_MS
      ? requestedTimeout
      : NATIVE_CODEX_TUI_RELAY_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const requestedBudget = input.metadataMaxMessageBytes ?? NATIVE_CODEX_TUI_RELAY_METADATA_MAX_MESSAGE_BYTES;
    this.#metadataMaxMessageBytes = Number.isSafeInteger(requestedBudget)
        && requestedBudget >= NATIVE_CODEX_TUI_RELAY_MIN_METADATA_MESSAGE_BYTES
      ? requestedBudget
      : NATIVE_CODEX_TUI_RELAY_METADATA_MAX_MESSAGE_BYTES;

    this.#readiness = new Promise<NativeCodexTuiRelayReadiness>((resolve, reject) => {
      this.#readinessResolve = resolve;
      this.#readinessReject = reject;
    });
    this.#settlement = new Promise<NativeCodexTuiRelaySettlement>((resolve) => {
      this.#settlementResolve = resolve;
    });

    this.#hooks = {
      deliver: (event) => this.#deliver(event),
      countForwardedBytes: (direction, bytes) => {
        if (direction === "to-backend") this.#forwardedToBackend += bytes;
        else this.#forwardedToClient += bytes;
      },
      registerSocket: (socket) => {
        this.#sockets.add(socket);
      },
      releaseSocket: (socket) => {
        if (!this.#sockets.delete(socket)) return;
        this.#maybeSettle();
      },
      clearActive: (connection) => {
        if (this.#active === connection) this.#active = null;
      },
      tapEnabled: () => this.#metadataTapEnabled,
    };

    this.#listener = net.createServer((socket) => this.#onClientSocket(socket, target));
    this.#listener.on("listening", () => this.#onListening());
    this.#listener.on("error", () => this.#onListenError());
    this.#listener.on("close", () => this.#markListenerClosed());

    // The lease is retained synchronously; the bind itself is asynchronous.
    this.#listener.listen(0, "127.0.0.1");
  }

  get readinessPromise(): Promise<NativeCodexTuiRelayReadiness> {
    return this.#readiness;
  }

  get settlementPromise(): Promise<NativeCodexTuiRelaySettlement> {
    return this.#settlement;
  }

  status(): NativeCodexTuiRelayStatus {
    return Object.freeze({
      phase: this.#phase,
      listening: this.#listening,
      stopRequested: this.#stopRequested,
      activeConnections: this.#active === null ? 0 : 1,
      connectionGenerations: this.#connectionGenerations,
      openSockets: this.#sockets.size,
      refusedUnauthenticated: this.#refusedUnauthenticated,
      refusedBusy: this.#refusedBusy,
      refusedMalformed: this.#refusedMalformed,
      metadataTapEnabled: this.#metadataTapEnabled,
      metadataCallbackErrors: this.#metadataCallbackErrors,
      forwardedBytesToBackend: this.#forwardedToBackend,
      forwardedBytesToClient: this.#forwardedToClient,
    });
  }

  requestStop(): void {
    if (this.#stopRequested) return;
    this.#stopRequested = true;
    if (this.#phase !== "stopped") this.#phase = "stopping";

    if (this.#readinessState === "pending") {
      this.#readinessState = "rejected";
      this.#readinessReject(new NativeCodexTuiRelayError("stopped"));
    }

    const active = this.#active;
    this.#active = null;
    try {
      active?.close("relay-stopped");
    } catch {
      // Contained: the socket's own `close` event still drives settlement.
    }
    for (const socket of [...this.#sockets]) {
      try {
        socket.destroy();
      } catch {
        // Contained: the socket's own `close` event still drives settlement.
      }
    }
    if (!this.#listenerClosed) {
      try {
        this.#listener.close(() => this.#markListenerClosed());
      } catch {
        this.#markListenerClosed();
      }
    }
    this.#maybeSettle();
  }

  peerModel(connectionId: string, threadId: string): string | undefined {
    return this.#active?.peerModel(connectionId, threadId);
  }

  peerTurnStartClear(connectionId: string, threadId: string): boolean {
    return this.#active?.peerTurnStartClear(connectionId, threadId) === true;
  }

  detachMetadataTap(): void {
    if (!this.#metadataTapEnabled) return;
    this.#metadataTapEnabled = false;
    this.#active?.detachTap();
  }

  /* ------------------------------------------------------------ internals */

  #markListenerClosed(): void {
    if (this.#listenerClosed) return;
    this.#listenerClosed = true;
    this.#listening = false;
    this.#maybeSettle();
  }

  #onListenError(): void {
    if (this.#readinessState === "pending") {
      this.#readinessState = "rejected";
      this.#readinessReject(new NativeCodexTuiRelayError(this.#stopRequested ? "stopped" : "listen-failed"));
    }
    // A failed bind has no open listener: there is nothing to wait on.
    this.#markListenerClosed();
  }

  /** Settlement requires real closes AND a requested stop or a failed bind. */
  #maybeSettle(): void {
    if (this.#settlementState !== "pending") return;
    if (!this.#listenerClosed || this.#sockets.size !== 0) return;
    if (!this.#stopRequested && this.#readinessState !== "rejected") return;
    this.#settlementState = "settled";
    this.#phase = "stopped";
    this.#listening = false;
    this.#settlementResolve(Object.freeze({
      status: "settled" as const,
      listenerClosed: true as const,
      socketsClosed: true as const,
      connectionGenerations: this.#connectionGenerations,
    }));
  }

  #onListening(): void {
    if (this.#listening || this.#listenerClosed) return;
    this.#listening = true;
    if (this.#stopRequested || this.#readinessState !== "pending") return;
    this.#phase = "listening";

    const address = this.#listener.address();
    if (address === null || typeof address === "string" || address.address !== "127.0.0.1") {
      this.#readinessState = "rejected";
      this.#readinessReject(new NativeCodexTuiRelayError("listen-failed"));
      this.requestStop();
      return;
    }
    const authEnvName = deriveAuthEnvName(this.#backend);
    if (authEnvName === null) {
      this.#readinessState = "rejected";
      this.#readinessReject(new NativeCodexTuiRelayError("backend-capability-invalid"));
      this.requestStop();
      return;
    }

    const port = address.port;
    const endpoint = `ws://127.0.0.1:${port}`;
    const backend = this.#backend;
    this.#readinessState = "fulfilled";
    this.#readinessResolve(Object.freeze({
      endpoint,
      port,
      createTuiConnection: (): OwnedCodexTuiConnection => {
        const material = backend.createTuiConnection();
        if (!isRecord(material) || !Array.isArray(material.args) || !isRecord(material.env)) {
          throw new NativeCodexTuiRelayError("backend-capability-invalid");
        }
        if (material.args.indexOf("--remote-auth-token-env") < 0 || material.env[authEnvName] === undefined) {
          throw new NativeCodexTuiRelayError("backend-capability-invalid");
        }
        // The TUI is only ever given the RELAY address; the backend authority
        // stays inside this relay.
        return Object.freeze({
          endpoint,
          args: Object.freeze(["--remote", endpoint, "--remote-auth-token-env", authEnvName]),
          env: material.env,
        });
      },
    }));
  }

  #onClientSocket(socket: net.Socket, target: OwnedBackendTarget): void {
    if (this.#stopRequested) {
      try {
        socket.destroy();
      } catch {
        // Nothing else to do.
      }
      return;
    }
    this.#sockets.add(socket);
    socket.setNoDelay(true);
    socket.on("close", () => {
      if (!this.#sockets.delete(socket)) return;
      this.#maybeSettle();
    });
    socket.on("error", () => {
      // A refused or failed handshake socket is a transport fact, not metadata.
    });

    // Bounded handshake buffering, then the socket is handed to a generation.
    // Only bytes up to the header terminator count against the header bound: a
    // genuine handshake can arrive coalesced with the TUI's first frames.
    let buffered: Buffer = Buffer.alloc(0);
    let settled = false;
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const end = findHeaderEnd(buffered);
      if (end < 0) {
        // No terminator yet, so everything held so far is header bytes.
        if (buffered.length > NATIVE_CODEX_TUI_RELAY_MAX_REQUEST_HEADER_BYTES) {
          settled = true;
          socket.removeListener("data", onData);
          this.#refusedMalformed += 1;
          refuseHttp(socket, 400);
        }
        return;
      }

      settled = true;
      socket.removeListener("data", onData);
      if (end > NATIVE_CODEX_TUI_RELAY_MAX_REQUEST_HEADER_BYTES) {
        this.#refusedMalformed += 1;
        refuseHttp(socket, 400);
        return;
      }
      const headBytes = buffered.subarray(0, end);
      const preface = Buffer.from(buffered.subarray(end + 4));
      buffered = Buffer.alloc(0);
      const parsed = parseUpgradeHead(headBytes);
      if (parsed === null || !parsed.websocketUpgrade || !parsed.hasWebSocketKey || parsed.hostCount > 1) {
        this.#refusedMalformed += 1;
        refuseHttp(socket, 400);
        return;
      }

      let expectedBearer: string;
      try {
        expectedBearer = this.#backend.readObserverBearer();
        if (typeof expectedBearer !== "string" || expectedBearer.length === 0) {
          throw new NativeCodexTuiRelayError("backend-capability-invalid");
        }
      } catch {
        // The owned capability is unusable; refusing is the only safe answer.
        this.#refusedMalformed += 1;
        refuseHttp(socket, 503);
        return;
      }
      if (parsed.authorizationToken === null || !bearerMatches(parsed.authorizationToken, expectedBearer)) {
        this.#refusedUnauthenticated += 1;
        refuseHttp(socket, 401);
        return;
      }

      const connection = this.#acceptGeneration(socket, parsed, preface, target);
      if (connection === null) {
        // Transport-level refusal of a second concurrent TUI connection. No
        // JSON-RPC byte is produced, and the live generation is untouched.
        refuseHttp(socket, 503);
        return;
      }
      connection.start();
    };
    socket.on("data", onData);
  }

  /** Accept one authenticated handshake as a new connection generation. */
  #acceptGeneration(
    client: net.Socket,
    parsed: ParsedUpgradeHead,
    preface: Buffer,
    target: OwnedBackendTarget,
  ): RelayConnection | null {
    if (this.#active !== null || this.#stopRequested) {
      this.#refusedBusy += 1;
      return null;
    }
    this.#connectionGenerations += 1;
    const connection = new RelayConnection({
      hooks: this.#hooks,
      client,
      preface,
      head: rebuildHeadForBackend(parsed, target.authority),
      target,
      handshakeTimeoutMs: this.#handshakeTimeoutMs,
      metadataMaxMessageBytes: this.#metadataMaxMessageBytes,
      connectionId: randomBytes(12).toString("base64url"),
      rootEdge: this.#rootItemEdge === null ? null : (notice) => this.#deliverRootEdge(notice),
      acceptedUserSteer: this.#acceptedUserSteer === null
        ? null
        : (threadId, turnId) => this.#deliverAcceptedUserSteer(threadId, turnId),
    });
    this.#active = connection;
    return connection;
  }

  /** Deliver one closed metadata event; a consumer throw is contained. */
  #deliver(event: NativeCodexTuiRelayMetadataEvent): void {
    if (!this.#metadataTapEnabled) return;
    try {
      this.#onMetadata(event);
    } catch {
      this.#metadataCallbackErrors += 1;
    }
  }

  /**
   * Deliver one bounded capture notice to the owner's private edge. A throw is
   * contained exactly like a metadata consumer throw: this relay's counters
   * deliberately do not grow, because the capture edge is not part of the
   * transport's observable status and adding a field there would change it.
   */
  #deliverRootEdge(notice: NativeCodexTuiRelayRootEdgeNotice): void {
    const edge = this.#rootItemEdge;
    if (edge === null || !this.#metadataTapEnabled) return;
    try {
      edge(notice);
    } catch {
      // Contained. Forwarding and metadata are unaffected.
    }
  }

  /** #1220: deliver one accepted-steer signal; a throw is contained like the capture edge's. */
  #deliverAcceptedUserSteer(threadId: string, turnId: string): void {
    const sink = this.#acceptedUserSteer;
    if (sink === null || !this.#metadataTapEnabled) return;
    try {
      sink(threadId, turnId);
    } catch {
      // Contained. Forwarding and metadata are unaffected.
    }
  }
}

/** One accepted TUI connection and the owned backend connection it fronts. */
class RelayConnection {
  readonly #hooks: RelayConnectionHooks;
  readonly #client: net.Socket;
  readonly #target: OwnedBackendTarget;
  readonly #connectionId: string;
  readonly #metadataMaxMessageBytes: number;
  readonly #handshakeTimeoutMs: number;
  /** The owner's private capture edge for this generation, or null. */
  readonly #rootEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null;
  /** #1220: the owner's private accepted-steer signal for this generation, or null. */
  readonly #acceptedUserSteer: ((threadId: string, turnId: string) => void) | null;

  #head: Buffer;
  #preface: Buffer;
  #backendSocket: net.Socket | null = null;
  #backendHead: Buffer = Buffer.alloc(0);
  #pendingClientChunks: Buffer[] = [];
  #pendingClientBytes = 0;
  /**
   * Client bytes copied to the backend before the tap existed, kept for tapping.
   * Retention is bounded by the metadata read budget: once a whole chunk cannot
   * be retained, the retained bytes may end inside a frame, so no later replay
   * can be trusted and metadata is withdrawn for the whole generation.
   */
  #preTapClientBytes: Buffer[] = [];
  #preTapClientBytesLength = 0;
  #preTapClientOverflow = false;
  #timer: NodeJS.Timeout | undefined;
  #phase: "dialing" | "awaiting-response" | "forwarding" | "closed" = "dialing";
  #closed = false;
  #tapEnabled: boolean;
  #sequence = 0;
  #tap: MetadataTap | null = null;
  #clientScanner: WebSocketFrameScanner | null = null;
  #backendScanner: WebSocketFrameScanner | null = null;
  #metadataRetired = false;
  /** Close completeness only: some metadata-unavailable notice (any scope) was emitted. */
  #metadataLoss = false;
  /**
   * Some scanned bytes may never have reached their destination: dropped
   * because it no longer accepted writes, failed in the write, or still
   * buffered (undrained) when this generation was torn down.
   */
  #forwardingIncomplete = false;
  /**
   * #911: some client-to-backend bytes were dropped or failed in the write
   * (sticky): no later write completion can prove a reply forwarded, since its
   * earlier fragments may be the ones lost.
   */
  #backendForwardingFailed = false;
  /** #911: the sequence of the latest `input-response` this generation projected. */
  #lastInputReplyScan: number | undefined;
  /** Forwarded chunks whose socket write callback has not yet completed. */
  #pendingForwardWrites = 0;
  /**
   * Close completeness only: the side whose close signal came FIRST, ordered
   * across both directions and both kinds of signal (a scanned WebSocket Close
   * frame or a readable orderly EOF).
   */
  #closeInitiator: "client" | "backend" | undefined;
  /** Close completeness only: each socket's readable side reached orderly EOF. */
  #clientEnded = false;
  #backendEnded = false;
  /** Close completeness only: either socket reported an error. */
  #socketError = false;
  /** Close completeness only: the bounded wait for the peer's own orderly close. */
  #peerCloseTimer: NodeJS.Timeout | undefined;

  constructor(options: {
    readonly hooks: RelayConnectionHooks;
    readonly client: net.Socket;
    readonly preface: Buffer;
    readonly head: Buffer;
    readonly target: OwnedBackendTarget;
    readonly handshakeTimeoutMs: number;
    readonly metadataMaxMessageBytes: number;
    readonly connectionId: string;
    readonly rootEdge: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null;
    readonly acceptedUserSteer: ((threadId: string, turnId: string) => void) | null;
  }) {
    this.#hooks = options.hooks;
    this.#client = options.client;
    this.#preface = options.preface;
    this.#head = options.head;
    this.#target = options.target;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs;
    this.#metadataMaxMessageBytes = options.metadataMaxMessageBytes;
    this.#connectionId = options.connectionId;
    this.#rootEdge = options.rootEdge;
    this.#acceptedUserSteer = options.acceptedUserSteer;
    this.#tapEnabled = options.hooks.tapEnabled();
  }

  start(): void {
    this.#client.setNoDelay(true);
    this.#client.on("data", (chunk: Buffer) => this.#onClientData(chunk));
    this.#client.on("end", () => {
      this.#clientEnded = true;
      this.#closeInitiator ??= "client";
      const backendSocket = this.#backendSocket;
      if (backendSocket !== null && backendSocket.writable) backendSocket.end();
    });
    this.#client.on("error", () => {
      this.#socketError = true;
      this.#fail("client-closed");
    });
    this.#client.on("close", () => this.#onSocketClose(
      this.#client,
      this.#backendSocket,
      "client-closed",
    ));

    let backendSocket: net.Socket;
    try {
      // The exact owned backend endpoint, and nothing else. No port scan.
      backendSocket = net.connect({ host: this.#target.host, port: this.#target.port });
    } catch {
      this.#fail("backend-closed");
      return;
    }
    this.#backendSocket = backendSocket;
    this.#hooks.registerSocket(backendSocket);
    backendSocket.setNoDelay(true);
    backendSocket.on("connect", () => this.#onBackendConnect());
    backendSocket.on("data", (chunk: Buffer) => this.#onBackendData(chunk));
    backendSocket.on("end", () => {
      this.#backendEnded = true;
      this.#closeInitiator ??= "backend";
      if (this.#client.writable) this.#client.end();
    });
    backendSocket.on("error", () => {
      this.#socketError = true;
      this.#fail("backend-closed");
    });
    backendSocket.on("close", () => {
      this.#hooks.releaseSocket(backendSocket);
      this.#onSocketClose(backendSocket, this.#client, "backend-closed");
    });

    this.#timer = setTimeout(() => this.#fail("handshake-timeout"), this.#handshakeTimeoutMs);
    this.#timer.unref?.();
  }

  /**
   * A source socket's `close` does not prove that the opposite socket flushed
   * what it queued. After an orderly EOF, the final forwarded bytes can still
   * be sitting in the destination's writable queue, so destroying it there
   * would drop them: this drains the destination first and only then closes the
   * generation. Errors, aborted handshakes, and an explicit stop keep destroying
   * immediately.
   */
  #onSocketClose(
    source: net.Socket,
    destination: net.Socket | null,
    reason: NativeCodexTuiRelayGenerationCloseReason,
  ): void {
    if (this.#closed) return;
    if (
      this.#phase !== "forwarding"
      || !source.readableEnded
      || destination === null
      || destination.destroyed
      || destination.writableFinished
    ) {
      this.#closeAfterPeer(reason, destination);
      return;
    }
    const finish = (): void => {
      destination.removeListener("finish", finish);
      destination.removeListener("close", finish);
      this.#closeAfterPeer(reason, destination);
    };
    destination.once("finish", finish);
    destination.once("close", finish);
    // The orderly-EOF handler already half-closed the destination when it could;
    // never call `end()` twice, just wait for the queue to drain.
    if (!destination.writableEnded) destination.end();
  }

  /**
   * Close now, unless this close could still attest complete client metadata
   * and only the peer's own orderly close is missing: then wait for the peer's
   * `close` (its readable EOF and drained writes), bounded by
   * {@link NATIVE_CODEX_TUI_RELAY_CLOSE_ATTESTATION_WAIT_MS}. Whatever arrives
   * meanwhile is still scanned; a timeout or anything less closes without the
   * attestation. A close that could never be attested is not delayed.
   */
  #closeAfterPeer(reason: NativeCodexTuiRelayGenerationCloseReason, peer: net.Socket | null): void {
    if (this.#closed) return;
    if (peer === null || peer.destroyed || this.#peerCloseTimer !== undefined || !this.#attestableSoFar()) {
      this.#fail(reason);
      return;
    }
    const done = (): void => {
      peer.removeListener("close", done);
      this.#fail(reason);
    };
    peer.once("close", done);
    this.#peerCloseTimer = setTimeout(done, NATIVE_CODEX_TUI_RELAY_CLOSE_ATTESTATION_WAIT_MS);
    this.#peerCloseTimer.unref?.();
  }

  /** Close this generation. Real `close` events still drive settlement. */
  close(reason: NativeCodexTuiRelayGenerationCloseReason): void {
    this.#fail(reason);
  }

  detachTap(): void {
    if (!this.#tapEnabled) return;
    this.#tapEnabled = false;
    this.#clientScanner?.disable();
    this.#backendScanner?.disable();
    this.#tap = null;
  }

  /* ------------------------------------------------------------ internals */

  #onBackendConnect(): void {
    if (this.#closed) return;
    this.#phase = "awaiting-response";
    const backendSocket = this.#backendSocket;
    if (backendSocket === null) return;
    backendSocket.write(this.#head);
    this.#head = Buffer.alloc(0);
    const queued = this.#pendingClientChunks;
    this.#pendingClientChunks = [];
    this.#pendingClientBytes = 0;
    if (this.#preface.length > 0) {
      this.#hooks.countForwardedBytes("to-backend", this.#preface.length);
      this.#retainForTap(this.#preface);
      this.#write(backendSocket, this.#preface, this.#client);
      this.#preface = Buffer.alloc(0);
    }
    // Bytes the TUI sent while dialing are re-issued in their original order.
    for (const chunk of queued) {
      this.#hooks.countForwardedBytes("to-backend", chunk.length);
      this.#retainForTap(chunk);
      this.#write(backendSocket, chunk, this.#client);
    }
  }

  /**
   * Client bytes copied to the backend before the backend's 101 (the handshake
   * preface and anything sent while dialing) are still part of the tapped
   * stream. Copies are retained under the metadata read budget and fed to the
   * scanner the moment it exists. If any whole chunk had to be omitted, the
   * retained bytes can end mid-frame, so metadata is withdrawn for the whole
   * connection instead of resuming on a possibly desynchronized stream.
   * Forwarding never waits for this.
   */
  #retainForTap(chunk: Buffer): void {
    if (!this.#tapEnabled || chunk.length === 0 || this.#preTapClientOverflow) return;
    if (this.#preTapClientBytesLength + chunk.length > this.#metadataMaxMessageBytes) {
      this.#preTapClientOverflow = true;
      return;
    }
    this.#preTapClientBytes.push(Buffer.from(chunk));
    this.#preTapClientBytesLength += chunk.length;
  }

  #onClientData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#phase === "forwarding") {
      const backendSocket = this.#backendSocket;
      if (backendSocket === null) return;
      const previousReplyScan = this.#lastInputReplyScan;
      this.#clientScanner?.observe(chunk);
      if (this.#closeInitiator === undefined && this.#clientScanner?.closeFrameSeen() === true) {
        this.#closeInitiator = "client";
      }
      this.#hooks.countForwardedBytes("to-backend", chunk.length);
      // #911: a reply completed in this chunk is acknowledged once its write drains.
      const replyScan = this.#lastInputReplyScan;
      this.#write(backendSocket, chunk, this.#client, replyScan === previousReplyScan ? undefined : replyScan);
      return;
    }
    if (this.#phase === "awaiting-response") {
      // Connected, but the tap does not start until the backend's 101 was seen:
      // these bytes are copied now and tapped as soon as the tap exists.
      const backendSocket = this.#backendSocket;
      if (backendSocket === null) return;
      this.#retainForTap(chunk);
      this.#hooks.countForwardedBytes("to-backend", chunk.length);
      this.#write(backendSocket, chunk, this.#client);
      return;
    }
    // The backend dial is still pending: queue under a bounded window so the
    // genuine byte order is preserved without unbounded buffering. The same
    // copies are retained for the tap when the handshake completes.
    this.#pendingClientBytes += chunk.length;
    if (this.#pendingClientBytes > NATIVE_CODEX_TUI_RELAY_MAX_PREFLIGHT_BYTES) {
      this.#fail("preflight-overflow");
      return;
    }
    this.#pendingClientChunks.push(Buffer.from(chunk));
  }

  #onBackendData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#phase === "forwarding") {
      this.#backendScanner?.observe(chunk);
      if (this.#closeInitiator === undefined && this.#backendScanner?.closeFrameSeen() === true) {
        this.#closeInitiator = "backend";
      }
      const backendSocket = this.#backendSocket;
      if (backendSocket === null) return;
      this.#hooks.countForwardedBytes("to-client", chunk.length);
      this.#write(this.#client, chunk, backendSocket);
      return;
    }
    if (this.#phase !== "awaiting-response") return;

    this.#backendHead = Buffer.concat([this.#backendHead, chunk]);
    const end = findHeaderEnd(this.#backendHead);
    if (end < 0) {
      // No terminator yet: everything held so far is header bytes, and only
      // those count against the header bound. Trailing frame bytes that share
      // this read are not a violation.
      if (this.#backendHead.length > NATIVE_CODEX_TUI_RELAY_MAX_RESPONSE_HEADER_BYTES) {
        this.#fail("backend-handshake-rejected");
      }
      return;
    }
    if (end > NATIVE_CODEX_TUI_RELAY_MAX_RESPONSE_HEADER_BYTES) {
      this.#fail("backend-handshake-rejected");
      return;
    }
    const headBytes = this.#backendHead.subarray(0, end + 4);
    const rest = this.#backendHead.subarray(end + 4);
    this.#backendHead = Buffer.alloc(0);

    const parsed = parseResponseHead(headBytes);
    if (parsed === null || parsed.statusCode !== 101) {
      // The backend's own refusal is copied to the TUI exactly, flushed, and
      // only then is the generation closed. The armed handshake timeout stays
      // as a backstop if the flush callback never lands.
      try {
        this.#client.write(headBytes, () => this.#fail("backend-handshake-rejected"));
      } catch {
        this.#fail("backend-handshake-rejected");
      }
      return;
    }

    // A successful upgrade reaches the TUI exactly as the backend produced it.
    if (this.#client.writable) this.#client.write(headBytes);

    this.#clearTimer();
    this.#phase = "forwarding";
    if (this.#tapEnabled) {
      this.#tap = new MetadataTap(
        (event) => this.#emit(event),
        () => this.#emit({ kind: "metadata-unavailable", scope: "connection", reason: "correlation-overflow" }),
        () => this.#sequence,
        this.#rootEdge,
        this.#acceptedUserSteer,
      );
      this.#clientScanner = new WebSocketFrameScanner(
        true,
        this.#metadataMaxMessageBytes,
        (text, isWellFormedText) => this.#tap?.observeClientToBackend(text, isWellFormedText),
        (scope, reason) => this.#routeUnavailable(scope, reason),
      );
      this.#backendScanner = new WebSocketFrameScanner(
        false,
        this.#metadataMaxMessageBytes,
        (text, isWellFormedText) => this.#tap?.observeBackendToClient(text, isWellFormedText),
        (scope, reason) => this.#routeUnavailable(scope, reason),
      );
      if (parsed.compressionNegotiated) this.#withdrawConnectionMetadata("compressed-stream");
      // Omitted pre-tap bytes can split a frame, so the retained bytes and all
      // later traffic are no longer a valid stream to project from.
      if (this.#preTapClientOverflow) this.#withdrawConnectionMetadata("message-oversize");
      // Client bytes that were forwarded before the 101 are tapped now, in
      // stream order ahead of any later client data.
      for (const chunk of this.#preTapClientBytes) {
        this.#clientScanner?.observe(chunk);
      }
    }
    this.#preTapClientBytes = [];
    this.#preTapClientBytesLength = 0;
    this.#preTapClientOverflow = false;
    if (rest.length > 0) this.#onBackendData(rest);
  }

  /** Message-scope notices keep the tap alive; connection-scope retires it. */
  #routeUnavailable(scope: "connection" | "message", reason: NativeCodexTuiRelayMetadataUnavailableReason): void {
    if (scope === "connection") {
      this.#withdrawConnectionMetadata(reason);
      return;
    }
    this.#emit({ kind: "metadata-unavailable", scope: "message", reason });
  }

  /**
   * Retire metadata for the whole connection generation: an undecodable stream
   * or a frame the scanner could not follow means later messages can no longer
   * be correlated, so the tap stops projecting and its pending correlation state
   * is dropped. Only the closed reason crosses the boundary, and forwarding is
   * never affected.
   */
  #withdrawConnectionMetadata(reason: NativeCodexTuiRelayMetadataUnavailableReason): void {
    if (this.#metadataRetired || !this.#tapEnabled) return;
    this.#metadataRetired = true;
    this.#tap = null;
    this.#clientScanner?.disable();
    this.#backendScanner?.disable();
    this.#emit({ kind: "metadata-unavailable", scope: "connection", reason });
  }

  #write(destination: net.Socket, chunk: Buffer, source: net.Socket, replyThrough?: number): void {
    const toBackend = destination === this.#backendSocket;
    if (destination.destroyed || !destination.writable) {
      this.#forwardingIncomplete = true;
      if (toBackend) this.#backendForwardingFailed = true;
      return;
    }
    // A successful `write()` is no drain receipt: only its callback is.
    this.#pendingForwardWrites += 1;
    const accepted = destination.write(chunk, (error) => {
      this.#pendingForwardWrites -= 1;
      if (error) {
        this.#forwardingIncomplete = true;
        if (toBackend) this.#backendForwardingFailed = true;
      } else if (toBackend && replyThrough !== undefined && !this.#closed && !this.#backendForwardingFailed) {
        // #911: ordered completion acknowledges every reply scanned through here.
        this.#emit({ kind: "input-responses-forwarded", replyThrough });
      }
    });
    if (accepted) return;
    source.pause();
    destination.once("drain", () => {
      if (!this.#closed && !source.destroyed) source.resume();
    });
  }

  #emit(event: Record<string, unknown>): void {
    if (!this.#tapEnabled) return;
    if (event.kind === "metadata-unavailable") this.#metadataLoss = true;
    this.#sequence += 1;
    if (event.kind === "input-response") this.#lastInputReplyScan = this.#sequence;
    // Frozen: a consumer cannot mutate a delivered projection.
    this.#hooks.deliver(Object.freeze({
      ...event,
      connectionId: this.#connectionId,
      sequence: this.#sequence,
    }) as NativeCodexTuiRelayMetadataEvent);
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  peerModel(connectionId: string, threadId: string): string | undefined {
    if (this.#connectionId !== connectionId || this.#phase !== "forwarding"
      || this.#socketError || !this.#tapEnabled || this.#metadataRetired || this.#metadataLoss) return undefined;
    return this.#tap?.peerModel(threadId);
  }

  peerTurnStartClear(connectionId: string, threadId: string): boolean {
    return this.#connectionId === connectionId && this.#phase === "forwarding"
      && !this.#socketError && !this.#metadataRetired && !this.#metadataLoss
      && this.#clientScanner?.atFrameBoundary() === true && this.#tap?.peerTurnStartClear(threadId) === true;
  }

  /**
   * Everything the attestation needs except both sockets' own orderly close:
   * still forwarding, no socket error, the TUI's close signal first (its
   * WebSocket Close frame or its EOF, before any backend Close frame or EOF),
   * and a complete, quiescent projection at a frame boundary in both directions.
   */
  #attestableSoFar(): boolean {
    return this.#phase === "forwarding" && !this.#socketError && this.#closeInitiator === "client"
      && this.#tapEnabled && !this.#metadataRetired && !this.#metadataLoss
      && this.#tap !== null && this.#tap.quiescent()
      && this.#clientScanner !== null && this.#clientScanner.atFrameBoundary()
      && this.#backendScanner !== null && this.#backendScanner.atFrameBoundary();
  }

  /**
   * Whether this generation's close can attest complete client metadata (see
   * `clientMetadataComplete`): both readable sides reached orderly EOF and both
   * sockets' writes drained, on top of {@link #attestableSoFar}. Read before any
   * close state is torn down.
   */
  #clientMetadataComplete(reason: NativeCodexTuiRelayGenerationCloseReason): boolean {
    const backend = this.#backendSocket;
    return (reason === "client-closed" || reason === "backend-closed") && !this.#forwardingIncomplete
      && this.#attestableSoFar()
      && this.#clientEnded && this.#backendEnded && this.#client.readableEnded && this.#client.writableFinished
      && backend !== null && backend.readableEnded && backend.writableFinished;
  }

  #fail(reason: NativeCodexTuiRelayGenerationCloseReason): void {
    if (this.#closed) return;
    // A forwarded chunk still undrained at teardown may never arrive.
    if (this.#pendingForwardWrites !== 0) this.#forwardingIncomplete = true;
    const complete = this.#clientMetadataComplete(reason);
    this.#closed = true;
    this.#phase = "closed";
    this.#clearTimer();
    if (this.#peerCloseTimer !== undefined) {
      clearTimeout(this.#peerCloseTimer);
      this.#peerCloseTimer = undefined;
    }
    this.#hooks.clearActive(this);
    if (this.#tapEnabled) {
      this.#emit({
        kind: "generation-closed",
        reason,
        ...(complete ? { clientMetadataComplete: true } : {}),
        ...(this.#forwardingIncomplete ? { forwardingIncomplete: true } : {}),
      });
    }
    this.#tap = null;
    this.#clientScanner = null;
    this.#backendScanner = null;
    this.#pendingClientChunks = [];
    this.#pendingClientBytes = 0;
    this.#preTapClientBytes = [];
    this.#preTapClientBytesLength = 0;
    this.#head = Buffer.alloc(0);
    this.#preface = Buffer.alloc(0);

    const backendSocket = this.#backendSocket;
    this.#backendSocket = null;
    try {
      this.#client.destroy();
    } catch {
      // Contained.
    }
    if (backendSocket !== null) {
      try {
        backendSocket.destroy();
      } catch {
        // Contained.
      }
    }
  }
}
