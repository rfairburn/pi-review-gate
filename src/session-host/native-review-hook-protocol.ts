/**
 * #736 slice 2: closed broker wire family for the BLOCKING native review lane.
 *
 * A hosted native Claude Code or Codex row runs one command hook on its `Stop`
 * and `UserPromptSubmit` events. That hook is the relay in
 * ./native-review-hook-relay: it connects to the host's ONE existing local
 * status broker (POSIX Unix socket or Windows named pipe — never a second
 * listener or address), authenticates with a per-owned-launch bootstrap the
 * host issued before that child spawned, sends exactly ONE request line, and
 * waits for the host's review verdict. This module is the framing contract both
 * ends share.
 *
 * This is a deliberately SEPARATE family from the Pi reporter contract
 * (./protocol), from the observe-only one-shot hooks (./native-hook-protocol),
 * and from the native MCP tool lane (./native-mcp-protocol): different frame
 * types, its own record/token map in the broker, and an independent token. The
 * observer family's invariant — a hook observer never authorizes, denies, or
 * blocks — is untouched here. THIS is the one family whose answer changes what
 * the provider does with a turn, which is exactly why it owns its own token and
 * its own bootstrap environment marker: a row's observer token can never be
 * mistaken for verdict authority, and vice versa.
 *
 * Wire shape (newline-delimited JSON, every field closed and strictly typed):
 *
 * - relay -> broker, the ONE and only request line, authenticated by this
 *   family's own strict decoder (never inside Pi hello/status semantics):
 *   `native_review_request` {instanceId, generation, backend, token, event,
 *   sessionId, turnId?, promptId?, stopHookActive?, backgroundTasks?,
 *   lastAssistantMessage?, prompt?, cwd?}. One line IS the whole request: the broker
 *   validates the complete decoded line before it clears the shared pre-auth
 *   deadline or reserves a review slot, so no partial request can hold either.
 *   A real `Stop` payload carries the assistant's answer text, so this family's
 *   line is larger than the legacy Pi/hook/MCP frame bounds; the broker
 *   therefore reads a request line under THIS family's own bound while every
 *   legacy frame limit and the pre-auth deadline stay exactly as they were, and
 *   this module's decoder still refuses anything over its own bound.
 * - broker -> relay, exactly one frame per authenticated request:
 *   `native_review_response` {action:"allow"|"block", reason?, userMessage?}
 *   or `native_review_error` {code:"busy"|"unavailable"|"failed"}.
 * - After writing a block to provider stdout, the relay returns the raw SHA-256
 *   digest of that exact answer line (including newline) and EOF. Only a broker
 *   tracking that handoff waits for the receipt. It is not another request.
 *
 * The connection is HELD open between those two frames — that is the family's
 * whole point — so the broker aborts the handler's signal when the socket
 * closes first, and the provider's own command-hook timeout (or the user
 * pressing Esc) is what ends a wait the host cannot finish. There is no
 * broker-side deadline on the held answer, and the relay imposes no deadline
 * that could cut a legitimately slow review short; its own backstop sits
 * INSIDE the provider's hook timeout (NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS below)
 * and exists only so an orphaned relay can never wait past the hook that
 * spawned it. There is still no queue, retry, replay, or second request on a
 * connection.
 *
 * Claude's PostToolUse and PostToolUseFailure use a separate one-shot
 * `native_review_tool_observation` line and fixed ACK. They authenticate with
 * the same launch bootstrap but never reserve a held request or get a verdict.
 * Only canonical evidence projections may cross on this path; the provider's
 * tool envelope is never sent.
 *
 * Privacy contract for held requests (closed field set): tool names, arguments,
 * results, transcript paths and other unselected provider fields are never
 * relayed. The relay selects the allowlist BEFORE it builds a
 * frame, and the broker's strict decoder rebuilds the request from the same
 * closed key set, so an extra field cannot reach the host callback. Prompt
 * text is the ONE exception and it is event-scoped: a `UserPromptSubmit`
 * request may carry the prompt the user is submitting, because the reviewer
 * cannot judge a turn it cannot see — the assistant answer is not written yet,
 * so the request IS the work under review. It is bounded message text with the
 * same rules as `lastAssistantMessage`, it travels only over this same
 * authenticated local broker connection (Unix socket or local named pipe,
 * per-launch token, never a network listener), and it is refused outright on a
 * `Stop` request, where the review already has the assistant's answer. Every
 * other event still has no path for prompt text. Identifiers
 * and paths are bounded strict text (no C0/DEL/C1 controls other than the
 * tab/CR/LF a real assistant message or review reason contains, and a fixed
 * UTF-8 byte cap). `backgroundTasks` is not a new shape: it is the SAME
 * validated membership projection the observer lane derives from a Claude
 * `background_tasks` snapshot (./native-hook-protocol
 * `deriveNativeHookBackgroundSnapshot`), with the same limits, so one provider
 * array is never described by two contracts.
 *
 * Delivery versus completion: `busy` means the host refused before reviewing
 * anything; `unavailable` means this host cannot answer right now; `failed`
 * means the review was attempted and produced no usable verdict. A connection
 * that closes mid-wait leaves both unknown. The relay maps every failure to one
 * user-visible "this turn was not reviewed" notice and NEVER blocks: a
 * transport failure must never loop a provider turn.
 *
 * The one exception to that notice rule is a relay that discovers its OWN
 * provider parent is gone: nobody is left to read a notice, so it destroys the
 * held connection (which aborts the host's review), writes nothing, and exits
 * zero. The same abandonment happens at the relay's own backstop deadline below.
 */

import { isAbsolute } from "node:path";
import {
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  MAX_OBSERVED_CONTENT_CHARS,
  MAX_OBSERVED_PATH_LENGTH,
  MAX_OBSERVED_PATHS_PER_EVENT,
  isBoundedEvidenceText,
  hasSafeRenderedKeys,
  projectObservedToolEvidence,
  uncapturedToolResultEvidence,
  uncapturedToolResultSummary,
  type EvidenceEvent,
} from "../evidence";
import { isRecord } from "../record-guard";
import { redactSensitiveText } from "../redaction";
import {
  isNativeHookShellLaunchTool,
  NATIVE_HOOK_SHELL_LAUNCH_TOOLS,
  MAX_NATIVE_HOOK_MEMBERS_ID_BYTES,
  MAX_NATIVE_HOOK_BACKGROUND_TASKS,
  NATIVE_HOOK_BACKGROUND_KINDS,
  deriveNativeHookBackgroundSnapshot,
  parseNativeHookBackgroundMembers,
  type NativeHookBackgroundMember,
} from "./native-hook-protocol";
import { isNativeMcpLocalPipeAddress, isValidNativeBrokerSocketPath } from "./native-mcp-protocol";
import { parseClaudeReviewManagedToolName } from "./native-review-managed-evidence";
import { isNativeCliBackend, type NativeCliBackend } from "./session-backend";

/**
 * Narrow child-environment marker carrying one owned launch's native review
 * bootstrap JSON. It is a SEPARATE marker from the observer family's
 * `PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP`, so a row that has both kinds of hook
 * never shares a secret between an observer and a verdict authority. The
 * per-owned-launch value is injected only into the child that runs this hook;
 * keeping it in the environment (never in provider hook command text) is what
 * lets a Codex command string stay byte-stable across rows.
 */
