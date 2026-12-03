/**
 * #682: closed broker wire family for the hosted native MCP tool lane.
 *
 * A native Claude or Codex CLI launches the stdio relay (./native-mcp-relay)
 * as its own MCP server child. The relay connects to the host's ONE existing
 * local status broker (POSIX Unix socket or Windows named pipe; never a new
 * listener or address), authenticates with a per-launch bootstrap the host
 * issued before the CLI spawned, and forwards only validated tool operations
 * to the trusted {@link NativeMcpToolEndpoint} the host registered for that
 * launch. This module is the framing contract both ends share. It is a
 * separate family from the Pi reporter contract (./protocol) and from the
 * one-shot observation hooks (./native-hook-protocol): different frame types,
 * a different bootstrap record type, and an independent token.
 *
 * Wire shape (newline-delimited JSON, every field closed and strictly typed):
 *
 * - relay -> broker, first line, under the broker's shared 16 KiB pre-auth
 *   reader: `native_mcp_hello` {instanceId, generation, backend, token}.
 * - broker -> relay, once, only after authentication and admission:
 *   `native_mcp_ready`. Refusal of any kind is a silent close, never a reason,
 *   with one exception (#911): a hello that EXACTLY authenticates for a
 *   continuity registration (Claude, or Codex opted in the same way) that is
 *   merely at its concurrent connection bound
 *   gets one `native_mcp_capacity` frame before the close, so its relay can
 *   tell authenticated saturation (retryable without counting toward its
 *   burst) apart. Release, a stale or unknown registration, and every other
 *   refusal stay the same silent close, so they are NOT distinguishable: a
 *   continuity relay's failed burst ends dormant, never closed. No other
 *   registration, and no unauthenticated or stale hello, ever receives it.
 * - relay -> broker: `native_mcp_request` {seq, op:"list"} or
 *   {seq, op:"call", name, arguments, toolUseId?, threadId?}; `native_mcp_cancel` {seq}.
 * - broker -> relay: exactly one `native_mcp_response` per accepted request
 *   seq, carrying either `result` or one closed error `code`.
 *
 * `seq` is a strictly increasing per-connection correlation number chosen by
 * the relay. It is never an owner call id, never authority, and never reused.
 * No client identity, MCP request id, `_meta`, `clientInfo`, or protocol
 * version crosses this wire: the endpoint sees only the operation, the tool
 * name, the arguments object, an abort signal, and — for a call whose client
 * sent one — the single bounded `toolUseId` matching key the stdio adapter
 * took from `_meta["claudecode/toolUseId"]` (#682), or the single bounded
 * `threadId` matching key it took from a Codex call's `_meta.threadId` (#839).
 * Neither key is ever authority; the trusted owner only compares it with its
 * own authenticated provider evidence.
 *
 * Delivery versus completion. The response codes distinguish what the
 * transport knows:
 *
 * - `busy`: refused before the endpoint was called; nothing ran.
 * - `unknown_tool`: the endpoint answered that no such tool exists.
 * - `failed`: the endpoint was called and threw or answered malformed; the
 *   owned operation's effects are unknown.
 * - `result_too_large`: the endpoint completed but its answer exceeded the
 *   response bound; the effects may have been applied.
 *
 * A connection that closes while a request is in flight leaves delivery and
 * completion both unknown. Neither end queues, replays, or retries anything.
 *
 * Claude continuity (#911). A Claude registration the host explicitly opts in
 * carries one extra canonical bootstrap field, `claudeContinuity: true`. It is
 * never present on a Codex record or on a Claude record the host did not opt
 * in, so every legacy bootstrap keeps its exact bytes. On an opted-in record
 * the relay reads the bootstrap without consuming it (the native Claude CLI
 * starts further stdio server processes from the same `--mcp-config`, for
 * example in its Agents view), the broker admits a bounded number of
 * concurrent authenticated connections for that one registration without
 * evicting any of them, and a relay whose broker connection closes may open a
 * fresh one under the same registration. A fresh connection is a new
 * correlation space: no request that may have been sent on a closed connection
 * is ever re-sent on another. The hello and every other frame are unchanged.
 *
 * Codex continuity. A Codex registration the host explicitly opts in carries
 * the Codex-only canonical field `codexContinuity: true` (last, like the
 * Claude field, which a Codex record never carries). It gives a Codex relay
 * the same non-consuming bootstrap read and broker-leg recovery, and its
 * broker lane keeps the Codex concurrent connection bound without a lifetime
 * admission budget. Every Codex call still carries only the `_meta.threadId`
 * matching key the trusted owner compares with its own bound root; continuity
 * changes no frame, key, or matching rule.
 */

