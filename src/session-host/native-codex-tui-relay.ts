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
 * ## Observation is a separate owner (#796)
 *
 * This module owns sockets, the handshake, byte forwarding with backpressure,
 * and settlement. Each accepted generation gets its own
 * `RelayGenerationObservation` (`native-codex-tui-relay-observation.ts`), which
 * owns everything known from watching that generation's traffic: retained
 * pre-upgrade copies, frame following, event order, reply receipts, and the
 * close attestation. A connection shows it each chunk BEFORE forwarding the
 * chunk, then reports socket facts. The closed projections, the private
 * root-item capture edge (#772), and the private accepted-steer signal (#1220)
 * are specified in `native-codex-tui-relay-correlation.ts`.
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

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { isRecord } from "../record-guard";
import type { OwnedCodexBackendReady, OwnedCodexTuiConnection } from "./native-codex-backend";
import type { NativeCodexTuiRelayRootEdgeNotice } from "./native-codex-root-item-projection";
import type {
  NativeCodexTuiRelayGenerationCloseReason,
  NativeCodexTuiRelayMetadataEvent,
} from "./native-codex-tui-relay-metadata";
import { RelayGenerationObservation, type RelayObservationSinks, type RelaySide } from "./native-codex-tui-relay-observation";

export {
  NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_TEXT_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_NAME_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_URL_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_PATHS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_DEPTH,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_JSON_DETAIL_CHARS,
  isNativeCodexIdentityOnlyItem,
  nativeCodexFileChangeResult,
  type NativeCodexTuiRelayItemSourceScope,
  type NativeCodexTuiRelayJsonValue,
  type NativeCodexTuiRelayBoundedValue,
  type NativeCodexTuiRelayRootItemType,
  type NativeCodexTuiRelayRootItemEnvelope,
  type NativeCodexTuiRelayRootItemPayload,
  type NativeCodexTuiRelayFileChange,
  type NativeCodexTuiRelayRootItemNotice,
  type NativeCodexTuiRelaySpecialItem,
  type NativeCodexTuiRelayRootEdgeNotice,
  type NativeCodexTuiRelayOpaqueContent,
  type NativeCodexTuiRelayWebSearchAction,
} from "./native-codex-root-item-projection";
export {
  NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS,
  NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS,
  NATIVE_CODEX_TUI_RELAY_GENUINE_CLIENT_NAME,
  NATIVE_CODEX_TUI_RELAY_MAX_USER_AGENT_CHARS,
  readNativeCodexBackendUserAgentVersion,
  NATIVE_CODEX_TUI_RELAY_HELPER_REQUEST_ID_PREFIXES,
  NATIVE_CODEX_TUI_RELAY_INPUT_REQUEST_METHODS,
  nativeCodexAsyncQuestionKey,
} from "./native-codex-tui-relay-correlation";
export type {
  NativeCodexTuiRelayMetadataUnavailableReason,
  NativeCodexTuiRelayGenerationCloseReason,
  NativeCodexTuiRelayToolCategory,
  NativeCodexTuiRelayThreadOrigin,
  NativeCodexTuiRelayInputRequestMethod,
  NativeCodexTuiRelayRequestIdKind,
  NativeCodexTuiRelayGenuineInitializeEvent,
  NativeCodexTuiRelayBackendInitializeEvent,
  NativeCodexTuiRelayThreadCandidateEvent,
  NativeCodexTuiRelayThreadStatus,
  NativeCodexTuiRelayTurnStatus,
  NativeCodexTuiRelayResumeAnchorTurnEvent,
  NativeCodexTuiRelayThreadStatusEvent,
  NativeCodexTuiRelayTurnWorkTargetEvent,
  NativeCodexTuiRelayRequestIdType,
  NativeCodexTuiRelayInputRequestEvent,
  NativeCodexTuiRelayInputResponseEvent,
  NativeCodexTuiRelayInputResponsesForwardedEvent,
  NativeCodexTuiRelayInputUncertainReason,
  NativeCodexTuiRelayInputUncertainEvent,
  NativeCodexTuiRelayItemPhaseEvent,
  NativeCodexTuiRelayAsyncQuestionsEvent,
  NativeCodexTuiRelayAsyncQuestionAnswer,
  NativeCodexTuiRelayAsyncQuestionReplyEvent,
  NativeCodexTuiRelayAsyncInputUnreadableEvent,
  NativeCodexTuiRelayOrdinaryInputEvent,
  NativeCodexTuiRelayTurnTerminalEvent,
  NativeCodexTuiRelayTurnStartedEvent,
  NativeCodexTuiRelayTurnInterruptRequestEvent,
  NativeCodexTuiRelayTurnLifecycleUnreadableEvent,
  NativeCodexTuiRelayMetadataUnavailableEvent,
  NativeCodexTuiRelayGenerationClosedEvent,
  NativeCodexTuiRelayMetadataEvent,
} from "./native-codex-tui-relay-metadata";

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

/**
 * Bound on waiting for the peer's own orderly close after one side closed, and
 * only while that close could still attest complete client metadata.
 */
export const NATIVE_CODEX_TUI_RELAY_CLOSE_ATTESTATION_WAIT_MS = 500;

/* ------------------------------------------------------------------- types */

/** Closed reasons the relay itself can fail to start. */
export type NativeCodexTuiRelayFailureCode =
  | "backend-capability-invalid"
  | "backend-endpoint-invalid"
  | "listen-failed"
  | "stopped";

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
  readonly countForwardedBytes: (direction: "to-backend" | "to-client", bytes: number) => void;
  readonly registerSocket: (socket: net.Socket) => void;
  readonly releaseSocket: (socket: net.Socket) => void;
  readonly clearActive: (connection: RelayConnection) => void;
}