export const NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV = "PI_REVIEW_GATE_NATIVE_REVIEW_BOOTSTRAP";

export const NATIVE_REVIEW_HOOK_PROTOCOL_VERSION = 1;

/**
 * How long the provider may wait for one review hook attempt. This is the
 * provider-side ceiling on the ONE held request, and it is what makes a
 * reviewed turn's pause finite: an automatic review may legitimately take
 * minutes, so the ceiling is a full hour, and the user's own Esc (or the
 * provider killing the hook) stays the interactive out.
 *
 * It lives in this shared module because BOTH ends of the lane are bounded by
 * it: the launch preparation stamps it on the provider's hook handler
 * (./native-review-hook-launch-prep re-exports it unchanged), the relay runs its
 * own backstop a little inside it (./native-review-hook-relay), and the host's
 * coordinator aborts its review inside that (./native-review-coordinator) — so a
 * review can never outlive the hook that is waiting for it and answer nobody.
 */
export const NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS = 3600;

/** Maximum bootstrap JSON accepted from the child-environment marker. */
export const MAX_NATIVE_REVIEW_BOOTSTRAP_ENV_BYTES = 4096;

/**
 * Maximum provider hook stdin document read by the relay. A Stop payload
 * carries the assistant's last message, so this mirrors the observer lane's
 * one-megabyte observation bound: an oversized document becomes a closed
 * unavailable reason instead of an unbounded read.
 */
export const MAX_NATIVE_REVIEW_STDIN_BYTES = 1_048_576;

/** Maximum UTF-8 bytes of the conversation id or one turn id. */
export const MAX_NATIVE_REVIEW_ID_BYTES = 256;

/** Maximum UTF-8 bytes of the provider's own working directory. */
export const MAX_NATIVE_REVIEW_CWD_BYTES = 4096;

/**
 * Maximum UTF-8 bytes of the assistant message the provider reports last — the
 * text the host is asked to review. It rides inside the single request line, so
 * this family's request bound is derived from it.
 */
export const MAX_NATIVE_REVIEW_MESSAGE_BYTES = 64 * 1024;

/**
 * Maximum UTF-8 bytes of the user prompt a `UserPromptSubmit` request may
 * carry. It is bounded like the reviewed assistant message (multi-line allowed,
 * same message-text rules) because it rides inside the same single request
 * line. A `Stop` request never carries it, so this bound only ever applies to
 * the one event that needs the prompt to review against.
 */
export const MAX_NATIVE_REVIEW_PROMPT_BYTES = 64 * 1024;

/** Maximum UTF-8 bytes of a block reason the host shows the provider's model. */
export const MAX_NATIVE_REVIEW_REASON_BYTES = 256 * 1024;

/** Maximum UTF-8 bytes of the one-line notice the host shows the user. */
export const MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES = 4 * 1024;

/**
 * Shared maximum client line, newline included, for held requests and one-shot
 * observations. The held request needs the larger intake bound: the broker
 * need not parse a line to determine which cap applies.
 * Nothing admitted escapes to more than twice its UTF-8 length (`"`, `\`, the
 * tab/CR/LF a real assistant message contains, and a lone surrogate), so twice
 * the provider-text, path, and identifier bounds plus the closed
 * background-membership remainder (aggregate id bytes doubled, plus per-member
 * framing) plus the fixed key/token/version remainder is a provable bound for
 * everything this decoder admits. The focused suite asserts that a request built
 * at every bound at once still encodes inside it.
 *
 * This is THIS family's own bound. It is larger than the legacy Pi/hook/MCP
 * frame bounds because a review request carries the assistant's answer text; the
 * broker reads a review request under this bound and never raises the legacy
 * families' limits or the pre-auth deadline, and this decoder still refuses an
 * over-bound line rather than truncating it.
 */
export const MAX_NATIVE_REVIEW_CLIENT_FRAME_BYTES
  = 2 * (MAX_NATIVE_REVIEW_MESSAGE_BYTES + MAX_NATIVE_REVIEW_PROMPT_BYTES
    + MAX_NATIVE_REVIEW_CWD_BYTES + 3 * MAX_NATIVE_REVIEW_ID_BYTES)
    + 2 * MAX_NATIVE_HOOK_MEMBERS_ID_BYTES
    + MAX_NATIVE_HOOK_BACKGROUND_TASKS * 32
    + 1_024;
export const MAX_NATIVE_REVIEW_REQUEST_FRAME_BYTES = MAX_NATIVE_REVIEW_CLIENT_FRAME_BYTES;

/** Maximum verdict or error frame, newline included; same escape arithmetic. */
export const MAX_NATIVE_REVIEW_RESPONSE_FRAME_BYTES
  = 2 * (MAX_NATIVE_REVIEW_REASON_BYTES + MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES)
    + 1024;

/**
 * The only provider events this lane answers. `Stop` continues the same turn
 * with the reason as model-visible feedback; `UserPromptSubmit` blocks the
 * prompt. Adding another event is a protocol change, not a relay option.
 */
export const NATIVE_REVIEW_HOOK_EVENTS = Object.freeze(["Stop", "UserPromptSubmit"] as const);

export type NativeReviewHookEventName = (typeof NATIVE_REVIEW_HOOK_EVENTS)[number];

export const CLAUDE_REVIEW_TOOL_EVENTS = Object.freeze(["PostToolUse", "PostToolUseFailure"] as const);
export type ClaudeReviewToolEventName = (typeof CLAUDE_REVIEW_TOOL_EVENTS)[number];
export const CLAUDE_REVIEW_TOOL_HOOK_TIMEOUT_SECONDS = 4;
export const NATIVE_REVIEW_TOOL_OBSERVATION_ACK = '{"version":1,"type":"native_review_tool_observation_ack"}\n';
export const CLAUDE_REVIEW_EVIDENCE_ADAPTER = "claude-cli";
export const CLAUDE_REVIEW_EVIDENCE_TOOLS = Object.freeze([
  ...NATIVE_HOOK_SHELL_LAUNCH_TOOLS, "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch",
] as const);
export type ClaudeReviewEvidenceTool = (typeof CLAUDE_REVIEW_EVIDENCE_TOOLS)[number];

export function hasClaudeReviewToolEvidence(toolName: string): toolName is ClaudeReviewEvidenceTool {
  return (CLAUDE_REVIEW_EVIDENCE_TOOLS as readonly string[]).includes(toolName);
}

/**
 * #961: tools whose payload this lane may carry: the closed Claude built-in set
 * above, plus Review Gate's own managed MCP tools (./native-review-managed-evidence),
 * whose schemas this project defines. Every other root tool is identity only.
 */
export function hasClaudeReviewToolPayloadEvidence(toolName: string): boolean {
  return hasClaudeReviewToolEvidence(toolName) || parseClaudeReviewManagedToolName(toolName) !== undefined;
}

/**
 * Native delegation and third-party MCP calls have provider-defined payloads.
 * They use an explicit bounded projection rather than the closed built-in or
 * Review Gate managed schemas above. Keep the original predicate for the
 * original closed set; this predicate is used by the wire decoder for the
 * extended projection family.
 */
export function isClaudeReviewDelegatedToolName(toolName: string): boolean {
  return isClaudeReviewToolName(toolName) && redactSensitiveText(toolName) === toolName
    && (toolName === "Agent" || toolName === "Task"
      || (toolName.startsWith("mcp__") && parseClaudeReviewManagedToolName(toolName) === undefined));
}