import { Buffer } from "node:buffer";
import { posix as posixPath } from "node:path";
import { MEBIBYTE } from "../jsonl";
import { isRecord } from "../record-guard";
import { NATIVE_MCP_MAX_TOOL_NAME_LENGTH, isValidNativeMcpThreadId, isValidNativeMcpToolUseId } from "./native-mcp-stdio";
import { isNativeCliBackend, type NativeCliBackend } from "./session-backend";

export const NATIVE_MCP_BROKER_PROTOCOL_VERSION = 1;

/** Largest accepted bootstrap file, in bytes (the canonical record is far smaller). */
export const MAX_NATIVE_MCP_BOOTSTRAP_BYTES = 4096;

/**
 * Largest hello line, newline included. It is far below the broker's shared
 * pre-auth frame bound, which still applies first.
 */
export const MAX_NATIVE_MCP_HELLO_BYTES = 1024;

/** Largest broker control frame (`native_mcp_ready` or `native_mcp_capacity`), newline included. */
export const MAX_NATIVE_MCP_CONTROL_FRAME_BYTES = 128;

/**
 * Largest relay -> broker frame after authentication, newline included. It
 * leaves headroom over the stdio adapter's default 4 MiB inbound frame so an
 * ordinary re-encoded request fits; a request that still does not fit is
 * refused by the relay before anything is sent.
 */
export const MAX_NATIVE_MCP_REQUEST_FRAME_BYTES = 4 * MEBIBYTE + 64 * 1024;

/** Largest broker -> relay response frame, newline included. */
export const MAX_NATIVE_MCP_RESPONSE_FRAME_BYTES = 16 * MEBIBYTE;

/**
 * Requests one authenticated connection may have in flight. The relay
 * configures its stdio session with the same bound, so a well-behaved relay
 * never sees `busy` from this limit.
 */
export const MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION = 8;

/** Closed response error codes; see the module comment for their meaning. */
export const NATIVE_MCP_RESPONSE_ERROR_CODES = Object.freeze(["busy", "unknown_tool", "failed", "result_too_large"] as const);
export type NativeMcpResponseErrorCode = (typeof NATIVE_MCP_RESPONSE_ERROR_CODES)[number];

/**
 * One launch's native MCP bootstrap. The host issues it before the CLI spawns
 * and writes it to a private per-launch file; release of the registration (or
 * broker disposal) invalidates it. The `type` field keeps a hook or Pi
 * bootstrap from ever parsing as this record.
 */
export interface NativeMcpBootstrap {
  readonly version: 1;
  readonly type: "native_mcp_bootstrap";
  /** The existing broker endpoint (POSIX Unix socket or local Windows named pipe). */
  readonly socketPath: string;
  readonly generation: string;
  readonly instanceId: string;
  readonly backend: NativeCliBackend;
  readonly token: string;
  /**
   * #911: present (and then exactly `true`) only on a Claude registration the
   * host opted into continuity; see the module comment. Absent everywhere
   * else, so legacy records encode byte-for-byte as before.
   */
  readonly claudeContinuity?: true;
  /**
   * Present (and then exactly `true`) only on a Codex registration the host
   * opted into continuity; see the module comment. Never on a Claude record.
   */
  readonly codexContinuity?: true;
}

export interface NativeMcpHelloFrame {
  readonly version: 1;
  readonly type: "native_mcp_hello";
  readonly instanceId: string;
  readonly generation: string;
  readonly backend: NativeCliBackend;
  readonly token: string;
}

export interface NativeMcpReadyFrame {
  readonly version: 1;
  readonly type: "native_mcp_ready";
}

/**
 * #911: the one non-silent refusal, sent only to an exactly authenticated hello
 * of a live continuity registration (Claude or Codex) at its concurrent
 * connection bound.
 * It carries nothing but its type; the broker closes right after it.
 */
export interface NativeMcpCapacityFrame {
  readonly version: 1;
  readonly type: "native_mcp_capacity";
}