/** The live generation: the connection moves its bytes, the observation reads them. */
interface ActiveGeneration {
  readonly connection: RelayConnection;
  readonly observation: RelayGenerationObservation;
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
  readonly #observationSinks: RelayObservationSinks;

  #readinessResolve!: (value: NativeCodexTuiRelayReadiness) => void;
  #readinessReject!: (error: Error) => void;
  #settlementResolve!: (value: NativeCodexTuiRelaySettlement) => void;
  #readinessState: "pending" | "fulfilled" | "rejected" = "pending";
  #settlementState: "pending" | "settled" = "pending";

  #phase: "starting" | "listening" | "stopping" | "stopped" = "starting";
  #stopRequested = false;
  #listening = false;
  #listenerClosed = false;
  #active: ActiveGeneration | null = null;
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
        if (this.#active?.connection === connection) this.#active = null;
      },
    };
    this.#observationSinks = {
      metadata: (event) => this.#deliver(event),
      rootItem: this.#rootItemEdge === null ? null : (notice) => this.#deliverRootEdge(notice),
      acceptedUserSteer: this.#acceptedUserSteer === null
        ? null
        : (threadId, turnId) => this.#deliverAcceptedUserSteer(threadId, turnId),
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
      active?.connection.close("relay-stopped");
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
    return this.#active?.observation.peerModel(connectionId, threadId);
  }

  peerTurnStartClear(connectionId: string, threadId: string): boolean {
    return this.#active?.observation.peerTurnStartClear(connectionId, threadId) === true;
  }

  detachMetadataTap(): void {
    if (!this.#metadataTapEnabled) return;
    this.#metadataTapEnabled = false;
    this.#active?.observation.detach();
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
    const observation = new RelayGenerationObservation({
      connectionId: randomBytes(12).toString("base64url"),
      metadataMaxMessageBytes: this.#metadataMaxMessageBytes,
      attached: this.#metadataTapEnabled,
      sinks: this.#observationSinks,
    });
    const connection = new RelayConnection({
      observation,
      hooks: this.#hooks,
      client,
      preface,
      head: rebuildHeadForBackend(parsed, target.authority),
      target,
      handshakeTimeoutMs: this.#handshakeTimeoutMs,
    });
    this.#active = { connection, observation };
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
  /** What this generation's traffic means. Told everything; never asked what to forward. */
  readonly #observation: RelayGenerationObservation;
  readonly #handshakeTimeoutMs: number;

  #head: Buffer;
  #preface: Buffer;
  #backendSocket: net.Socket | null = null;
  #backendHead: Buffer = Buffer.alloc(0);
  #pendingClientChunks: Buffer[] = [];
  #pendingClientBytes = 0;
  #timer: NodeJS.Timeout | undefined;
  #phase: "dialing" | "awaiting-response" | "forwarding" | "closed" = "dialing";
  #closed = false;
  /** Forwarded chunks whose socket write callback has not yet completed. */
  #pendingForwardWrites = 0;
  /** Close completeness only: either socket reported an error. */
  #socketError = false;
  /** Close completeness only: the bounded wait for the peer's own orderly close. */
  #peerCloseTimer: NodeJS.Timeout | undefined;

  constructor(options: {
    readonly observation: RelayGenerationObservation;
    readonly hooks: RelayConnectionHooks;
    readonly client: net.Socket;
    readonly preface: Buffer;
    readonly head: Buffer;
    readonly target: OwnedBackendTarget;
    readonly handshakeTimeoutMs: number;
  }) {
    this.#observation = options.observation;
    this.#hooks = options.hooks;
    this.#client = options.client;
    this.#preface = options.preface;
    this.#head = options.head;
    this.#target = options.target;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs;
  }

  start(): void {
    this.#client.setNoDelay(true);
    this.#client.on("data", (chunk: Buffer) => this.#onClientData(chunk));
    this.#client.on("end", () => {
      this.#observation.sideEnded("client");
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
      this.#observation.sideEnded("backend");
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
    if (peer === null || peer.destroyed || this.#peerCloseTimer !== undefined
      || this.#socketError || !this.#observation.attestableSoFar()) {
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
      this.#forwardToBackend(backendSocket, this.#preface);
      this.#preface = Buffer.alloc(0);
    }
    // Bytes the TUI sent while dialing are re-issued in their original order.
    for (const chunk of queued) this.#forwardToBackend(backendSocket, chunk);
  }

  /** Show one client chunk to the observation, then copy it to the backend. */
  #forwardToBackend(backendSocket: net.Socket, chunk: Buffer): void {
    const replyThrough = this.#observation.clientChunk(chunk);
    this.#hooks.countForwardedBytes("to-backend", chunk.length);
    this.#write(backendSocket, "backend", chunk, this.#client, replyThrough);
  }

  #onClientData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#phase === "forwarding" || this.#phase === "awaiting-response") {
      // Connected, but following does not start until the backend's 101 was
      // seen: until then the observation only retains these bytes.
      const backendSocket = this.#backendSocket;
      if (backendSocket !== null) this.#forwardToBackend(backendSocket, chunk);
      return;
    }
    // The backend dial is still pending: queue under a bounded window so the
    // genuine byte order is preserved without unbounded buffering.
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
      this.#observation.backendChunk(chunk);
      const backendSocket = this.#backendSocket;
      if (backendSocket === null) return;
      this.#hooks.countForwardedBytes("to-client", chunk.length);
      this.#write(this.#client, "client", chunk, backendSocket);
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
    this.#observation.start(parsed.compressionNegotiated);
    if (rest.length > 0) this.#onBackendData(rest);
  }

  #write(destination: net.Socket, side: RelaySide, chunk: Buffer, source: net.Socket, replyThrough?: number): void {
    if (destination.destroyed || !destination.writable) {
      this.#observation.chunkLost(side);
      return;
    }
    // A successful `write()` is no drain receipt: only its callback is.
    this.#pendingForwardWrites += 1;
    const accepted = destination.write(chunk, (error) => {
      this.#pendingForwardWrites -= 1;
      if (error) this.#observation.chunkLost(side);
      else if (replyThrough !== undefined) this.#observation.replyForwarded(replyThrough);
    });
    if (accepted) return;
    source.pause();
    destination.once("drain", () => {
      if (!this.#closed && !source.destroyed) source.resume();
    });
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** No socket error, and both sockets reached readable EOF and drained their writes. */
  #endedOrderly(): boolean {
    const backend = this.#backendSocket;
    return !this.#socketError && this.#client.readableEnded && this.#client.writableFinished
      && backend !== null && backend.readableEnded && backend.writableFinished;
  }

  #fail(reason: NativeCodexTuiRelayGenerationCloseReason): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#phase = "closed";
    this.#clearTimer();
    if (this.#peerCloseTimer !== undefined) {
      clearTimeout(this.#peerCloseTimer);
      this.#peerCloseTimer = undefined;
    }
    this.#hooks.clearActive(this);
    // Told before either socket is destroyed, so their end state is still real.
    this.#observation.close(reason, {
      writesSettled: this.#pendingForwardWrites === 0,
      orderly: this.#endedOrderly(),
    });
    this.#pendingClientChunks = [];
    this.#pendingClientBytes = 0;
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