export function hasClaudeReviewExtendedToolPayloadEvidence(toolName: string): boolean {
  return hasClaudeReviewToolPayloadEvidence(toolName) || isClaudeReviewDelegatedToolName(toolName);
}

/**
 * #961: the fixed summary of an identity-only result. A root call whose result
 * is not captured (any tool outside the payload set, or a payload this lane
 * could not retain) is still named in the evidence by its exact tool name, call
 * id, and genuine observed outcome — the provider event it arrived on
 * (`PostToolUse` success, `PostToolUseFailure` failure), or not reported for a shell
 * command that was interrupted or left running — with no payload and no failure
 * text. This summary is the only text such an edge carries. There is no
 * identity-only call: an uncaptured start stays absent, so an identity never
 * stands in for the start a same-turn response boundary requires.
 */
export const claudeReviewUncapturedResultSummary = uncapturedToolResultSummary;

/** The canonical identity-only result edge for one call. */
export function claudeReviewIdentityEvidence(
  toolName: string,
  toolId: string,
  isError: boolean | undefined,
  childAgentId?: string,
): NativeReviewToolEvidenceEvent {
  // The wire decoder compares these exact values, so neither is a display projection.
  return {
    ...uncapturedToolResultEvidence(toolName, CLAUDE_REVIEW_EVIDENCE_ADAPTER, toolId, isError),
    toolName, observationId: toolId,
    ...(childAgentId === undefined ? {} : { childAgentId }),
  };
}

/** True only for an edge exactly equal to {@link claudeReviewIdentityEvidence}'s shape for its own fields. */
export function isClaudeReviewIdentityEvidence(value: unknown): boolean {
  if (!isRecord(value) || Array.isArray(value) || typeof value.toolName !== "string" || typeof value.observationId !== "string"
    || value.phase !== "tool_result" || (value.isError !== undefined && typeof value.isError !== "boolean")
    || (value.childAgentId !== undefined && !isClaudeReviewChildAgentId(value.childAgentId))) return false;
  const expected = claudeReviewIdentityEvidence(value.toolName, value.observationId, value.isError, value.childAgentId);
  return JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    === JSON.stringify(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)));
}

export function isClaudeReviewToolEventName(value: unknown): value is ClaudeReviewToolEventName {
  return typeof value === "string" && (CLAUDE_REVIEW_TOOL_EVENTS as readonly string[]).includes(value);
}

/** Closed error codes the broker may answer; see the module comment. */
export const NATIVE_REVIEW_ERROR_CODES = Object.freeze(["busy", "unavailable", "failed"] as const);

export type NativeReviewErrorCode = (typeof NATIVE_REVIEW_ERROR_CODES)[number];

/**
 * Closed short reasons the RELAY may print in its "not reviewed" notice. They
 * describe the transport attempt only: never provider content, never a token,
 * never a path, and never a host-side diagnostic.
 */
export const NATIVE_REVIEW_UNAVAILABLE_REASONS = Object.freeze([
  "unconfigured",
  "event-mismatch",
  "input-malformed",
  "input-too-large",
  "input-not-utf8",
  "input-invalid",
  "input-timeout",
  "input-unavailable",
  "unreachable",
  "closed",
  "response-invalid",
  "busy",
  "unavailable",
  "failed",
  "error",
] as const);

export type NativeReviewUnavailableReason = (typeof NATIVE_REVIEW_UNAVAILABLE_REASONS)[number];

/**
 * One owned launch's native review bootstrap. It is returned before the native
 * child spawns and is invalidated by that registration's release or the
 * broker's disposal. Its key set is the same closed shape as the observer
 * family's bootstrap on purpose — the families are separated by the marker
 * name and by an independent token, and their wire frame types are disjoint —
 * so the address/identity/backend validation rules are identical.
 */
export interface NativeReviewBootstrap {
  version: 1;
  /** Existing broker endpoint (POSIX Unix socket or local Windows named pipe). */
  socketPath: string;
  generation: string;
  instanceId: string;
  backend: NativeCliBackend;
  token: string;
}

/** One authenticated review request on the wire. */
export interface NativeReviewRequestFrame {
  readonly version: 1;
  readonly type: "native_review_request";
  readonly instanceId: string;
  readonly generation: string;
  readonly backend: NativeCliBackend;
  readonly token: string;
  readonly event: NativeReviewHookEventName;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly promptId?: string;
  readonly stopHookActive?: boolean;
  /**
   * The provider's background snapshot in the observer lane's own membership
   * form (same entry shape, same per-array and aggregate id-byte limits): `[]`
   * is a positively observed empty in-flight set, and absence means the
   * provider omitted the array or an active entry carried no usable id — never
   * a shortened view. It is native provider observation only, never Pi
   * `backgroundTasks`/`backgroundShells`, ownership, or Stop authority. It is
   * projection data only, in exactly the observer lane's membership form, for
   * either review backend.
   */
  readonly backgroundTasks?: readonly NativeHookBackgroundMember[];
  /**
   * The assistant message this turn is reviewed on, inside the one request line.
   * An empty reported message is admitted as `""`, so "the assistant reported
   * nothing" is reviewable input rather than a malformed document.
   */
  readonly lastAssistantMessage?: string;
  /**
   * The prompt the user is submitting, admitted ONLY on `UserPromptSubmit`:
   * the reviewer must be able to see the request a turn is answering, and on
   * this event the assistant answer does not exist yet. Multi-line bounded
   * message text with exactly the `lastAssistantMessage` rules, and refused by
   * the decoder on a `Stop` request, where the reviewed text is the assistant's
   * answer instead.
   */
  readonly prompt?: string;
  readonly cwd?: string;
}

/**
 * Sanitized request delivered to the host callback: the authenticated request
 * line with every auth field (token, generation) and the broker-side routing id
 * removed, because the registration itself is the identity — same rule as the
 * observer family.
 */
export interface NativeReviewRequest {
  readonly backend: NativeCliBackend;
  readonly event: NativeReviewHookEventName;
  readonly sessionId: string;
  readonly turnId?: string;
  /** Claude's exact prompt_id, shared by the prompt, root tool events and Stop continuations. */
  readonly promptId?: string;
  readonly stopHookActive?: boolean;
  readonly backgroundTasks?: readonly NativeHookBackgroundMember[];
  readonly lastAssistantMessage?: string;
  /**
   * The submitted prompt, present only on a `UserPromptSubmit` request (the
   * decoder refuses it on `Stop`). The host review needs it: it is the only
   * statement of what the turn was asked to do.
   */
  readonly prompt?: string;
  readonly cwd?: string;
}

/** The same request before a backend is attached by the authenticated frame. */
export type NativeReviewProviderSelection = Omit<NativeReviewRequest, "backend">;

export type NativeReviewToolEvidenceEvent = Omit<EvidenceEvent, "sequence" | "exchangeSequence"> & {
  /** Native subagent scope; absent only for root tool activity. */
  childAgentId?: string;
};

/** Private ingress only. The registration binds the launch; root turnId is Claude prompt_id. */
export interface NativeReviewToolObservation {
  sessionId: string;
  turnId: string;
  toolId: string;
  /** The exact provider tool id remains observationId on each fragment. */
  childAgentId?: string;
  call?: NativeReviewToolEvidenceEvent;
  result?: NativeReviewToolEvidenceEvent;
  incomplete?: boolean;
}