export type NativeMcpRequestFrame =
  | { readonly version: 1; readonly type: "native_mcp_request"; readonly seq: number; readonly op: "list" }
  | {
    readonly version: 1;
    readonly type: "native_mcp_request";
    readonly seq: number;
    readonly op: "call";
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    /** Optional bounded tool-use matching key (#682); never authority. */
    readonly toolUseId?: string;
    /** Optional bounded provider thread matching key (#839); never authority. */
    readonly threadId?: string;
  };

export interface NativeMcpCancelFrame {
  readonly version: 1;
  readonly type: "native_mcp_cancel";
  readonly seq: number;
}

export type NativeMcpClientFrame = NativeMcpRequestFrame | NativeMcpCancelFrame;

export type NativeMcpResponseFrame =
  | { readonly version: 1; readonly type: "native_mcp_response"; readonly seq: number; readonly outcome: "result"; readonly result: Record<string, unknown> }
  | { readonly version: 1; readonly type: "native_mcp_response"; readonly seq: number; readonly outcome: "error"; readonly code: NativeMcpResponseErrorCode };

export type NativeMcpServerFrame = NativeMcpReadyFrame | NativeMcpCapacityFrame | NativeMcpResponseFrame;

const MAX_INSTANCE_ID_LENGTH = 128;
const MAX_SOCKET_PATH_LENGTH = 2048;
/** Same UUID-like id shape the broker uses for Pi and hook registrations. */
const ID_PATTERN = /^[0-9a-f-]*[0-9a-f][0-9a-f-]*$/i;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const LOCAL_PIPE_ADDRESS_PATTERN = /^\\\\\.\\pipe\\prg-st-[0-9a-f]{32}$/;

const BOOTSTRAP_KEYS: ReadonlySet<string> = new Set(["version", "type", "socketPath", "generation", "instanceId", "backend", "token", "claudeContinuity", "codexContinuity"]);
const HELLO_KEYS: ReadonlySet<string> = new Set(["version", "type", "instanceId", "generation", "backend", "token"]);
const READY_KEYS: ReadonlySet<string> = new Set(["version", "type"]);
const LIST_KEYS: ReadonlySet<string> = new Set(["version", "type", "seq", "op"]);
const CALL_KEYS: ReadonlySet<string> = new Set(["version", "type", "seq", "op", "name", "arguments", "toolUseId", "threadId"]);
const CANCEL_KEYS: ReadonlySet<string> = new Set(["version", "type", "seq"]);
const RESULT_KEYS: ReadonlySet<string> = new Set(["version", "type", "seq", "outcome", "result"]);
const ERROR_KEYS: ReadonlySet<string> = new Set(["version", "type", "seq", "outcome", "code"]);

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** Bounded instance/generation id shape shared with the broker registration API. */
export function isValidNativeMcpInstanceId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MAX_INSTANCE_ID_LENGTH && ID_PATTERN.test(value);
}

function isValidToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/**
 * True only for this broker family's generated local Windows named-pipe
 * address (`\\.\pipe\prg-st-` plus 32 lowercase hex digits): the local `.`
 * namespace, never a remote `\\server\pipe\` name, a device path, or a
 * filesystem path. The one canonical shape check for that address; the relay
 * reuses it so a Windows lane only ever dials the expected local pipe.
 */
export function isNativeMcpLocalPipeAddress(value: unknown): boolean {
  return typeof value === "string" && LOCAL_PIPE_ADDRESS_PATTERN.test(value);
}

/**
 * The broker endpoint address check shared by the native MCP and native review
 * (#736) families: a canonical absolute POSIX socket path (Linux/macOS) or this
 * broker's generated local Windows named pipe. Exported so a sibling family on
 * the same endpoint reuses this exact rule instead of carrying its own copy.
 */
export function isValidNativeBrokerSocketPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (isNativeMcpLocalPipeAddress(value)) return true;
  return value.length <= MAX_SOCKET_PATH_LENGTH
    && value.startsWith("/")
    && value !== "/"
    && !value.endsWith("/")
    && posixPath.normalize(value) === value;
}

function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** MCP tool name bound, identical to the stdio adapter's. */
export function isValidNativeMcpToolName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= NATIVE_MCP_MAX_TOOL_NAME_LENGTH;
}

function isResponseErrorCode(value: unknown): value is NativeMcpResponseErrorCode {
  return typeof value === "string" && (NATIVE_MCP_RESPONSE_ERROR_CODES as readonly string[]).includes(value);
}