interface NativeReviewToolObservationFrame extends NativeReviewToolObservation {
  readonly version: 1;
  readonly type: "native_review_tool_observation";
  readonly instanceId: string;
  readonly generation: string;
  readonly backend: "claude";
  readonly token: string;
}

/**
 * The host's answer. `block` requires a non-empty reason (the provider shows
 * it to its model, and on `UserPromptSubmit` it also blocks the prompt);
 * `userMessage` is the optional one-line notice shown to the user on either
 * action. It is a verdict about one turn, never a permission decision about a
 * tool, file, or command.
 */
export interface NativeReviewVerdict {
  readonly action: "allow" | "block";
  readonly reason?: string;
  readonly userMessage?: string;
}

/** Broker answer frame carrying a verdict. */
export interface NativeReviewResponseFrame {
  readonly version: 1;
  readonly type: "native_review_response";
  readonly action: "allow" | "block";
  readonly reason?: string;
  readonly userMessage?: string;
}

/** Broker answer frame carrying one closed failure. */
export interface NativeReviewErrorFrame {
  readonly version: 1;
  readonly type: "native_review_error";
  readonly code: NativeReviewErrorCode;
}

export type NativeReviewServerFrame = NativeReviewResponseFrame | NativeReviewErrorFrame;

/** Decoded request: the rebuilt auth frame plus the sanitized callback value. */
export interface DecodedNativeReviewRequest {
  readonly frame: NativeReviewRequestFrame;
  readonly request: NativeReviewRequest;
}

/** Provider stdin selection outcome: the sanitized request or a closed reason. */
export type NativeReviewProviderInputResult =
  | { readonly ok: true; readonly selection: NativeReviewProviderSelection }
  | { readonly ok: false; readonly reason: NativeReviewUnavailableReason };

const MAX_INSTANCE_ID_LENGTH = 128;

/** UUID-like host/instance identity: hex digits and hyphens, at least one hex digit. */
const ID_PATTERN = /^[0-9a-f-]*[0-9a-f][0-9a-f-]*$/i;
/** Cryptorandom hex token issued by the broker (32 random bytes). */
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;

const REQUEST_FRAME_KEYS: ReadonlySet<string> = new Set([
  "version",
  "type",
  "instanceId",
  "generation",
  "backend",
  "token",
  "event",
  "sessionId",
  "turnId",
  "promptId",
  "stopHookActive",
  "backgroundTasks",
  "lastAssistantMessage",
  "prompt",
  "cwd",
]);
const VERDICT_KEYS: ReadonlySet<string> = new Set(["action", "reason", "userMessage"]);
const RESPONSE_FRAME_KEYS: ReadonlySet<string> = new Set(["version", "type", "action", "reason", "userMessage"]);
const ERROR_FRAME_KEYS: ReadonlySet<string> = new Set(["version", "type", "code"]);
const BOOTSTRAP_KEYS: ReadonlySet<string> = new Set([
  "version",
  "socketPath",
  "generation",
  "instanceId",
  "backend",
  "token",
]);
const TOOL_OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  "version", "type", "instanceId", "generation", "backend", "token",
  "sessionId", "turnId", "toolId", "childAgentId", "call", "result", "incomplete",
]);
const TOOL_EVIDENCE_KEYS: ReadonlySet<string> = new Set([
  "phase", "toolName", "adapter", "observationId", "childAgentId", "summary", "detail", "candidatePaths", "riskSignals", "isError",
]);

/** Opaque Claude identity, never trimmed, normalized, or constructed from a fallback. */
export function isClaudeReviewToolIdentity(value: unknown, maxLength = MAX_NATIVE_REVIEW_ID_BYTES): value is string {
  return typeof value === "string" && value.length <= maxLength && /^[A-Za-z0-9_-]+$/u.test(value)
    && redactSensitiveText(value) === value;
}

/** A bounded native-subagent correlation id, never a transcript path or label. */
export function isClaudeReviewChildAgentId(value: unknown): value is string {
  return isClaudeReviewToolIdentity(value, 200);
}

/** An own child marker excludes root capture; `agent_type` alone also labels root `--agent` sessions. */
export function isClaudeReviewRootPayload(value: Record<string, unknown>): boolean {
  return !Object.hasOwn(value, "agent_id") && !Object.hasOwn(value, "agent_transcript_path");
}

export function isClaudeReviewToolName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && /^[A-Za-z0-9_.:-]+$/u.test(value);
}

/** True only for a value from the closed event set this lane answers. */
export function isNativeReviewHookEventName(value: unknown): value is NativeReviewHookEventName {
  return typeof value === "string" && (NATIVE_REVIEW_HOOK_EVENTS as readonly string[]).includes(value);
}

/** True only for a value from the closed broker error-code set. */
export function isNativeReviewErrorCode(value: unknown): value is NativeReviewErrorCode {
  return typeof value === "string" && (NATIVE_REVIEW_ERROR_CODES as readonly string[]).includes(value);
}

/** True only for a value from the closed relay-side unavailable-reason set. */
export function isNativeReviewUnavailableReason(value: unknown): value is NativeReviewUnavailableReason {
  return typeof value === "string" && (NATIVE_REVIEW_UNAVAILABLE_REASONS as readonly string[]).includes(value);
}

/** Bounded host/instance identity shape shared with the broker registration API. */
export function isValidNativeReviewInstanceId(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= MAX_INSTANCE_ID_LENGTH
    && ID_PATTERN.test(value);
}

function isValidGeneration(value: unknown): value is string {
  return isValidNativeReviewInstanceId(value);
}

function isValidToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/**
 * True only for this broker family's generated local Windows named-pipe
 * address (`\\.\pipe\prg-st-` plus 32 lowercase hex digits): the local `.`
 * namespace, never a remote `\\server\pipe\` name, a device path, or a
 * filesystem path. The same canonical shape the observer and MCP families
 * accept, so one broker endpoint serves all three families on every platform.
 */
export function isNativeReviewLocalPipeAddress(value: unknown): boolean {
  // Delegates to the one canonical matcher shared with the MCP family.
  return isNativeMcpLocalPipeAddress(value);
}

/** The same broker endpoint rule the MCP family enforces (shared helper). */
function isValidSocketPath(value: unknown): value is string {
  return isValidNativeBrokerSocketPath(value);
}

/**
 * Bounded single-line strict text: no C0/DEL/C1 controls, no line/paragraph
 * separators, and a fixed UTF-8 byte cap. Used for ids and paths, where a
 * control character is never legitimate.
 */
function isBoundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && Buffer.byteLength(value, "utf8") <= maxBytes
    && !/[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(value);
}

/**
 * Bounded provider/user-facing message text. Unlike an id, a real assistant
 * message or review reason spans lines, so tab/CR/LF are admitted; every other
 * C0 control, DEL, and C1 control is still refused. No admitted character
 * escapes to more than twice its UTF-8 length, which is what makes the frame
 * bounds above provable.
 */
/**
 * A verdict's optional reply text: bounded, control-character-free, and allowed
 * to be EMPTY. Only a block reason must be non-empty, and that rule is enforced
 * separately by {@link parseNativeReviewVerdict}; an empty optional notice or an
 * empty allow reason is a complete, meaningful answer. Refusing them here would
 * turn a valid block carrying an empty notice into `failed`, which lets the
 * provider proceed with a turn the host actually meant to block.
 */
function isBoundedMessage(value: unknown, maxBytes: number): value is string {
  return typeof value === "string"
    && Buffer.byteLength(value, "utf8") <= maxBytes
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(value);
}

/**
 * The reviewed assistant text: the same control-character discipline as any
 * other message, but an EMPTY value is admitted. A provider that reports an
 * empty last assistant message still gets a review; the host sees an empty
 * string rather than a missing field, so "said nothing" and "said nothing
 * reportable" stay distinguishable.
 */
function isBoundedReviewedText(value: unknown): value is string {
  return typeof value === "string"
    && Buffer.byteLength(value, "utf8") <= MAX_NATIVE_REVIEW_MESSAGE_BYTES
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(value);
}

/**
 * The submitted prompt text: the same message discipline as the reviewed
 * assistant text (multi-line admitted, an EMPTY prompt admitted — a user who
 * submits an empty prompt still gets a review of the turn it starts), under the
 * prompt's own byte cap.
 */
function isBoundedPrompt(value: unknown): value is string {
  return typeof value === "string"
    && Buffer.byteLength(value, "utf8") <= MAX_NATIVE_REVIEW_PROMPT_BYTES
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(value);
}

/**
 * Bounded absolute path, admitted in either supported platform's spelling so
 * one decoder validates a macOS/Linux `/…` path and a Windows drive or UNC
 * path without a platform branch. It is never derived from anything: it is the
 * provider's own generic hook field, and an unusable value proves nothing.
 */
function isBoundedAbsolutePath(value: unknown, maxBytes: number): value is string {
  if (!isBoundedText(value, maxBytes)) return false;
  if (value.startsWith("\\\\")) {
    // UNC: \\server\share[\more…] — a real absolute Windows path, and never a
    // bare `\\server.` or a single-component name.
    return /^\\\\[^\\]+\\[^\\]+(?:\\[^\\]+)*$/.test(value);
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return !/[<>|]/.test(value);
  return value.startsWith("/") && isAbsolute(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function parseBackend(value: unknown): NativeCliBackend | undefined {
  return isNativeCliBackend(value) ? value : undefined;
}

/**
 * Validates one parsed bootstrap. Returns undefined (never throws) for a
 * missing, extra, or malformed field, so an inherited/foreign marker can never
 * half-authenticate a relay.
 */
export function parseNativeReviewBootstrap(value: unknown): NativeReviewBootstrap | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, BOOTSTRAP_KEYS)) return undefined;
  if (value.version !== NATIVE_REVIEW_HOOK_PROTOCOL_VERSION) return undefined;
  const backend = parseBackend(value.backend);
  if (!backend) return undefined;
  if (!isValidSocketPath(value.socketPath)) return undefined;
  if (!isValidGeneration(value.generation)) return undefined;
  if (!isValidNativeReviewInstanceId(value.instanceId)) return undefined;
  if (!isValidToken(value.token)) return undefined;
  return {
    version: 1,
    socketPath: value.socketPath,
    generation: value.generation,
    instanceId: value.instanceId,
    backend,
    token: value.token,
  };
}

/** Parses the narrow child-environment marker value without retaining it elsewhere. */
export function parseNativeReviewBootstrapEnv(value: unknown): NativeReviewBootstrap | undefined {
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_NATIVE_REVIEW_BOOTSTRAP_ENV_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  return parseNativeReviewBootstrap(parsed);
}

/** Serializes one already-typed bootstrap for the narrow child-environment marker. */
export function encodeNativeReviewBootstrapEnv(bootstrap: NativeReviewBootstrap): string {
  const encoded = JSON.stringify(bootstrap);
  if (Buffer.byteLength(encoded, "utf8") > MAX_NATIVE_REVIEW_BOOTSTRAP_ENV_BYTES) {
    throw new RangeError(`native review bootstrap exceeds ${MAX_NATIVE_REVIEW_BOOTSTRAP_ENV_BYTES} bytes`);
  }
  return encoded;
}

/**
 * Selects only the closed allowlist from one already-parsed provider stdin
 * value, using the provider's own field names as input, and attaches no
 * backend: the authenticated frame's backend is the only backend a host
 * callback ever sees. Unknown provider fields are ignored (never copied), so
 * `transcript_path` and every tool payload have no path into a frame.
 * Selection happens BEFORE any wire encoding.
 *
 * `hook_event_name` must be one of this lane's events; anything else is
 * `event-mismatch`, which is also what the relay reports when its own argv
 * event disagrees with stdin. `session_id` is required identity: without it the
 * host cannot bind the request to a row, so it is `input-invalid` rather than a
 * guessed empty. `cwd` is omitted when unusable — an unusable optional field
 * must not cost the whole review — while a present-but-malformed `turn_id` or
 * `stop_hook_active`, or an over-cap `last_assistant_message`, is an explicit
 * closed failure rather than a silent drop. `prompt` is selected ONLY for
 * `UserPromptSubmit`, where the reviewer has nothing else to review against;
 * on any other event a present `prompt` is ignored exactly like an unknown
 * field, so prompt text has no path onto the wire from a `Stop` request. A
 * present-but-malformed or over-cap `prompt` on `UserPromptSubmit` is an
 * explicit closed failure, like the other reviewed text. `background_tasks` is
 * validated as a whole array by the observer lane's own derivation, so both
 * families describe one provider array identically: membership when every
 * active entry was identifiable, absence otherwise (never a shortened set).
 * A valid root `prompt_id` is separately selected for Claude, never reinterpreted
 * as Codex's `turn_id`. An absent, unusable or child hint cannot suppress a held review.
 */
export function sanitizeNativeReviewProviderInput(
  value: unknown,
  backend: NativeCliBackend = "claude",
): NativeReviewProviderInputResult {
  if (!isRecord(value)) return { ok: false, reason: "input-invalid" };
  const name = value.hook_event_name;
  if (!isNativeReviewHookEventName(name)) return { ok: false, reason: "event-mismatch" };
  const sessionId = value.session_id;
  if (!isBoundedText(sessionId, MAX_NATIVE_REVIEW_ID_BYTES)) return { ok: false, reason: "input-invalid" };
  const selection: { -readonly [Key in keyof NativeReviewProviderSelection]: NativeReviewProviderSelection[Key] } = {
    event: name,
    sessionId,
  };

  const turnId = value.turn_id;
  if (turnId !== undefined) {
    if (!isBoundedText(turnId, MAX_NATIVE_REVIEW_ID_BYTES)) return { ok: false, reason: "input-invalid" };
    selection.turnId = turnId;
  }

  if (backend === "claude" && isClaudeReviewRootPayload(value) && isClaudeReviewToolIdentity(value.prompt_id)) {
    selection.promptId = value.prompt_id;
  }

  const stopHookActive = value.stop_hook_active;
  if (stopHookActive !== undefined) {
    if (typeof stopHookActive !== "boolean") return { ok: false, reason: "input-invalid" };
    selection.stopHookActive = stopHookActive;
  }

  if (Object.prototype.hasOwnProperty.call(value, "background_tasks")) {
    const derived = deriveNativeHookBackgroundSnapshot(value.background_tasks);
    if (!derived.ok) {
      return { ok: false, reason: derived.reason === "input-too-large" ? "input-too-large" : "input-invalid" };
    }
    // A snapshot whose active membership could not be keyed stays absent: this
    // lane never shows a shortened set, and the counts form belongs to the
    // observer family, so a review consumer never has two views to reconcile.
    if (derived.members !== null) selection.backgroundTasks = derived.members;
  }

  const lastAssistantMessage = value.last_assistant_message;
  if (lastAssistantMessage !== undefined) {
    // Same rule as the body line that will carry it: an EMPTY reported message
    // is admitted, because "the assistant reported nothing" is reviewable input
    // and must not turn the whole turn into an unreviewed one.
    if (!isBoundedReviewedText(lastAssistantMessage)) {
      return { ok: false, reason: "input-invalid" };
    }
    selection.lastAssistantMessage = lastAssistantMessage;
  }

  const prompt = value.prompt;
  if (name === "UserPromptSubmit" && prompt !== undefined) {
    // Event-scoped: this is the only event whose review needs the prompt, and
    // an over-cap or malformed one is a closed failure rather than a silent
    // drop, so a truncated request is never reviewed as if it were complete.
    if (!isBoundedPrompt(prompt)) return { ok: false, reason: "input-invalid" };
    // A child prompt is not top-level user guidance. Still validate
    // its payload and admit the review event, just as for an absent prompt.
    const root = backend === "claude" ? isClaudeReviewRootPayload(value)
      : value.agent_id == null || (typeof value.agent_id === "string" && !value.agent_id.trim());
    if (root) selection.prompt = prompt;
  }

  const cwd = value.cwd;
  if (cwd !== undefined && isBoundedAbsolutePath(cwd, MAX_NATIVE_REVIEW_CWD_BYTES)) selection.cwd = cwd;

  return { ok: true, selection };
}