/** Parses one line as JSON only when it fits `maxBytes` (newline included). */
function parseBoundedLine(line: string, maxBytes: number): Record<string, unknown> | undefined {
  if (typeof line !== "string") return undefined;
  const body = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (Buffer.byteLength(body, "utf8") + 1 > maxBytes) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}

function encodeBounded(message: object, maxBytes: number): string {
  const frame = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(frame, "utf8") > maxBytes) throw new RangeError(`native MCP frame exceeds ${maxBytes} bytes`);
  return frame;
}

/**
 * Validates one parsed bootstrap. Returns undefined (never throws) for any
 * missing, extra, or malformed field, so a foreign record can never
 * half-authenticate a relay. `claudeContinuity` (#911) is accepted only as the
 * literal `true` on a Claude record and `codexContinuity` only as the literal
 * `true` on a Codex record; any other value, or either key on the other
 * family's record, refuses the whole record.
 */
export function parseNativeMcpBootstrap(value: unknown): NativeMcpBootstrap | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, BOOTSTRAP_KEYS)) return undefined;
  if (value.version !== NATIVE_MCP_BROKER_PROTOCOL_VERSION || value.type !== "native_mcp_bootstrap") return undefined;
  if (!isNativeCliBackend(value.backend)) return undefined;
  if (!isValidNativeBrokerSocketPath(value.socketPath)) return undefined;
  if (!isValidNativeMcpInstanceId(value.generation)) return undefined;
  if (!isValidNativeMcpInstanceId(value.instanceId)) return undefined;
  if (!isValidToken(value.token)) return undefined;
  if (value.claudeContinuity !== undefined && (value.claudeContinuity !== true || value.backend !== "claude")) return undefined;
  if (value.codexContinuity !== undefined && (value.codexContinuity !== true || value.backend !== "codex")) return undefined;
  // Fixed key order: the optional continuity field (at most one, by family), when present, is last.
  return {
    version: 1,
    type: "native_mcp_bootstrap",
    socketPath: value.socketPath,
    generation: value.generation,
    instanceId: value.instanceId,
    backend: value.backend,
    token: value.token,
    ...(value.claudeContinuity === true ? { claudeContinuity: true as const } : {}),
    ...(value.codexContinuity === true ? { codexContinuity: true as const } : {}),
  };
}

/** #911: true only for a validated Claude bootstrap the host opted into continuity. */
export function isNativeMcpClaudeContinuityBootstrap(bootstrap: NativeMcpBootstrap): boolean {
  return bootstrap.backend === "claude" && bootstrap.claudeContinuity === true;
}

/** True only for a validated Codex bootstrap the host opted into continuity. */
export function isNativeMcpCodexContinuityBootstrap(bootstrap: NativeMcpBootstrap): boolean {
  return bootstrap.backend === "codex" && bootstrap.codexContinuity === true;
}

/**
 * True for a validated bootstrap of either family the host opted into
 * continuity: the relay then reads it without consuming it, treats a broker
 * `capacity` answer as retryable, and serves through a recovering lane.
 */
export function isNativeMcpContinuityBootstrap(bootstrap: NativeMcpBootstrap): boolean {
  return isNativeMcpClaudeContinuityBootstrap(bootstrap) || isNativeMcpCodexContinuityBootstrap(bootstrap);
}

/**
 * The one canonical bootstrap file encoding: fixed key order, no whitespace,
 * one trailing newline. A host writes exactly these bytes; the relay accepts
 * nothing else.
 */
export function encodeNativeMcpBootstrap(bootstrap: NativeMcpBootstrap): string {
  const parsed = parseNativeMcpBootstrap(bootstrap);
  if (!parsed) throw new TypeError("native MCP bootstrap is malformed");
  return encodeBounded(parsed, MAX_NATIVE_MCP_BOOTSTRAP_BYTES);
}

/**
 * Decodes bootstrap file text. The text must be byte-identical to the
 * canonical encoding of the record it parses as, so duplicate keys, extra
 * whitespace, reordering, or trailing data all fail closed.
 */
export function decodeNativeMcpBootstrap(text: string): NativeMcpBootstrap | undefined {
  const value = parseBoundedLine(text, MAX_NATIVE_MCP_BOOTSTRAP_BYTES);
  const bootstrap = parseNativeMcpBootstrap(value);
  if (!bootstrap) return undefined;
  let canonical: string;
  try {
    canonical = encodeNativeMcpBootstrap(bootstrap);
  } catch {
    return undefined;
  }
  return canonical === text ? bootstrap : undefined;
}