function parseNativeReviewClientLine(line: string): Record<string, unknown> | undefined {
  if (typeof line !== "string") return undefined;
  const body = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (Buffer.byteLength(body, "utf8") + 1 > MAX_NATIVE_REVIEW_CLIENT_FRAME_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Strictly decode a held request; broker authentication is still required. */
export function decodeNativeReviewRequestFrame(line: string): DecodedNativeReviewRequest | undefined {
  const parsed = parseNativeReviewClientLine(line);
  return parsed && parseNativeReviewRequest(parsed);
}

function parseNativeReviewRequest(parsed: Record<string, unknown>): DecodedNativeReviewRequest | undefined {
  if (!hasOnlyKeys(parsed, REQUEST_FRAME_KEYS)) return undefined;
  if (parsed.version !== NATIVE_REVIEW_HOOK_PROTOCOL_VERSION || parsed.type !== "native_review_request") {
    return undefined;
  }
  const backend = parseBackend(parsed.backend);
  if (!backend) return undefined;
  if (!isValidNativeReviewInstanceId(parsed.instanceId)) return undefined;
  if (!isValidGeneration(parsed.generation)) return undefined;
  if (!isValidToken(parsed.token)) return undefined;
  if (!isNativeReviewHookEventName(parsed.event)) return undefined;
  if (!isBoundedText(parsed.sessionId, MAX_NATIVE_REVIEW_ID_BYTES)) return undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "turnId")
    && !isBoundedText(parsed.turnId, MAX_NATIVE_REVIEW_ID_BYTES)) return undefined;
  if (Object.hasOwn(parsed, "promptId")
    && (backend !== "claude" || !isClaudeReviewToolIdentity(parsed.promptId))) return undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "stopHookActive")
    && typeof parsed.stopHookActive !== "boolean") return undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "cwd")
    && !isBoundedAbsolutePath(parsed.cwd, MAX_NATIVE_REVIEW_CWD_BYTES)) return undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "lastAssistantMessage")
    && !isBoundedReviewedText(parsed.lastAssistantMessage)) return undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "prompt")) {
    // Refused on any event but the one that needs it: a `Stop` review already
    // carries the assistant's answer, so prompt text on that request is not
    // contract data. The whole frame is rejected rather than quietly dropped,
    // so a relay that projects prompt on the wrong event can never half-pass.
    if (parsed.event !== "UserPromptSubmit" || !isBoundedPrompt(parsed.prompt)) return undefined;
  }
  let backgroundTasks: readonly NativeHookBackgroundMember[] | undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "backgroundTasks")) {
    // Rebuilt by the observer lane's own strict membership parser with the
    // observer lane's own limits — one provider array shape, one contract, for
    // either review backend. The relay projects this field from the provider
    // snapshot independently of backend, so refusing it for one backend would
    // turn an otherwise valid request into an unavailable review.
    backgroundTasks = parseNativeHookBackgroundMembers(parsed.backgroundTasks);
    if (backgroundTasks === undefined) return undefined;
  }

  const optional = {
    ...(parsed.turnId === undefined ? {} : { turnId: parsed.turnId as string }),
    ...(parsed.promptId === undefined ? {} : { promptId: parsed.promptId as string }),
    ...(parsed.stopHookActive === undefined ? {} : { stopHookActive: parsed.stopHookActive as boolean }),
    ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
    ...(parsed.lastAssistantMessage === undefined
      ? {}
      : { lastAssistantMessage: parsed.lastAssistantMessage as string }),
    ...(parsed.prompt === undefined ? {} : { prompt: parsed.prompt as string }),
    ...(parsed.cwd === undefined ? {} : { cwd: parsed.cwd as string }),
  };
  const frame: NativeReviewRequestFrame = {
    version: 1,
    type: "native_review_request",
    instanceId: parsed.instanceId,
    generation: parsed.generation,
    backend,
    token: parsed.token,
    event: parsed.event,
    sessionId: parsed.sessionId,
    ...optional,
  };
  // The callback value is the same rebuilt object minus every auth field and the
  // broker-side routing id: the registration itself is the identity.
  const request: NativeReviewRequest = {
    backend,
    event: parsed.event,
    sessionId: parsed.sessionId,
    ...optional,
  };
  return { frame, request };
}

/** Explicit range markers emitted by the shared bounded-text projectors. */
function hasClippedDetail(detail: string): boolean {
  return /\[\.\.\. truncated: (?:characters|entries|items) \d+-\d+ of \d+ omitted \.\.\.\]/u.test(detail)
    || /fields \d+-\d+ of \d+ omitted/u.test(detail);
}