/**
 * Largest accepted Codex startup catalog file, in bytes (#911). Far below the
 * stdio `tools/list` and broker response bounds, so a catalog that fits here
 * always fits one native MCP `tools/list` answer.
 */
export const MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES = 1024 * 1024;

/**
 * #911: the Codex-only startup discovery catalog launch preparation may stage
 * beside a Codex continuity bootstrap. It is metadata only — the host's own
 * fixed pre-proof descriptors (and, only with that launch's verified callback
 * receipt, its fixed delivery descriptors) — bound to the launch by the
 * bootstrap's `instanceId` and `generation`. It carries no token, grants
 * nothing, and admits no call: every `tools/call` still waits for the
 * authenticated broker connection.
 */
export interface NativeMcpStartupCatalog {
  readonly version: 1;
  readonly type: "native_mcp_startup_catalog";
  readonly backend: "codex";
  readonly instanceId: string;
  readonly generation: string;
  readonly tools: readonly NativeMcpStartupCatalogTool[];
}

/** One catalog entry: exactly the fixed pre-proof descriptor shape. */
export interface NativeMcpStartupCatalogTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

const STARTUP_CATALOG_KEYS: ReadonlySet<string> = new Set(["version", "type", "backend", "instanceId", "generation", "tools"]);
const STARTUP_CATALOG_TOOL_KEYS: ReadonlySet<string> = new Set(["name", "description", "inputSchema"]);

/**
 * Validates one parsed startup catalog. Returns undefined (never throws) for
 * any missing, extra, or malformed field: a non-Codex backend, an empty or
 * duplicate-named tool list, an entry with any key beside `name`,
 * `description`, and `inputSchema`, or an input schema that is not a
 * JSON-encodable `type: "object"` record. Schemas are copied through JSON.
 */
export function parseNativeMcpStartupCatalog(value: unknown): NativeMcpStartupCatalog | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, STARTUP_CATALOG_KEYS)) return undefined;
  if (value.version !== NATIVE_MCP_BROKER_PROTOCOL_VERSION || value.type !== "native_mcp_startup_catalog") return undefined;
  if (value.backend !== "codex") return undefined;
  if (!isValidNativeMcpInstanceId(value.instanceId) || !isValidNativeMcpInstanceId(value.generation)) return undefined;
  const entries = value.tools;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const names = new Set<string>();
  const tools: NativeMcpStartupCatalogTool[] = [];
  // An indexed walk, so a sparse hole reads as `undefined` and is refused, never skipped.
  for (let index = 0; index < entries.length; index += 1) {
    const entry: unknown = entries[index];
    if (!isRecord(entry) || !hasOnlyKeys(entry, STARTUP_CATALOG_TOOL_KEYS) || !isValidNativeMcpToolName(entry.name)
      || names.has(entry.name) || !isRecord(entry.inputSchema)
      || (entry.description !== undefined && typeof entry.description !== "string")) return undefined;
    let inputSchema: unknown;
    try {
      inputSchema = JSON.parse(JSON.stringify(entry.inputSchema));
    } catch {
      return undefined;
    }
    if (!isRecord(inputSchema) || inputSchema.type !== "object") return undefined;
    names.add(entry.name);
    tools.push({
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      inputSchema,
    });
  }
  return {
    version: 1,
    type: "native_mcp_startup_catalog",
    backend: "codex",
    instanceId: value.instanceId,
    generation: value.generation,
    tools,
  };
}

/**
 * The one canonical startup catalog encoding: fixed key order, no whitespace,
 * one trailing newline, at most {@link MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES}.
 * Throws for a malformed or oversized catalog.
 */
export function encodeNativeMcpStartupCatalog(catalog: NativeMcpStartupCatalog): string {
  const parsed = parseNativeMcpStartupCatalog(catalog);
  if (!parsed) throw new TypeError("native MCP startup catalog is malformed");
  return encodeBounded(parsed, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES);
}

/**
 * Decodes startup catalog file text. Like the bootstrap, the text must be
 * byte-identical to the canonical encoding of the record it parses as.
 */