/** Validate canonical event shape, not provider envelopes. */
function parseToolEvidence(
  value: unknown,
  phase: NativeReviewToolEvidenceEvent["phase"],
  toolId: string,
  token: string,
  redact: boolean,
  incomplete: boolean,
  childAgentId?: string,
): NativeReviewToolEvidenceEvent | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, TOOL_EVIDENCE_KEYS) || value.phase !== phase
    || value.adapter !== CLAUDE_REVIEW_EVIDENCE_ADAPTER || value.observationId !== toolId
    || typeof value.toolName !== "string" || value.childAgentId !== childAgentId) return undefined;
  if (isClaudeReviewIdentityEvidence(value)) {
    // #961: an identity-only edge names a call whose payload was not captured.
    // It never implies completeness, carries no text but its fixed summary, and
    // its name must itself be a bounded, redaction-stable identity.
    if (!incomplete || !isClaudeReviewToolName(value.toolName) || redactSensitiveText(value.toolName) !== value.toolName
      || value.toolName.toLowerCase().includes(token)) return undefined;
    return claudeReviewIdentityEvidence(value.toolName, toolId, value.isError as boolean | undefined, childAgentId);
  }
  if (!hasClaudeReviewExtendedToolPayloadEvidence(value.toolName)) return undefined;
  // #961: the launch credential authenticates the row, not the relay's
  // projection, so the managed invariants hold at ingress too: a managed
  // summary never forms a complete observation, and a managed failure crosses
  // only as the canonical identity above, never with diagnostic text.
  if (parseClaudeReviewManagedToolName(value.toolName) !== undefined
    && (!incomplete || (phase === "tool_result" && value.isError === true))) return undefined;
  const text = (input: unknown, maxChars: number, applyRedaction = redact): string | undefined => {
    const maxBytes = maxChars * 3 + Buffer.byteLength(EVIDENCE_TEXT_TRUNCATION_MARKER);
    if (!isBoundedEvidenceText(input, maxChars) || !isBoundedMessage(input, maxBytes)
      || input.toLowerCase().includes(token)) return undefined;
    const retained = applyRedaction ? redactSensitiveText(input) : input;
    return isBoundedEvidenceText(retained, maxChars) ? retained : undefined;
  };
  const texts = (input: unknown, maxCount: number, maxChars: number): string[] | undefined => {
    if (!Array.isArray(input) || input.length > maxCount) return undefined;
    const retained: string[] = [];
    for (const item of input) {
      const checked = text(item, maxChars);
      if (checked === undefined) return undefined;
      retained.push(checked);
    }
    return retained;
  };
  const detailLimit = phase === "tool_call" ? MAX_OBSERVED_CONTENT_CHARS : 50_000;
  const summaryLimit = 1007; // 1000 plus "error: " prefix
  let detail = value.detail === undefined ? undefined : text(value.detail, detailLimit, false);
  let summary = text(value.summary, summaryLimit, false);
  if (summary === undefined || (value.detail !== undefined && detail === undefined)) return undefined;

  const omissionMarker = EVIDENCE_TEXT_TRUNCATION_MARKER.trimStart();
  const completeDetail = detail !== undefined && !detail.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER)
    && detail !== omissionMarker ? detail : undefined;
  const plainText = isNativeHookShellLaunchTool(value.toolName) || (phase === "tool_result" && value.isError === true);
  const omitted = phase === "tool_call" && detail === omissionMarker && summary === omissionMarker;
  if (!plainText && completeDetail === undefined && !(incomplete && omitted)) return undefined;

  if (redact) { // Only the authenticated broker path can verify a rendering.
    const identity = { toolName: value.toolName, adapter: CLAUDE_REVIEW_EVIDENCE_ADAPTER, observationId: toolId };
    let verified = false;
    if (completeDetail !== undefined && (!plainText || (phase === "tool_call" && completeDetail.startsWith("{\n")))) {
      // Verify the rendering that already passed wire checks, never raw tool JSON.
      // Redacting the serialized string can consume safe sibling lines after an
      // escaped newline. Reproject the decoded object and require both displays.
      try {
        const decoded: unknown = JSON.parse(completeDetail);
        if (isRecord(decoded) && !Array.isArray(decoded)) {
          const { event, incomplete: projectionIncomplete } = phase === "tool_call"
            ? projectObservedToolEvidence({ ...identity, stage: "start", toolInput: decoded })
            : projectObservedToolEvidence({ ...identity, stage: "end", result: decoded, isError: value.isError === true });
          verified = event.detail === detail && event.summary === summary && hasSafeRenderedKeys(decoded);
          if (verified && projectionIncomplete && !incomplete) return undefined;
        }
      } catch {
        // Incomplete or malformed renders cannot bypass defensive redaction.
      }
      // Structured edges must be verifiable before delivery. Bash calls may
      // instead be plain shell text, which keeps its ordinary fallback below.
      if (!verified && !plainText) return undefined;
    }
    if (!verified) {
      detail = detail === undefined ? undefined : text(detail, detailLimit);
      let projectedSummary: string | undefined;
      if (plainText && completeDetail !== undefined && completeDetail === detail) {
        // Pi redacts before compacting whitespace in commands and text results.
        projectedSummary = (phase === "tool_call"
          ? projectObservedToolEvidence({ ...identity, stage: "start", toolInput: { command: detail } })
          : projectObservedToolEvidence({ ...identity, stage: "end", result: detail, isError: value.isError === true })).event.summary;
      }
      if (projectedSummary !== summary) summary = text(summary, summaryLimit);
    }
  }
  const candidatePaths = texts(value.candidatePaths, MAX_OBSERVED_PATHS_PER_EVENT, MAX_OBSERVED_PATH_LENGTH);
  const riskSignals = texts(value.riskSignals, 100, 200);
  if (summary === undefined || (value.detail !== undefined && detail === undefined)
    || !candidatePaths || !riskSignals || (value.isError !== undefined && typeof value.isError !== "boolean")
    || (phase === "tool_call" && value.isError === true)) return undefined;
  // Only an actually clipped shell command is diagnostic-only. Marker text in
  // otherwise complete content must not suppress a valid write candidate.
  const clippedCommand = phase === "tool_call" && detail !== undefined
    && (completeDetail === undefined
      || (isNativeHookShellLaunchTool(value.toolName) && hasClippedDetail(detail)
        && detail.length > MAX_OBSERVED_CONTENT_CHARS - 200));
  if (incomplete && clippedCommand && (candidatePaths.length > 0 || riskSignals.length > 0)) {
    return undefined;
  }
  return {
    phase, toolName: value.toolName, adapter: CLAUDE_REVIEW_EVIDENCE_ADAPTER, observationId: toolId, summary,
    ...(detail === undefined ? {} : { detail }),
    candidatePaths, riskSignals,
    ...(childAgentId === undefined ? {} : { childAgentId }),
    ...(value.isError === undefined ? {} : { isError: value.isError }),
  };
}

function parseToolObservation(value: Record<string, unknown>, token: string, redact: boolean): NativeReviewToolObservation | undefined {
  const { sessionId, turnId, toolId, incomplete, childAgentId } = value;
  if (!isClaudeReviewToolIdentity(sessionId) || !isClaudeReviewToolIdentity(turnId)
    || !isClaudeReviewToolIdentity(toolId, 200)
    || (childAgentId !== undefined && (!isClaudeReviewChildAgentId(childAgentId) || childAgentId.toLowerCase().includes(token)))
    || [sessionId, turnId, toolId].some((id) => id.toLowerCase().includes(token))
    || (incomplete !== undefined && typeof incomplete !== "boolean")) return undefined;
  const call = value.call === undefined ? undefined
    : parseToolEvidence(value.call, "tool_call", toolId, token, redact, incomplete === true, childAgentId);
  const result = value.result === undefined ? undefined
    : parseToolEvidence(value.result, "tool_result", toolId, token, redact, incomplete === true, childAgentId);
  if ((value.call !== undefined && !call) || (value.result !== undefined && !result)
    || (call && result && call.toolName !== result.toolName) || ((!call || !result) && incomplete !== true)) return undefined;
  return {
    sessionId, turnId, toolId,
    ...(childAgentId === undefined ? {} : { childAgentId }),
    ...(call === undefined ? {} : { call }),
    ...(result === undefined ? {} : { result }),
    ...(incomplete === undefined ? {} : { incomplete }),
  };
}