export function decodeNativeMcpStartupCatalog(text: string): NativeMcpStartupCatalog | undefined {
  const value = parseBoundedLine(text, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES);
  const catalog = parseNativeMcpStartupCatalog(value);
  if (!catalog) return undefined;
  let canonical: string;
  try {
    canonical = encodeNativeMcpStartupCatalog(catalog);
  } catch {
    return undefined;
  }
  return canonical === text ? catalog : undefined;
}

export function encodeNativeMcpHello(bootstrap: NativeMcpBootstrap): string {
  const hello: NativeMcpHelloFrame = {
    version: 1,
    type: "native_mcp_hello",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    backend: bootstrap.backend,
    token: bootstrap.token,
  };
  return encodeBounded(hello, MAX_NATIVE_MCP_HELLO_BYTES);
}

/** Strict hello decode; any other shape (including every Pi or hook frame) is undefined. */
export function decodeNativeMcpHello(line: string): NativeMcpHelloFrame | undefined {
  const value = parseBoundedLine(line, MAX_NATIVE_MCP_HELLO_BYTES);
  if (!value || !hasOnlyKeys(value, HELLO_KEYS)) return undefined;
  if (value.version !== NATIVE_MCP_BROKER_PROTOCOL_VERSION || value.type !== "native_mcp_hello") return undefined;
  if (!isNativeCliBackend(value.backend)) return undefined;
  if (!isValidNativeMcpInstanceId(value.instanceId) || !isValidNativeMcpInstanceId(value.generation)) return undefined;
  if (!isValidToken(value.token)) return undefined;
  return {
    version: 1,
    type: "native_mcp_hello",
    instanceId: value.instanceId,
    generation: value.generation,
    backend: value.backend,
    token: value.token,
  };
}

/** Strict decode of one authenticated relay frame (request or cancel). */
export function decodeNativeMcpClientFrame(line: string): NativeMcpClientFrame | undefined {
  const value = parseBoundedLine(line, MAX_NATIVE_MCP_REQUEST_FRAME_BYTES);
  if (!value || value.version !== NATIVE_MCP_BROKER_PROTOCOL_VERSION || !isSeq(value.seq)) return undefined;
  if (value.type === "native_mcp_cancel") {
    if (!hasOnlyKeys(value, CANCEL_KEYS)) return undefined;
    return { version: 1, type: "native_mcp_cancel", seq: value.seq };
  }
  if (value.type !== "native_mcp_request") return undefined;
  if (value.op === "list") {
    if (!hasOnlyKeys(value, LIST_KEYS)) return undefined;
    return { version: 1, type: "native_mcp_request", seq: value.seq, op: "list" };
  }
  if (value.op === "call") {
    if (!hasOnlyKeys(value, CALL_KEYS) || !isValidNativeMcpToolName(value.name) || !isRecord(value.arguments)) return undefined;
    // A present key must be well formed; a malformed one is a protocol violation.
    if (value.toolUseId !== undefined && !isValidNativeMcpToolUseId(value.toolUseId)) return undefined;
    if (value.threadId !== undefined && !isValidNativeMcpThreadId(value.threadId)) return undefined;
    return {
      version: 1,
      type: "native_mcp_request",
      seq: value.seq,
      op: "call",
      name: value.name,
      arguments: value.arguments,
      ...(value.toolUseId === undefined ? {} : { toolUseId: value.toolUseId }),
      ...(value.threadId === undefined ? {} : { threadId: value.threadId }),
    };
  }
  return undefined;
}

/**
 * Throws RangeError when the request cannot fit, and TypeError when it cannot
 * be encoded faithfully (a non-finite number, which JSON would silently turn
 * into `null`); callers treat both as "not sent".
 */
export function encodeNativeMcpClientFrame(frame: NativeMcpClientFrame): string {
  const body = JSON.stringify(frame, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("native MCP request is not faithfully encodable");
    return value;
  });
  if (typeof body !== "string") throw new TypeError("native MCP request is not encodable");
  const encoded = `${body}\n`;
  if (Buffer.byteLength(encoded, "utf8") > MAX_NATIVE_MCP_REQUEST_FRAME_BYTES) {
    throw new RangeError(`native MCP frame exceeds ${MAX_NATIVE_MCP_REQUEST_FRAME_BYTES} bytes`);
  }
  return encoded;
}

/** Strict decode of one broker frame (ready, capacity, or response). */
export function decodeNativeMcpServerFrame(line: string): NativeMcpServerFrame | undefined {
  const value = parseBoundedLine(line, MAX_NATIVE_MCP_RESPONSE_FRAME_BYTES);
  if (!value || value.version !== NATIVE_MCP_BROKER_PROTOCOL_VERSION) return undefined;
  if (value.type === "native_mcp_ready") {
    return hasOnlyKeys(value, READY_KEYS) ? { version: 1, type: "native_mcp_ready" } : undefined;
  }
  if (value.type === "native_mcp_capacity") {
    return hasOnlyKeys(value, READY_KEYS) ? { version: 1, type: "native_mcp_capacity" } : undefined;
  }
  if (value.type !== "native_mcp_response" || !isSeq(value.seq)) return undefined;
  if (value.outcome === "result") {
    if (!hasOnlyKeys(value, RESULT_KEYS) || !isRecord(value.result)) return undefined;
    return { version: 1, type: "native_mcp_response", seq: value.seq, outcome: "result", result: value.result };
  }
  if (value.outcome === "error") {
    if (!hasOnlyKeys(value, ERROR_KEYS) || !isResponseErrorCode(value.code)) return undefined;
    return { version: 1, type: "native_mcp_response", seq: value.seq, outcome: "error", code: value.code };
  }
  return undefined;
}

/** Throws RangeError (or a serialization error) when the frame cannot be sent. */
export function encodeNativeMcpServerFrame(frame: NativeMcpServerFrame): string {
  return encodeBounded(frame, frame.type === "native_mcp_response" ? MAX_NATIVE_MCP_RESPONSE_FRAME_BYTES : MAX_NATIVE_MCP_CONTROL_FRAME_BYTES);
}

export type NativeMcpFrameReadResult = "ok" | "stopped" | "overflow" | "invalid_utf8";

/**
 * Newline framing over raw bytes, bounded BEFORE decoding: a partial frame is
 * held in one growable buffer bounded by `maxFrameBytes` minus the required
 * newline, and every complete line must be strict UTF-8.
 * `overflow` and `invalid_utf8` are terminal: the caller must close, since the
 * byte stream can no longer be trusted. Bytes after a `false` from `onLine`
 * are never decoded.
 */
export class NativeMcpFrameReader {
  /** One growable partial-frame buffer; never more than `maxFrameBytes - 1` bytes. */
  #partial: Buffer | undefined;
  #bytes = 0;
  #failed = false;
  readonly #maxFrameBytes: number;

  constructor(maxFrameBytes: number) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 2) throw new RangeError("maxFrameBytes must be an integer of at least 2");
    this.#maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer, onLine: (line: string) => boolean): NativeMcpFrameReadResult {
    if (this.#failed) return "overflow";
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.length : newline;
      const segment = end - offset;
      if (this.#bytes + segment + 1 > this.#maxFrameBytes) return this.#fail("overflow");
      let lineBytes: Buffer;
      if (newline !== -1 && this.#bytes === 0) {
        // A whole frame inside this chunk: decode it in place.
        lineBytes = chunk.subarray(offset, newline);
      } else {
        // A split frame is copied into ONE buffer that grows geometrically up
        // to the frame bound, so a byte-at-a-time sender retains a single
        // bounded allocation, never one object per read, and a large
        // coalesced chunk is never pinned by a small view.
        const size = this.#bytes + segment;
        let partial = this.#partial;
        if (!partial || partial.length < size) {
          const capacity = Math.min(this.#maxFrameBytes - 1, Math.max(size, (partial?.length ?? 128) * 2));
          const grown = Buffer.allocUnsafe(capacity);
          partial?.copy(grown, 0, 0, this.#bytes);
          this.#partial = partial = grown;
        }
        chunk.copy(partial, this.#bytes, offset, end);
        this.#bytes = size;
        if (newline === -1) return "ok";
        lineBytes = partial.subarray(0, size);
      }
      this.#partial = undefined;
      this.#bytes = 0;
      offset = newline + 1;
      let line: string;
      try {
        // A leading BOM is kept (and then refused by the strict JSON parse),
        // never silently stripped into an accepted frame.
        line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(lineBytes);
      } catch {
        return this.#fail("invalid_utf8");
      }
      if (!onLine(line)) return "stopped";
    }
    return "ok";
  }

  #fail(result: "overflow" | "invalid_utf8"): NativeMcpFrameReadResult {
    this.#failed = true;
    this.#partial = undefined;
    this.#bytes = 0;
    return result;
  }
}