/** Encodes a closed, canonical one-shot line; any oversized or unsafe value is a silent drop. */
export function encodeNativeReviewToolObservation(
  bootstrap: NativeReviewBootstrap,
  observation: NativeReviewToolObservation,
): string | undefined {
  if (bootstrap.backend !== "claude") return undefined;
  const parsed = parseToolObservation({ ...observation }, bootstrap.token.toLowerCase(), false);
  if (parsed === undefined) return undefined;
  try {
    return encodeBoundedNativeReviewFrame({
      version: 1, type: "native_review_tool_observation", backend: "claude",
      instanceId: bootstrap.instanceId, generation: bootstrap.generation, token: bootstrap.token,
      ...parsed,
    } satisfies NativeReviewToolObservationFrame, MAX_NATIVE_REVIEW_CLIENT_FRAME_BYTES);
  } catch {
    return undefined;
  }
}

function parseNativeReviewToolObservation(parsed: Record<string, unknown>): NativeReviewToolObservationFrame | undefined {
  if (!hasOnlyKeys(parsed, TOOL_OBSERVATION_KEYS) || parsed.version !== 1
    || parsed.type !== "native_review_tool_observation" || parsed.backend !== "claude"
    || !isValidNativeReviewInstanceId(parsed.instanceId) || !isValidGeneration(parsed.generation)
    || !isValidToken(parsed.token)) return undefined;
  const observation = parseToolObservation(parsed, parsed.token.toLowerCase(), false);
  if (!observation) return undefined;
  return {
    version: 1, type: "native_review_tool_observation", backend: "claude",
    instanceId: parsed.instanceId, generation: parsed.generation, token: parsed.token,
    ...observation,
  };
}

export type DecodedNativeReviewClientFrame =
  | { readonly kind: "request"; readonly decoded: DecodedNativeReviewRequest }
  | { readonly kind: "observation"; readonly frame: NativeReviewToolObservationFrame };

/** Decode a bounded line once, then apply the closed schema for its claimed type. */
export function decodeNativeReviewClientFrame(line: string): DecodedNativeReviewClientFrame | undefined {
  const parsed = parseNativeReviewClientLine(line);
  if (parsed?.type === "native_review_request") {
    const decoded = parseNativeReviewRequest(parsed);
    return decoded && { kind: "request", decoded };
  }
  if (parsed?.type === "native_review_tool_observation") {
    const frame = parseNativeReviewToolObservation(parsed);
    return frame && { kind: "observation", frame };
  }
  return undefined;
}

/**
 * #961: managed MCP payloads are kept only for THIS host's exact server name.
 * The relay recognizes managed tools by name grammar alone; a call whose server
 * is not `serverName` (another server matching the grammar, or a host with no
 * MCP lane) keeps only its identity and observed outcome, marked incomplete.
 * Every other observation is returned unchanged.
 */
export function restrictClaudeReviewManagedEvidence(
  observation: NativeReviewToolObservation,
  serverName: string | undefined,
): NativeReviewToolObservation {
  const managed = [observation.call, observation.result].some((edge) => {
    const parsed = edge === undefined || isClaudeReviewIdentityEvidence(edge) ? undefined : parseClaudeReviewManagedToolName(edge.toolName);
    return parsed !== undefined && parsed.serverName !== serverName;
  });
  if (!managed) return observation;
  // Only the observed outcome survives: a dropped start stays absent, and with
  // no observed result there is no outcome to name.
  const { call: _call, result, ...identity } = observation;
  return {
    ...identity,
    ...(result === undefined ? {} : {
      result: claudeReviewIdentityEvidence(
        result.toolName, observation.toolId, result.isError, observation.childAgentId ?? result.childAgentId,
      ),
    }),
    incomplete: true,
  };
}

/** Defense in depth, only after launch authentication. Never hand auth fields to the consumer. */
export function redactNativeReviewToolObservation(frame: NativeReviewToolObservationFrame): NativeReviewToolObservation | undefined {
  return parseToolObservation({ ...frame }, frame.token.toLowerCase(), true);
}

/**
 * Validates one host verdict before it may reach the wire. `block` requires a
 * non-empty reason; an extra key, an unknown action, or an oversize field is
 * refused, so the broker answers the closed `failed` code instead of shipping a
 * half-understood verdict.
 */
export function parseNativeReviewVerdict(value: unknown): NativeReviewVerdict | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, VERDICT_KEYS)) return undefined;
  const action = value.action;
  if (action !== "allow" && action !== "block") return undefined;
  const reason = value.reason;
  const userMessage = value.userMessage;
  if (reason !== undefined && !isBoundedMessage(reason, MAX_NATIVE_REVIEW_REASON_BYTES)) return undefined;
  if (action === "block" && (reason === undefined || (reason as string).length === 0)) return undefined;
  if (userMessage !== undefined && !isBoundedMessage(userMessage, MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES)) {
    return undefined;
  }
  return {
    action,
    ...(reason === undefined ? {} : { reason: reason as string }),
    ...(userMessage === undefined ? {} : { userMessage: userMessage as string }),
  };
}

function encodeBoundedNativeReviewFrame(frame: object, maxBytes: number): string {
  const encoded = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    throw new RangeError(`native review frame exceeds ${maxBytes} bytes`);
  }
  return encoded;
}

/** Encodes one already-validated request frame; throws RangeError past the bound. */
export function encodeNativeReviewRequestFrame(frame: NativeReviewRequestFrame): string {
  return encodeBoundedNativeReviewFrame(frame, MAX_NATIVE_REVIEW_REQUEST_FRAME_BYTES);
}

/** Encodes one verdict or error frame; throws RangeError past the bound. */
export function encodeNativeReviewServerFrame(frame: NativeReviewServerFrame): string {
  return encodeBoundedNativeReviewFrame(
    frame,
    frame.type === "native_review_response" ? MAX_NATIVE_REVIEW_RESPONSE_FRAME_BYTES : 128,
  );
}

/**
 * Strictly decodes one broker answer frame (relay side). Anything that is not
 * exactly this family's closed response or error shape is undefined, so a
 * malformed or hostile answer can never be read as a verdict.
 */
export function decodeNativeReviewServerFrame(line: string): NativeReviewServerFrame | undefined {
  if (typeof line !== "string") return undefined;
  const body = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (Buffer.byteLength(body + "\n", "utf8") > MAX_NATIVE_REVIEW_RESPONSE_FRAME_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.version !== NATIVE_REVIEW_HOOK_PROTOCOL_VERSION) return undefined;
  if (parsed.type === "native_review_error") {
    if (!hasOnlyKeys(parsed, ERROR_FRAME_KEYS) || !isNativeReviewErrorCode(parsed.code)) return undefined;
    return { version: 1, type: "native_review_error", code: parsed.code };
  }
  if (parsed.type !== "native_review_response" || !hasOnlyKeys(parsed, RESPONSE_FRAME_KEYS)) return undefined;
  const verdict = parseNativeReviewVerdict({
    action: parsed.action,
    ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
    ...(parsed.userMessage === undefined ? {} : { userMessage: parsed.userMessage }),
  });
  if (verdict === undefined) return undefined;
  return {
    version: 1,
    type: "native_review_response",
    action: verdict.action,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    ...(verdict.userMessage === undefined ? {} : { userMessage: verdict.userMessage }),
  };
}

/**
 * The closed background member-kind set this lane may carry, identical to the
 * observer lane's, re-exported so a review consumer never imports the observer
 * module for one type.
 */
export const NATIVE_REVIEW_BACKGROUND_KINDS = NATIVE_HOOK_BACKGROUND_KINDS;
