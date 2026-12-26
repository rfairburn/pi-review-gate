/**
 * Session-host status companion (issue #323).
 *
 * Opt-in Pi extension. It reports bounded status and accepts authenticated
 * native rename and graceful-shutdown requests. The session-host process
 * spawns the Node-based Pi CLI directly with this reporter extension loaded
 * first and the review gate after it (plus the early NODE_OPTIONS preload). It reports
 * top-level session status (busy/idle, pending input presence, modal input
 * surface, generic activity, and optional bounded owned background-work
 * counts) to the parent session-host process over a local
 * stream endpoint (POSIX Unix socket or Windows named pipe) described by the one-shot
 * PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP environment variable.
 *
 * Invariants:
 * - Without a valid bootstrap (explicit env or this process's sticky /reload
 *   copy) it registers nothing and performs no IO or UI mutation.
 * - The bootstrap env is consumed (deleted) before any async work so worker
 *   and shell descendants never inherit the socket path or token.
 * - Only interactive TUI sessions are observed; print/no-op UI contexts are
 *   never wrapped or mutated.
 * - Observation is local only: the known pending-question widget key and the
 *   presence/absence of its value. Question text, controllers, tool args,
 *   and transcripts never enter a frame. The native canonical conversation
 *   name is the sole intentionally allowed prompt-derived title.
 * - The setWidget decorator only observes FUTURE calls and no API queries an
 *   already-present panel, so pendingInput starts unknown (null) each session
 *   and resolves to true/false only on the first observed set/clear of the
 *   known key. A successfully installed hook is never equated with "no
 *   questions".
 * - Every failure path degrades to unknown (null) or silence; native
 *   operation, hook results, and UI forwarding are never changed.
 * - Application events are forwarded only when the bootstrap advertises support,
 *   from a bounded outbox that yields to every control and status frame and
 *   reports its own drops; they never alter a status or its sequence.
 * - Owned-work counts come only from the process-local owned-activity registry,
 *   which stays inert without a valid bootstrap. Counts are unknown (null)
 *   until every expected source has registered and none is uncertain; a
 *   cleared tracker, a reaped job, or a detached task owner is never published
 *   as zero. Updates are event-driven: no timer or polling is used.
 * - The setWidget wrapper is restored only when it is still this reporter's
 *   own wrapper; foreign decorators, `this`, arguments, return values, and
 *   errors pass through untouched.
 */

import net from "node:net";
import { NativePersistenceTracker, parseNativePersistenceReceipt, readNativePersistence, type NativePersistenceReceipt } from "./native-persistence";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { extractContext, extractToolName, registerHook, type HookHandler } from "../pi";
import {
  activateOwnedActivity,
  activeActivitySnapshot,
  ownedActivitySnapshot,
  refreshOwnedActivityIntent,
  reconcileRetiredExecutionActivity,
  subscribeOwnedActivity,
} from "./owned-activity";
import {
  publishSessionHostSpawnCapability,
  revokeSessionHostSpawnCapability,
  type SessionHostSpawnCapability,
} from "./spawn-capability";
import {
  getSessionHostTitleColumns,
  primeSessionHostStartupMetadata,
} from "./startup-request";
import {
  stageSessionHostPayload,
  type StagedSessionHostPayload,
} from "./payload";
import { observeApplicationEvents, type ObservedEvent } from "./application-events";
import {
  HOST_BOOTSTRAP_ENV,
  ACTIVITY_CENSUS_CAPABILITY,
  APPLICATION_EVENTS_MODE,
  isReceivingApplicationEvent,
  MAX_NATIVE_SESSION_NAME_LENGTH,
  MAX_STATUS_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
  isValidNativeSessionId,
  isValidNativeSessionFile,
  isValidRenameName,
  hasCompleteSessionIdle,
  requiresRoutedSessionSpawn,
  parseBootstrap,
  parseHostsRequest,
  parseSpawnRequest,
  parsePeerListRequest,
  parsePeerSendRequest,
  sessionSpawnOutcomeKind,
  SESSION_MESSAGING_CAPABILITY,
  SESSION_MESSAGING_MODE,
  SessionPeerListAssembler,
  type SessionHostPeerDeliverRequest,
  type SessionHostPeerDeliverResult,
  type SessionHostPeerListResult,
  type SessionHostPeerSendResult,
  SESSION_HOSTS_DISCOVERY_MODE,
  SESSION_SPAWN_ROUTING_MODE,
  SESSION_SPAWN_CREATE_WORKSPACE_MODE,
  SESSION_SPAWN_CLONE_WORKSPACE_MODE,
  SessionHostsResultAssembler,
  type SessionHostHostsResult,
  type SessionHostsInspection,
  type SessionHostsUnavailableReason,
  sanitizeActivityLine,
  type SessionHostBootstrap,
  type SessionHostActivityRequest,
  type SessionHostActivityResult,
  type SessionHostHello,
  type SessionHostMessage,
  type SessionHostNativeSession,
  type SessionHostRenameAck,
  type SessionHostRenameRequest,
  type SessionHostShutdownAck,
  type SessionHostShutdownRequest,
  type SessionHostStatus,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "./protocol";
import { isRecord } from "../record-guard";
import { parseWorkspaceCreation } from "./workspace-creation";
import {
  SESSION_PEER_TIMEOUT_MS,
  isSessionPeerSend,
  type SessionPeerClient,
  type SessionPeerListing,
  type SessionPeerResult,
  type SessionPeerSend,
} from "./session-peer";
import { deliverSessionPeerMessageToPi, isPiWorkerRuntime, readPiModelId } from "./session-peer-pi";

declare const module: {
  exports: unknown;
};

/** Widget key the review gate uses for its pending-question panel. */
const PENDING_QUESTIONS_WIDGET_KEY = "review-gate-pending-questions";

/**
 * Process-local sticky state across /reload (same native process). The env
 * bootstrap is one-shot, so a reloaded extension incarnation recovers the
 * known instance identity, sequence, and native-session epoch from here
 * instead of attaching to anything else.
 */
export const SESSION_HOST_STICKY_STATE_KEY = Symbol.for("pi-review-gate.session-host.state.v1");

/**
 * Process-local coordination between the authenticated reporter and the review
 * gate's own session_start restore. The reporter is loaded first, so its hook
 * resolves before the gate starts restoring. The reporter therefore defers its
 * FIRST loaded/Ready status until the gate reports that this exact session's
 * restore boundary settled. A fresh runtime never replays a prior busy/unknown
 * history; a restored conversation with no current admitted/resumed work then
 * reaches its first Ready state as actual idle/zero. Genuine source
 * unreadability still publishes unknown, never a fabricated zero.
 */
export const SESSION_HOST_RESTORE_STATE_KEY = Symbol.for(
  "pi-review-gate.session-host.restore-coordination.v1",
);

interface RestoreCoordinationState {
  epoch: number;
  phase: "idle" | "in-progress" | "complete";
  sessionId: string | undefined;
  token: object | undefined;
  listeners: Set<() => void>;
}

export interface SessionHostRestoreCompletion {
  readonly epoch: number;
  readonly token: object;
}

function restoreCoordinationState(create: boolean): RestoreCoordinationState | undefined {
  try {
    const storage = globalThis as Record<PropertyKey, unknown>;
    const existing = storage[SESSION_HOST_RESTORE_STATE_KEY];
    if (existing !== undefined) {
      if (typeof existing !== "object" || existing === null) return undefined;
      const candidate = existing as Partial<RestoreCoordinationState>;
      if (typeof candidate.epoch !== "number" || !Number.isSafeInteger(candidate.epoch)
        || (candidate.phase !== "idle" && candidate.phase !== "in-progress" && candidate.phase !== "complete")
        || !(candidate.listeners instanceof Set)) return undefined;
      return candidate as RestoreCoordinationState;
    }
    if (!create) return undefined;
    const state: RestoreCoordinationState = {
      epoch: 0,
      phase: "idle",
      sessionId: undefined,
      token: undefined,
      listeners: new Set(),
    };
    storage[SESSION_HOST_RESTORE_STATE_KEY] = state;
    return state;
  } catch {
    return undefined;
  }
}

/** Begin one gate restore for an exact native session, superseding any stale in-flight marker. */
export function beginSessionHostRestore(sessionId?: string): SessionHostRestoreCompletion {
  const state = restoreCoordinationState(true);
  if (!state) return { epoch: 0, token: Object.freeze({}) };
  state.epoch += 1;
  state.phase = "in-progress";
  state.sessionId = sessionId;
  const token = Object.freeze({ restoreEpoch: state.epoch });
  state.token = token;
  return { epoch: state.epoch, token };
}

/** Mark exactly that restore complete; a superseded token is ignored. */
export function completeSessionHostRestore(completion: SessionHostRestoreCompletion): void {
  const state = restoreCoordinationState(false);
  if (!state || state.phase !== "in-progress" || state.token !== completion.token) return;
  state.phase = "complete";
  state.token = undefined;
  for (const listener of [...state.listeners]) {
    try {
      listener();
    } catch {
      // A reader failure must never change the gate's native startup path.
    }
  }
}

function subscribeSessionHostRestore(listener: () => void): () => void {
  const state = restoreCoordinationState(true);
  if (!state) return () => undefined;
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

const EXIT_HANDLER_FLAG = Symbol.for("pi-review-gate.session-host.exit-handler");
const SPAWN_PAYLOAD_OWNERSHIP_KEY = Symbol.for("pi-review-gate.session-host.spawn-payload-ownership.v1");

/**
 * Process-global ownership of staged prompts whose send outcome is still
 * unknown. The broker may or may not have received the descriptor, so these
 * handles survive reconnect and /reload and are discarded only on terminal
 * reporter shutdown or process exit — never as a retry or early deletion.
 */
function outstandingSpawnPayloads(): Map<string, () => void> {
  const scope = globalThis as Record<PropertyKey, unknown>;
  const existing = scope[SPAWN_PAYLOAD_OWNERSHIP_KEY];
  if (existing instanceof Map) return existing as Map<string, () => void>;
  const owned = new Map<string, () => void>();
  scope[SPAWN_PAYLOAD_OWNERSHIP_KEY] = owned;
  return owned;
}

function discardOutstandingSpawnPayloads(): void {
  const owned = outstandingSpawnPayloads();
  for (const discard of owned.values()) {
    try {
      discard();
    } catch {
      // Identity checks preserve replaced/unknown entries fail closed.
    }
  }
  owned.clear();
}

/** Diagnostics waiting for an idle connection; the oldest is dropped (and counted) beyond this. */
const MAX_PENDING_APPLICATION_EVENTS = 256;
const APPLICATION_EVENT_OUTBOX_KEY = Symbol.for("pi-review-gate.session-host.application-event-outbox.v1");

interface ApplicationEventOutbox {
  readonly instanceId: string;
  readonly events: ObservedEvent[];
  /** Events dropped since the host was last told about a loss. */
  lost: number;
}

/** Process-global, so events and losses still pending at a /reload reach the host from the next incarnation. */
function applicationEventOutbox(instanceId: string): ApplicationEventOutbox {
  const scope = globalThis as Record<PropertyKey, unknown>;
  const existing = scope[APPLICATION_EVENT_OUTBOX_KEY] as ApplicationEventOutbox | undefined;
  if (existing?.instanceId === instanceId) return existing;
  const outbox: ApplicationEventOutbox = { instanceId, events: [], lost: 0 };
  scope[APPLICATION_EVENT_OUTBOX_KEY] = outbox;
  return outbox;
}

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;
const CONNECT_TIMEOUT_MS = 3_000;
const DEFAULT_SESSION_SPAWN_TIMEOUT_MS = 65_000;
/**
 * Caller wait for one explicit clone request (issue #857): above the broker's
 * 375000ms clone deadline, so the broker's own bounded answer arrives first.
 */
const DEFAULT_SESSION_SPAWN_CLONE_TIMEOUT_MS = 390_000;
/** Single bounded fallback if a gate restore never reaches its completion boundary. */
const STARTUP_RESTORE_DEADLINE_MS = 15_000;
/** Encoded rename/shutdown replies waiting outside Node's bounded writable buffer. */
const MAX_QUEUED_RENAME_ACKS = 4;
const MAX_CONCURRENT_SHUTDOWN_REQUESTS = 1;
const MAX_RECENT_SHUTDOWN_REQUEST_IDS = 64;
const MAX_CONCURRENT_SPAWN_REQUESTS = 2;
const MAX_RECENT_SPAWN_REQUEST_IDS = 64;
const MAX_CONCURRENT_ACTIVITY_REQUESTS = 2;
const MAX_CONCURRENT_HOSTS_REQUESTS = 2;
const MAX_RECENT_HOSTS_REQUEST_IDS = 64;
/** Caller deadline for one read-only discovery answer; above the broker's own deadline. */
const DEFAULT_SESSION_HOSTS_TIMEOUT_MS = 10_000;
const MAX_RECENT_ACTIVITY_REQUEST_IDS = 64;
const MAX_CONCURRENT_PEER_REQUESTS = 2;
const MAX_RECENT_PEER_REQUEST_IDS = 64;
const MAX_RECENT_PEER_DELIVERIES = 64;
/** Caller deadline for one SessionPeers list/send answer; above the broker's own deadline. */
const DEFAULT_SESSION_PEER_TIMEOUT_MS = SESSION_PEER_TIMEOUT_MS + 2_000;

export interface SessionHostReporterOptions {
  /** Test seam: reconnect delay. Production default is 1000ms. */
  reconnectDelayMs?: number;
  /** Test seam: bounded reconnect attempts before giving up until the next session_start. Production default is 3. */
  maxReconnectAttempts?: number;
  /** Test seam: observe the raw socket when a connection attempt is created. */
  onSocket?: (socket: net.Socket) => void;
  /** Test seam: supply an in-memory socket without touching a local IPC endpoint. */
  connectSocket?: (socketPath: string) => net.Socket;
  /** Test seam: bounded caller wait for SessionSpawn. Production default is 65 seconds. */
  spawnTimeoutMs?: number;
  /** Test seam: bounded caller wait for an explicit clone SessionSpawn. Production default is 390 seconds. */
  cloneSpawnTimeoutMs?: number;
  /** Test seam: bounded caller wait for SessionHosts inspection. Production default is 10 seconds. */
  hostsTimeoutMs?: number;
  /** Test seam: bounded caller wait for SessionPeers list/send. Production default is 10 seconds. */
  peerTimeoutMs?: number;
}

interface StickyState {
  bootstrap: SessionHostBootstrap;
  sequence: number;
  sessionEpoch: number;
  nativeSessionId?: string;
  nativePersistence?: NativePersistenceReceipt;
  shutdownRequested?: boolean;
  teardown?: () => void;
}

interface NativeSessionRead {
  sessionId: string;
  displayName: string;
  /** Native stored name, only retained locally for exact setter read-back. */
  storedName?: string;
  /** Exact bounded current public manager file observation; never persisted or displayed. */
  currentFile?: string;
}

/** Clips only display metadata; persisted rename commands are validated separately and never clipped. */
function displayNameFromPieces(pieces: readonly string[]): string {
  const chars: string[] = [];
  let started = false;
  for (const piece of pieces) {
    for (const codePoint of piece) {
      const safe = /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(codePoint) ? " " : codePoint;
      if (!started && safe.trim() === "") continue;
      started = true;
      chars.push(safe);
      if (chars.length > MAX_NATIVE_SESSION_NAME_LENGTH) break;
    }
    if (chars.length > MAX_NATIVE_SESSION_NAME_LENGTH) break;
  }
  const clipped = chars.slice(0, MAX_NATIVE_SESSION_NAME_LENGTH).join("").trim();
  return clipped || "(no messages)";
}

/** Mirrors native SessionInfo's first user-text fallback without exporting message content beyond its clipped title. */
function firstUserMessageDisplayName(entries: unknown[]): string {
  for (const entry of entries) {
    try {
      if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "user") continue;
      const content = entry.message.content;
      if (typeof content === "string") {
        if (content) return displayNameFromPieces([content]);
        continue;
      }
      if (!Array.isArray(content)) continue;
      const pieces: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block.type === "text" && typeof block.text === "string") pieces.push(block.text);
      }
      if (pieces.length > 0 && (pieces.some((piece) => piece.length > 0) || pieces.length > 1)) {
        // The native selector joins text blocks with a single space.
        const joined: string[] = [];
        pieces.forEach((piece, index) => {
          if (index > 0) joined.push(" ");
          joined.push(piece);
        });
        return displayNameFromPieces(joined);
      }
    } catch {
      return "(no messages)";
    }
  }
  return "(no messages)";
}

/** Reads only public Pi context/session-manager APIs; any unavailable or throwing surface is unknown. */
function readNativeSession(context: unknown): NativeSessionRead | undefined {
  try {
    if (!isRecord(context)) return undefined;
    const manager = context.sessionManager;
    if (!isRecord(manager)) return undefined;
    const getSessionId = manager.getSessionId;
    const getSessionName = manager.getSessionName;
    const getEntries = manager.getEntries;
    if (typeof getSessionId !== "function" || typeof getSessionName !== "function" || typeof getEntries !== "function") return undefined;
    const sessionId: unknown = getSessionId.call(manager);
    if (!isValidNativeSessionId(sessionId)) return undefined;
    const storedName: unknown = getSessionName.call(manager);
    if (storedName !== undefined && storedName !== null && typeof storedName !== "string") return undefined;
    let displayName: string;
    let observedStoredName: string | undefined;
    if (typeof storedName === "string" && storedName.trim()) {
      displayName = displayNameFromPieces([storedName]);
      observedStoredName = storedName;
    } else {
      const entries: unknown = getEntries.call(manager);
      if (!Array.isArray(entries)) return undefined;
      displayName = firstUserMessageDisplayName(entries);
    }

    // This field is deliberately read as a separate optional observation:
    // older Pi managers and a throwing/unavailable public getter still report
    // ordinary session metadata, but cannot authorize current-file deletion.
    let currentFile: string | undefined;
    try {
      const getSessionFile = manager.getSessionFile;
      if (typeof getSessionFile === "function") {
        const candidate: unknown = getSessionFile.call(manager);
        if (isValidNativeSessionFile(candidate)) currentFile = candidate;
      }
    } catch {
      // Current-file uncertainty is represented by omission, never a guessed
      // catalog/reservation path and never by dropping unrelated status.
    }
    // Fence a re-entrant file getter that changed the native selection: never
    // pair the first ID with a path observed from a later session.
    if (getSessionId.call(manager) !== sessionId) return undefined;
    return {
      sessionId,
      displayName,
      ...(observedStoredName === undefined ? {} : { storedName: observedStoredName }),
      ...(currentFile === undefined ? {} : { currentFile }),
    };
  } catch {
    return undefined;
  }
}

function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Pure fail-closed predicate used immediately before and after the public rename setter. */
function nativeSessionMatches(
  current: SessionHostNativeSession | null,
  expectedSessionId: string,
  expectedSessionEpoch: number,
): boolean {
  return current !== null
    && current.sessionId === expectedSessionId
    && current.epoch === expectedSessionEpoch;
}

export const __test = Object.freeze({
  nativeSessionMatches,
  readNativeSession,
  MAX_QUEUED_RENAME_ACKS,
  clearOutstandingSpawnPayloads(): void {
    outstandingSpawnPayloads().clear();
  },
});

function readStickyState(): StickyState | undefined {
  const raw = (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_STICKY_STATE_KEY];
  if (!isRecord(raw)) return undefined;
  if (!Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 0) return undefined;
  const bootstrap = parseBootstrap(raw.bootstrap);
  if (!bootstrap) return undefined;
  const sessionEpoch = Number.isSafeInteger(raw.sessionEpoch) && (raw.sessionEpoch as number) >= 0
    ? raw.sessionEpoch as number
    : 0;
  const nativeSessionId = isValidNativeSessionId(raw.nativeSessionId) ? raw.nativeSessionId : undefined;
  return {
    bootstrap,
    sequence: raw.sequence as number,
    sessionEpoch,
    nativeSessionId,
    nativePersistence: parseNativePersistenceReceipt(raw.nativePersistence),
    shutdownRequested: raw.shutdownRequested === true,
    teardown: typeof raw.teardown === "function" ? (raw.teardown as () => void) : undefined,
  };
}

function writeStickyState(state: StickyState): boolean {
  try {
    const storage = globalThis as Record<PropertyKey, unknown>;
    storage[SESSION_HOST_STICKY_STATE_KEY] = state;
    return storage[SESSION_HOST_STICKY_STATE_KEY] === state;
  } catch {
    // Sticky retention is best-effort for observation; terminal controls fail closed if it is unavailable.
    return false;
  }
}

function parseBootstrapEnv(raw: string): SessionHostBootstrap | undefined {
  // The env is opaque input; bound it in UTF-8 bytes before parsing. Valid
  // fields fit the wire frame budget comfortably.
  if (Buffer.byteLength(raw, "utf8") > MAX_STATUS_FRAME_BYTES) return undefined;
  try {
    return parseBootstrap(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * Guarded context extraction: the shared extractor reads arg.ui without
 * guarding its getter, so a stale/throwing context aborts the handler before
 * any cleanup. A throwing or missing ui surface is simply unavailable.
 */
function extractSafeContext(args: unknown[]): unknown {
  try {
    return extractContext(args);
  } catch {
    return undefined; // A stale/throwing context getter: context unavailable.
  }
}

/** True only for an interactive TUI session context (the sole observing host mode). */
function contextModeIsTui(ctx: unknown): boolean {
  if (!isRecord(ctx)) return false;
  try {
    return (ctx as { mode?: unknown }).mode === "tui";
  } catch {
    // A stale/invalidated runner throws; that reads as not interactive.
    return false;
  }
}

/** Native nested tool calls carry a parent marker on the event args. */
function hasNativeParentMarker(args: unknown[]): boolean {
  return args.some((arg) => isRecord(arg) && typeof arg.parentToolCallId === "string" && arg.parentToolCallId.length > 0);
}

/**
 * Consume the one-shot bootstrap env and prime this process's sticky state.
 * Used by BOTH the Node preload (src/session-host/bootstrap-preload.ts,
 * before native startup) and the default extension factory, so a preloaded
 * process and a directly-loaded extension converge on the same instance
 * identity. No IO, no hook registration, no UI: env consumption plus a
 * sticky write only. Returns the primed bootstrap, or undefined when nothing
 * was primed (absent/invalid env, or a foreign instance already known to
 * this process, whose sticky identity stays authoritative).
 */
export function primeReporterBootstrap(): SessionHostBootstrap | undefined {
  const raw = process.env[HOST_BOOTSTRAP_ENV];
  if (raw === undefined) return undefined;
  // Consume before any async work so worker and shell descendants never
  // inherit the socket path or token.
  delete process.env[HOST_BOOTSTRAP_ENV];
  const explicit = parseBootstrapEnv(raw);
  if (!explicit) return undefined;
  const sticky = readStickyState();
  if (sticky
    && (sticky.bootstrap.instanceId !== explicit.instanceId
      || sticky.bootstrap.generation !== explicit.generation
      || sticky.bootstrap.token !== explicit.token
      || sticky.bootstrap.socketPath !== explicit.socketPath
      || sticky.bootstrap.payloadDir !== explicit.payloadDir)) {
    // The known sticky instance stays authoritative: a reappearing env with
    // any changed identity field is consumed and ignored, never attached.
    return undefined;
  }
  writeStickyState({
    bootstrap: explicit,
    sequence: sticky ? sticky.sequence : 0,
    sessionEpoch: sticky?.sessionEpoch ?? 0,
    nativeSessionId: sticky?.nativeSessionId,
    nativePersistence: sticky?.nativePersistence,
    shutdownRequested: sticky?.shutdownRequested ?? false,
    teardown: sticky?.teardown,
  });
  return explicit;
}

/**
 * Register the session-host status companion. This is the extension entry
 * point of the spawned CLI child: the session host loads this reporter
 * extension before the review gate extension.
 */
export async function activate(pi: unknown, options: SessionHostReporterOptions = {}): Promise<void> {
  // Prime (or recover the preloaded sticky copy of) the bootstrap before any
  // async work so descendants never inherit the socket path or token.
  const primedBootstrap = primeReporterBootstrap();

  // The companion is a top-level CLI-child surface; executor runtimes
  // (orchestrated workers) never report session status.
  const isExecutor = process.env.PI_REVIEW_GATE_RUNTIME_ROLE === "executor";
  const stickyAtPrime = readStickyState();
  primeSessionHostStartupMetadata(
    !isExecutor && (primedBootstrap !== undefined || stickyAtPrime !== undefined),
    (primedBootstrap ?? stickyAtPrime?.bootstrap)?.payloadDir,
  );
  if (isExecutor) return;

  const sticky = readStickyState();
  if (!sticky) return; // No valid bootstrap: register nothing, perform no IO.
  const titleColumns = getSessionHostTitleColumns();

  // Opt this native process into owned-activity observation only now, with a
  // valid authenticated bootstrap confirmed. Without it the registry stays
  // inert and ordinary standalone runs observe no behavioural change.
  activateOwnedActivity();

  installExitCleanup();
  const reporter = createReporter(pi, sticky, options, titleColumns);
  writeStickyState({
    bootstrap: reporter.bootstrap,
    sequence: reporter.sequence,
    sessionEpoch: reporter.sessionEpoch,
    nativeSessionId: reporter.nativeSessionId,
    nativePersistence: reporter.nativePersistence,
    shutdownRequested: reporter.shutdownRequested,
    teardown: reporter.teardown,
  });
  if (reporter.spawnCapability) publishSessionHostSpawnCapability(reporter.spawnCapability);
}

export default activate;

module.exports = activate;
Object.assign(module.exports as Record<string, unknown>, {
  activate,
  beginSessionHostRestore,
  completeSessionHostRestore,
  primeReporterBootstrap,
  SESSION_HOST_STICKY_STATE_KEY,
  SESSION_HOST_RESTORE_STATE_KEY,
  __test,
});

function installExitCleanup(): void {
  const globalScope = globalThis as Record<PropertyKey, unknown>;
  if (globalScope[EXIT_HANDLER_FLAG]) return;
  globalScope[EXIT_HANDLER_FLAG] = true;
  process.on("exit", () => {
    try {
      readStickyState()?.teardown?.();
    } catch {
      // Best-effort cleanup at process exit.
    } finally {
      discardOutstandingSpawnPayloads();
    }
  });
}

interface ReporterHandle {
  bootstrap: SessionHostBootstrap;
  sequence: number;
  sessionEpoch: number;
  nativeSessionId?: string;
  nativePersistence?: NativePersistenceReceipt;
  teardown: () => void;
  shutdownRequested: boolean;
  /** Absent when the bootstrap advertised no private payload namespace. */
  spawnCapability?: SessionHostSpawnCapability;
}

interface PendingHostsCall {
  readonly socket: net.Socket;
  readonly generation: number;
  readonly assembler: SessionHostsResultAssembler;
  readonly resolve: (inspection: SessionHostsInspection) => void;
  readonly timer: NodeJS.Timeout;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
}

interface PendingPeerCall {
  readonly kind: "list" | "send";
  readonly socket: net.Socket;
  readonly generation: number;
  readonly resolve: (value: SessionPeerListing | SessionPeerResult) => void;
  readonly timer: NodeJS.Timeout;
  readonly assembler: SessionPeerListAssembler | undefined;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
}

const UNAVAILABLE_PEER_LISTING: SessionPeerListing = Object.freeze({ outcome: "unavailable", peers: Object.freeze([]) });

interface PendingSpawnCall {
  readonly socket: net.Socket;
  readonly generation: number;
  readonly resolve: (outcome: SessionSpawnOutcome) => void;
  readonly timer: NodeJS.Timeout;
  /** Identity-checked ownership of the staged prompt until the host consumes it. */
  readonly discard: () => void;
  /** True only for an explicit clone request: the one request a `cloneFailure` reason may answer. */
  readonly clone: boolean;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
}

function createReporter(
  pi: unknown,
  sticky: StickyState,
  options: SessionHostReporterOptions,
  titleColumns: number | undefined,
): ReporterHandle {
  const bootstrap = sticky.bootstrap;
  const previousTeardown = sticky.teardown;
  // A new extension incarnation fences commands on the old socket before it
  // registers its own hooks or waits for session_start.
  try {
    previousTeardown?.();
  } catch {
    // A stale cleanup seam cannot prevent the new reporter from activating.
  }
  const reconnectDelayMs = Math.max(0, options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS);
  const maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);

  let sequence = Math.max(0, sticky.sequence);
  let active = false;
  /** Process-wide monotonic guard: stale async callbacks never act. */
  let sessionGeneration = 0;
  let busy: boolean | null = null;
  let pendingInput: boolean | null = null;
  let inputSurface = false;
  // Process-local owned-work counts. Unknown (null) until the registry is
  // active and complete; a cleared tracker is never published as zero.
  let backgroundTasks: number | null = null;
  let backgroundShells: number | null = null;
  // Independent activity-intent counts: admitted/running work, released when
  // work is observed stopped even if it still owns unsettled cleanup.
  let activeTasks: number | null = null;
  let activeShells: number | null = null;
  let activity: string[] = [];
  let sessionEpoch = sticky.sessionEpoch;
  let nativeSessionId = sticky.nativeSessionId;
  const nativePersistenceTracker = new NativePersistenceTracker(sticky.nativePersistence);
  let nativeSession: SessionHostNativeSession | null = null;
  let explicitSessionName = false;
  // A committed graceful-shutdown request is terminal for this process,
  // including /reload. The in-flight fence is temporary and is never persisted.
  let shutdownRequested = sticky.shutdownRequested === true;
  let shutdownInProgress = false;
  let currentContext: unknown;
  let lastSnapshot: SessionHostStatus | undefined;
  /**
   * True from installSession until the first authoritative loaded status is
   * ready: the owning-source refresh has settled AND this exact session's gate
   * restore boundary completed (or the single fallback deadline fired). No
   * status frame is pushed before then, so a fresh runtime cannot show a stale
   * Ready/unknown snapshot from before restoration.
   */
  let startupStatusPending = false;
  /** True while the final post-restore authoritative read is in flight. */
  let startupFinishing = false;
  let startupWaiters: Array<() => void> = [];
  let startupDeadline: NodeJS.Timeout | undefined;
  let unsubscribeRestore: (() => void) | undefined;
  let startupRestoreBaseline = 0;
  let startupRestoreSessionId: string | undefined;

  let socket: net.Socket | undefined;
  let connecting = false;
  /** False until this reporter incarnation's first successful connection. */
  let connectedOnce = false;
  let drainPending = false;
  /** True when lastSnapshot is already queued in the socket buffer. */
  let snapshotQueued = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingStoredUserRefresh: NodeJS.Immediate | undefined;
  let inboundBuffer = Buffer.alloc(0);
  const pendingRenameRequestIds = new Set<string>();
  const recentRenameRequestIds = new Set<string>();
  const pendingShutdownRequestIds = new Set<string>();
  const pendingActivityRequestIds = new Set<string>();
  const recentActivityRequestIds = new Set<string>();
  const pendingSpawnCalls = new Map<string, PendingSpawnCall>();
  const recentSpawnRequestIds = new Set<string>();
  const pendingHostsCalls = new Map<string, PendingHostsCall>();
  const recentHostsRequestIds = new Set<string>();
  const pendingPeerCalls = new Map<string, PendingPeerCall>();
  const recentPeerRequestIds = new Set<string>();
  const recentPeerDeliveries = new Map<string, SessionHostPeerDeliverResult>();
  /** Opt-in SessionPeers messaging, fixed by the immutable host-issued bootstrap marker. */
  const messagingEnabled = bootstrap.sessionMessaging === SESSION_MESSAGING_MODE;
  const recentShutdownRequests = new Map<string, {
    expectedSessionId: string;
    expectedSessionEpoch: number;
    ack?: SessionHostShutdownAck;
  }>();
  const renameAckQueue: string[] = [];
  const MAX_CONCURRENT_RENAME_REQUESTS = 4;
  const MAX_RECENT_RENAME_REQUEST_IDS = 64;

  /** Absent unless this host advertised that it decodes diagnostic frames. */
  const applicationEvents = bootstrap.applicationEvents === APPLICATION_EVENTS_MODE
    ? applicationEventOutbox(bootstrap.instanceId)
    : undefined;
  let unsubscribeApplicationEvents: (() => void) | undefined;

  const cancelPendingStoredUserRefresh = (): void => {
    if (!pendingStoredUserRefresh) return;
    clearImmediate(pendingStoredUserRefresh);
    pendingStoredUserRefresh = undefined;
  };

  let wrappedUi: Record<string, unknown> | undefined;
  /** The session-start context whose UI is the gate's question-panel sink. */
  let questionPanelContext: unknown;
  /** Original setWidget captured by the currently installed wrapper. */
  let originalSetWidget: ((...args: unknown[]) => unknown) | undefined;
  /** The wrapper currently installed on wrappedUi (if any). */
  let currentWrapper: ((...args: unknown[]) => unknown) | undefined;
  /** Disables observation on the current wrapper without touching forwarding. */
  let disableCurrentObservation: (() => void) | undefined;
  /** Bumped per installation; retained wrappers observe only their own generation. */
  let observerGeneration = 0;

  // ------------------------------------------------------------------
  // Widget observation (pending-input presence only)
  //
  // Each installation creates a fresh wrapper that permanently captures the
  // setWidget it replaced. Wrappers always forward to that captured original,
  // so foreign decorators installed around us and saved stale references keep
  // reaching the native UI even after cleanup; observation is disabled
  // per-wrapper on cleanup instead of breaking the forwarding chain.
  // ------------------------------------------------------------------

  const makeObserverWrapper = (
    original: (...args: unknown[]) => unknown,
    generation: number,
  ): ((...args: unknown[]) => unknown) => {
    let observing = true;
    disableCurrentObservation = () => {
      observing = false;
    };
    return function (this: unknown, ...args: unknown[]): unknown {
      // Local observation only: the known key and presence/absence of the
      // value. undefined clears; an array or factory marks pending. The
      // question text and controller are never inspected. Presence is
      // published only after native forwarding succeeds; a failed operation
      // downgrades to unknown.
      const observe = (value: boolean | null): void => {
        if (!observing || generation !== observerGeneration || !active
          || args[0] !== PENDING_QUESTIONS_WIDGET_KEY) return;
        try {
          pendingInput = value;
          emit();
        } catch {
          // Observation must never change the native call.
        }
      };
      let result: unknown;
      try {
        result = original.apply(this, args);
      } catch (error) {
        observe(null); // A failed native operation cannot verify presence.
        throw error;
      }
      observe(args[1] === undefined ? false : true);
      return result;
    };
  };

  const restoreObserver = (): void => {
    if (wrappedUi && currentWrapper) {
      let isOurs = false;
      try {
        isOurs = wrappedUi.setWidget === currentWrapper;
      } catch {
        isOurs = false; // A foreign throwing getter: ownership unverifiable.
      }
      if (isOurs) {
        try {
          wrappedUi.setWidget = originalSetWidget!;
        } catch {
          // Frozen UI: leave whatever is there; the host owns it from here.
        }
      }
      // Never replace a foreign property or decorator.
    }
    // Retained wrappers (foreign decorators, saved references) keep
    // forwarding to their captured original; only observation stops. This
    // runs even when the ownership check above was unverifiable.
    disableCurrentObservation?.();
    wrappedUi = undefined;
    originalSetWidget = undefined;
    currentWrapper = undefined;
    disableCurrentObservation = undefined;
  };

  const installObserver = (ctx: unknown): boolean => {
    let ui: unknown;
    try {
      ui = isRecord(ctx) ? (ctx as Record<string, unknown>).ui : undefined;
    } catch {
      restoreObserver(); // Replacement surface unavailable: the old observer is stale.
      return false; // A stale context getter may throw; observation unavailable.
    }
    if (!isRecord(ui)) {
      restoreObserver(); // Replacement surface unavailable: the old observer is stale.
      return false;
    }
    let candidate: unknown;
    try {
      candidate = (ui as Record<string, unknown>).setWidget;
    } catch {
      restoreObserver(); // A throwing getter: the surface is unavailable.
      return false;
    }
    if (typeof candidate !== "function") {
      restoreObserver(); // Replacement surface unavailable: the old observer is stale.
      return false;
    }
    if (ui === wrappedUi && currentWrapper) {
      if (candidate === currentWrapper) return true; // Still our wrapper: healthy.
      // Same object, but our wrapper was replaced by another callable
      // (including the original native): the confirmed state is no longer
      // verifiable. Disable/reset without overwriting the foreign property
      // (restoreObserver never writes when ownership is not ours).
      restoreObserver();
      pendingInput = null;
      return false;
    }
    restoreObserver(); // Release any prior object, only when still ours.
    // The observing surface changed: a new UI has not published the known key
    // yet, so confirmed presence from another surface is no longer verifiable.
    // Unknown until observed (or forever, if installation fails below).
    pendingInput = null;
    const original = candidate as (...args: unknown[]) => unknown;
    observerGeneration += 1;
    const wrapper = makeObserverWrapper(original, observerGeneration);
    try {
      ui.setWidget = wrapper;
    } catch {
      disableCurrentObservation?.(); // Not installed: must not observe.
      wrappedUi = undefined;
      originalSetWidget = undefined;
      currentWrapper = undefined;
      return false; // Frozen/hostile UI: pendingInput stays unknown (null).
    }
    // Confirm the assignment actually took: a hostile setter may ignore it or
    // a getter may return another callable without throwing. Unverifiable
    // means not installed; never overwrite the foreign property "restoring".
    let installed: unknown;
    try {
      installed = (ui as Record<string, unknown>).setWidget;
    } catch {
      installed = undefined; // A throwing readback: unverifiable.
    }
    if (installed !== wrapper) {
      disableCurrentObservation?.(); // Not installed: must not observe.
      wrappedUi = undefined;
      originalSetWidget = undefined;
      currentWrapper = undefined;
      return false; // Unverifiable install: pendingInput stays unknown (null).
    }
    wrappedUi = ui;
    originalSetWidget = original;
    currentWrapper = wrapper;
    return true;
  };

  /**
   * True unless a cached observed-clear question panel is still backed by a
   * live observer on the session's question-panel sink. When that proof fails
   * (the wrapper was replaced, or the sink resolves to another surface) the
   * cached clear is invalidated and unknown is published.
   */
  const peerQuestionStateUnknown = (): boolean => {
    if (pendingInput !== false) return true;
    try {
      if (wrappedUi && currentWrapper && isRecord(questionPanelContext)
        && questionPanelContext.ui === wrappedUi && wrappedUi.setWidget === currentWrapper) return false;
    } catch {
      // The live sink can no longer be verified.
    }
    pendingInput = null;
    emit();
    return true;
  };

  // ------------------------------------------------------------------
  // Socket transport (bounded status snapshots plus bounded control replies)
  // ------------------------------------------------------------------

  const nextSequence = (): number => {
    // Process-wide monotonic even across /reload incarnations sharing the
    // sticky state: never reuse or decrease a sequence another incarnation
    // already published.
    const sticky = readStickyState();
    if (sticky && sticky.bootstrap.instanceId === bootstrap.instanceId) {
      sequence = Math.max(sequence, sticky.sequence);
    }
    sequence += 1;
    return sequence;
  };

  /**
   * Sends pending diagnostics only while this process has nothing buffered on
   * the connection, so a control or status frame queues behind at most one of
   * them. Every completed write calls this again.
   */
  const pumpApplicationEvents = (): void => {
    const target = socket;
    if (!applicationEvents || !active || !target || connecting) return;
    while (!target.destroyed && !drainPending && target.writableLength === 0) {
      const lost = applicationEvents.lost;
      const event: ObservedEvent | undefined = lost > 0
        ? { event: "log.dropped", level: "warn", reason: "transport", count: lost, observedAt: Date.now() }
        : applicationEvents.events.shift();
      if (!event) return;
      applicationEvents.lost = 0;
      const restoreLoss = (): void => { applicationEvents.lost += lost || 1; };
      try {
        target.write(encodeFrame({
          version: 1,
          type: "application_event",
          instanceId: bootstrap.instanceId,
          generation: bootstrap.generation,
          event,
        }), (error) => {
          if (error) restoreLoss();
          else pumpApplicationEvents();
        });
      } catch {
        restoreLoss();
        return;
      }
    }
  };

  const releaseApplicationEvents = (): void => {
    unsubscribeApplicationEvents?.();
    unsubscribeApplicationEvents = undefined;
  };

  const subscribeApplicationEvents = (): void => {
    releaseApplicationEvents();
    if (!applicationEvents) return;
    unsubscribeApplicationEvents = observeApplicationEvents((event) => {
      if (isReceivingApplicationEvent()) return;
      applicationEvents.events.push(event);
      if (applicationEvents.events.length > MAX_PENDING_APPLICATION_EVENTS) {
        applicationEvents.events.shift();
        applicationEvents.lost += 1;
      }
      pumpApplicationEvents();
    });
  };

  const tryWriteFrame = (frame: string): boolean => {
    if (!socket) return false;
    let written: boolean;
    try {
      written = socket.write(frame, pumpApplicationEvents);
    } catch {
      // A synchronous write failure means the connection is gone; close it
      // rather than waiting for a drain that may never happen.
      try {
        socket.destroy();
      } catch {
        // Already unavailable.
      }
      return false;
    }
    if (!written) drainPending = true; // The frame is accepted; queued replies and the latest snapshot flush on drain.
    return true; // Accepted, including when buffered pending drain.
  };

  const tryWriteMessage = (message: SessionHostMessage): boolean => {
    try {
      return tryWriteFrame(encodeFrame(message));
    } catch {
      // All protocol fields are bounded; a failed encode is contained.
      return false;
    }
  };

  const rememberSpawnRequestId = (requestId: string): void => {
    recentSpawnRequestIds.delete(requestId);
    recentSpawnRequestIds.add(requestId);
    while (recentSpawnRequestIds.size > MAX_RECENT_SPAWN_REQUEST_IDS) {
      const oldest = recentSpawnRequestIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      recentSpawnRequestIds.delete(oldest);
    }
  };

  const settleSpawnCall = (
    requestId: string,
    pending: PendingSpawnCall,
    outcome: SessionSpawnOutcome,
  ): boolean => {
    if (pendingSpawnCalls.get(requestId) !== pending) return false;
    pendingSpawnCalls.delete(requestId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener("abort", pending.abortListener);
    }
    // A definite acknowledgement settles payload transfer: failed/started
    // removes the ownership handle (a started host already consumed the file).
    // Unknown sends retain inode-checked ownership through reconnect/reload
    // until terminal shutdown or process exit.
    if (sessionSpawnOutcomeKind(outcome) !== "unknown") {
      pending.discard();
      outstandingSpawnPayloads().delete(requestId);
    }
    rememberSpawnRequestId(requestId);
    try {
      pending.resolve(outcome);
    } catch {
      // A cancelled/stale model callback cannot affect the transport.
    }
    return true;
  };

  const settleSpawnCallsForConnection = (
    candidate: net.Socket,
    generation: number | undefined,
    outcome: SessionSpawnOutcome = "unknown",
  ): void => {
    for (const [requestId, pending] of [...pendingSpawnCalls]) {
      if (pending.socket === candidate && (generation === undefined || pending.generation === generation)) {
        settleSpawnCall(requestId, pending, outcome);
      }
    }
  };

  // Advertise and enforce the same capabilities before staging any payload.
  const routing = bootstrap.spawnRouting === SESSION_SPAWN_ROUTING_MODE;
  const canCreate = routing && bootstrap.spawnCreateWorkspace === SESSION_SPAWN_CREATE_WORKSPACE_MODE;
  const canClone = canCreate && bootstrap.spawnCloneWorkspace === SESSION_SPAWN_CLONE_WORKSPACE_MODE;

  const requestSessionSpawn = (input: SessionSpawnInput, signal?: AbortSignal): Promise<SessionSpawnOutcome> => {
    if (signal?.aborted || shutdownRequested || !active || connecting || !socket || socket.destroyed) {
      return Promise.resolve("failed"); // Definitely not sent: no child was requested.
    }
    if (pendingSpawnCalls.size >= MAX_CONCURRENT_SPAWN_REQUESTS) return Promise.resolve("failed");
    const payloadDir = bootstrap.payloadDir;
    if (typeof payloadDir !== "string" || payloadDir.length === 0) {
      // No host-owned payload namespace: withhold long-prompt delivery rather
      // than falling back to an inline (bounded) prompt frame.
      return Promise.resolve("failed");
    }

    let fields: SessionSpawnInput;
    try {
      const { workspace, title, prompt, host, kind, createWorkspace } = input;
      fields = { workspace, title, prompt, host, kind, createWorkspace: parseWorkspaceCreation(createWorkspace) };
    } catch {
      return Promise.resolve("failed");
    }
    if (typeof fields.prompt !== "string" || fields.prompt.length === 0 || fields.prompt.includes("\0")) {
      return Promise.resolve("failed");
    }
    const creation = fields.createWorkspace;
    const clone = typeof creation === "object";
    const routed = requiresRoutedSessionSpawn(fields);
    if ((routed && !routing) || (creation && !canCreate) || (clone && !canClone)) {
      return Promise.resolve("failed");
    }
    let staged: StagedSessionHostPayload;
    try {
      // JSON preserves the exact JavaScript text (including lone surrogates)
      // that a raw UTF-8 encoding would replace.
      staged = stageSessionHostPayload(payloadDir, JSON.stringify(fields.prompt));
    } catch {
      return Promise.resolve("failed"); // Nothing reached the wire.
    }
    const requestId = randomUUID();
    const requestCandidate: unknown = {
      version: 1,
      type: routed ? "spawn_routed_request" : "spawn_request",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      token: bootstrap.token,
      requestId,
      workspace: fields.workspace,
      title: fields.title,
      payload: staged.descriptor,
      ...(fields.host === undefined ? {} : { host: fields.host }),
      ...(fields.kind === undefined ? {} : { kind: fields.kind }),
      ...(creation === undefined ? {} : { createWorkspace: creation }),
    };
    const validated = parseSpawnRequest(requestCandidate);
    if (!validated) {
      staged.discard(); // Definitely not sent.
      return Promise.resolve("failed");
    }
    let frame: string;
    try {
      frame = encodeFrame(validated);
    } catch {
      staged.discard(); // Transport bounds reject before sending.
      return Promise.resolve("failed");
    }

    const candidate = socket;
    const generation = sessionGeneration;
    return new Promise<SessionSpawnOutcome>((resolve) => {
      let pending!: PendingSpawnCall;
      const timer = setTimeout(() => settleSpawnCall(requestId, pending, "unknown"), Math.max(
        0,
        clone
          ? options.cloneSpawnTimeoutMs ?? DEFAULT_SESSION_SPAWN_CLONE_TIMEOUT_MS
          : options.spawnTimeoutMs ?? DEFAULT_SESSION_SPAWN_TIMEOUT_MS,
      ));
      timer.unref?.();
      const abortListener = signal ? () => settleSpawnCall(requestId, pending, "unknown") : undefined;
      pending = {
        socket: candidate,
        generation,
        resolve,
        timer,
        discard: staged.discard,
        clone,
        ...(signal ? { signal } : {}),
        ...(abortListener ? { abortListener } : {}),
      };
      pendingSpawnCalls.set(requestId, pending);
      outstandingSpawnPayloads().set(requestId, staged.discard);
      if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted) {
        settleSpawnCall(requestId, pending, "failed"); // Still before the synchronous write.
        return;
      }
      if (!active || shutdownRequested || generation !== sessionGeneration || candidate !== socket || candidate.destroyed) {
        // Still before the write: the broker cannot have seen it.
        settleSpawnCall(requestId, pending, "failed");
        return;
      }
      // Once socket.write is accepted, cancellation/disconnect is unknown:
      // the host may already be reading or have created the child. Requests are
      // never replayed. The broker owns successful payload consumption; an
      // unread staged file stays until that host-owned namespace is released.
      // A synchronous write refusal accepted nothing, so its still-owned file
      // is discarded while the launch outcome stays conservatively unknown.
      if (!tryWriteFrame(frame)) {
        staged.discard();
        outstandingSpawnPayloads().delete(requestId);
        settleSpawnCall(requestId, pending, "unknown");
      }
    });
  };

  const hostsUnavailable = (reason: SessionHostsUnavailableReason): SessionHostsInspection =>
    Object.freeze({ outcome: "unavailable", reason });

  const settleHostsCall = (requestId: string, pending: PendingHostsCall, inspection: SessionHostsInspection): boolean => {
    if (pendingHostsCalls.get(requestId) !== pending) return false;
    pendingHostsCalls.delete(requestId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener("abort", pending.abortListener);
    recentHostsRequestIds.delete(requestId);
    recentHostsRequestIds.add(requestId);
    while (recentHostsRequestIds.size > MAX_RECENT_HOSTS_REQUEST_IDS) {
      const oldest = recentHostsRequestIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      recentHostsRequestIds.delete(oldest);
    }
    try {
      pending.resolve(inspection);
    } catch {
      // A cancelled/stale model callback cannot affect the transport.
    }
    return true;
  };

  const settleHostsCallsForConnection = (candidate: net.Socket, generation: number | undefined): void => {
    for (const [requestId, pending] of [...pendingHostsCalls]) {
      if (pending.socket === candidate && (generation === undefined || pending.generation === generation)) {
        settleHostsCall(requestId, pending, hostsUnavailable("disconnected"));
      }
    }
  };

  /**
   * One read-only SessionHosts inspection on the current authenticated
   * connection. Never connects, reconnects, launches, or retries; any timeout,
   * cancellation, disconnect, or malformed reply is "unavailable", which is
   * never a claim that no hosts exist.
   */
  const requestSessionHosts = (signal?: AbortSignal): Promise<SessionHostsInspection> => {
    if (signal?.aborted) return Promise.resolve(hostsUnavailable("cancelled"));
    if (bootstrap.sessionHosts !== SESSION_HOSTS_DISCOVERY_MODE || bootstrap.spawnRouting !== SESSION_SPAWN_ROUTING_MODE) {
      return Promise.resolve(hostsUnavailable("host-unavailable"));
    }
    if (shutdownRequested || !active || connecting || !socket || socket.destroyed) {
      return Promise.resolve(hostsUnavailable("not-connected"));
    }
    if (pendingHostsCalls.size >= MAX_CONCURRENT_HOSTS_REQUESTS) return Promise.resolve(hostsUnavailable("busy"));
    const requestId = randomUUID();
    const request = parseHostsRequest({
      version: 1,
      type: "hosts_request",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      token: bootstrap.token,
      requestId,
    });
    if (!request) return Promise.resolve(hostsUnavailable("protocol"));
    let frame: string;
    try {
      frame = encodeFrame(request);
    } catch {
      return Promise.resolve(hostsUnavailable("protocol"));
    }
    const candidate = socket;
    const generation = sessionGeneration;
    return new Promise<SessionHostsInspection>((resolve) => {
      let pending!: PendingHostsCall;
      const timer = setTimeout(
        () => settleHostsCall(requestId, pending, hostsUnavailable("timeout")),
        Math.max(0, options.hostsTimeoutMs ?? DEFAULT_SESSION_HOSTS_TIMEOUT_MS),
      );
      timer.unref?.();
      const abortListener = signal ? () => settleHostsCall(requestId, pending, hostsUnavailable("cancelled")) : undefined;
      pending = {
        socket: candidate,
        generation,
        assembler: new SessionHostsResultAssembler(requestId),
        resolve,
        timer,
        ...(signal ? { signal } : {}),
        ...(abortListener ? { abortListener } : {}),
      };
      pendingHostsCalls.set(requestId, pending);
      if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted) {
        settleHostsCall(requestId, pending, hostsUnavailable("cancelled"));
        return;
      }
      if (!active || shutdownRequested || generation !== sessionGeneration || candidate !== socket || candidate.destroyed) {
        settleHostsCall(requestId, pending, hostsUnavailable("not-connected"));
        return;
      }
      if (!tryWriteFrame(frame)) settleHostsCall(requestId, pending, hostsUnavailable("disconnected"));
    });
  };

  /** Routes one authenticated discovery page; false means the connection was closed for a protocol violation. */
  const processHostsResult = (candidate: net.Socket, generation: number, page: SessionHostHostsResult): boolean => {
    if (page.instanceId !== bootstrap.instanceId || page.generation !== bootstrap.generation
      || !tokenMatches(page.token, bootstrap.token)) {
      candidate.destroy();
      return false;
    }
    const pending = pendingHostsCalls.get(page.requestId);
    if (!pending) {
      if (recentHostsRequestIds.has(page.requestId)) return true; // Late page after timeout/cancellation.
      candidate.destroy();
      return false;
    }
    if (pending.socket !== candidate || pending.generation !== generation) {
      settleHostsCall(page.requestId, pending, hostsUnavailable("protocol"));
      candidate.destroy();
      return false;
    }
    const step = pending.assembler.accept(page);
    if (step.status === "pending") return true;
    if (step.status === "complete") {
      settleHostsCall(page.requestId, pending, Object.freeze({ outcome: "complete", snapshot: step.snapshot }));
      return true;
    }
    if (step.status === "unavailable") {
      settleHostsCall(page.requestId, pending, hostsUnavailable("host-unavailable"));
      return true;
    }
    // Out-of-order, inconsistent, duplicate, or over-bound pages: never partial.
    settleHostsCall(page.requestId, pending, hostsUnavailable("protocol"));
    candidate.destroy();
    return false;
  };

  // ------------------------------------------------------------------
  // SessionPeers / SessionSend messaging (issue #1020; opt-in grant only)
  // ------------------------------------------------------------------

  const rememberPeerRequestId = (requestId: string): void => {
    recentPeerRequestIds.delete(requestId);
    recentPeerRequestIds.add(requestId);
    while (recentPeerRequestIds.size > MAX_RECENT_PEER_REQUEST_IDS) {
      const oldest = recentPeerRequestIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      recentPeerRequestIds.delete(oldest);
    }
  };

  const settlePeerCall = (
    requestId: string,
    pending: PendingPeerCall,
    value: SessionPeerListing | SessionPeerResult,
  ): boolean => {
    if (pendingPeerCalls.get(requestId) !== pending) return false;
    pendingPeerCalls.delete(requestId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener("abort", pending.abortListener);
    rememberPeerRequestId(requestId);
    try {
      pending.resolve(value);
    } catch {
      // A cancelled/stale model callback cannot affect the transport.
    }
    return true;
  };

  /** After the write a lost send may have been delivered (unknown); a lost listing is unavailable. */
  const peerLost = (pending: PendingPeerCall): SessionPeerListing | SessionPeerResult =>
    pending.kind === "list" ? UNAVAILABLE_PEER_LISTING : "unknown";

  const settlePeerCallsForConnection = (candidate: net.Socket, generation: number | undefined): void => {
    for (const [requestId, pending] of [...pendingPeerCalls]) {
      if (pending.socket === candidate && (generation === undefined || pending.generation === generation)) {
        settlePeerCall(requestId, pending, peerLost(pending));
      }
    }
  };

  /**
   * The sender's exact current conversation, only when the host has (or will,
   * in stream order) observe that same tuple in an already-written status.
   */
  const provenSenderTuple = (): { sessionId: string; sessionEpoch: number } | undefined => {
    if (startupStatusPending || drainPending || !contextModeIsTui(currentContext)) return undefined;
    refreshNativeSession(currentContext);
    if (!nativeSession || !lastSnapshot || !snapshotQueued) return undefined;
    const observed = lastSnapshot.nativeSession;
    if (!observed || observed.sessionId !== nativeSession.sessionId || observed.epoch !== nativeSession.epoch) {
      return undefined;
    }
    return { sessionId: nativeSession.sessionId, sessionEpoch: nativeSession.epoch };
  };

  /**
   * One SessionPeers call on the current authenticated connection. Never
   * connects, reconnects, or retries. Before the write every failure is
   * definite (`unavailable`/`refused`); afterwards a deadline, cancellation,
   * or disconnect is `unknown` for a send and `unavailable` for a listing.
   */
  const requestPeerCall = (
    kind: "list" | "send",
    send: SessionPeerSend | undefined,
    signal: AbortSignal | undefined,
  ): Promise<SessionPeerListing | SessionPeerResult> => {
    const notSent: SessionPeerListing | SessionPeerResult = kind === "list" ? UNAVAILABLE_PEER_LISTING : "unavailable";
    try {
      if (signal?.aborted) return Promise.resolve(notSent);
    } catch {
      return Promise.resolve(notSent);
    }
    if (!messagingEnabled || isPiWorkerRuntime()) {
      return Promise.resolve(kind === "list" ? { outcome: "refused", peers: [] } : "refused");
    }
    if (shutdownRequested || shutdownInProgress || !active || connecting || !socket || socket.destroyed) {
      return Promise.resolve(notSent);
    }
    if (pendingPeerCalls.size >= MAX_CONCURRENT_PEER_REQUESTS) return Promise.resolve(notSent);
    const sender = provenSenderTuple();
    if (!sender) return Promise.resolve(notSent);
    const requestId = randomUUID();
    const base = {
      version: 1,
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      token: bootstrap.token,
      requestId,
      senderSessionId: sender.sessionId,
      senderSessionEpoch: sender.sessionEpoch,
    };
    const request = kind === "list"
      ? parsePeerListRequest({ ...base, type: "peer_list_request" })
      : parsePeerSendRequest({ ...base, type: "peer_send_request", send });
    if (!request) return Promise.resolve(kind === "list" ? UNAVAILABLE_PEER_LISTING : "refused");
    let frame: string;
    try {
      frame = encodeFrame(request);
    } catch {
      return Promise.resolve(kind === "list" ? UNAVAILABLE_PEER_LISTING : "refused");
    }
    const candidate = socket;
    const generation = sessionGeneration;
    return new Promise<SessionPeerListing | SessionPeerResult>((resolve) => {
      let pending!: PendingPeerCall;
      const timer = setTimeout(
        () => settlePeerCall(requestId, pending, peerLost(pending)),
        Math.max(0, options.peerTimeoutMs ?? DEFAULT_SESSION_PEER_TIMEOUT_MS),
      );
      timer.unref?.();
      const abortListener = signal ? () => settlePeerCall(requestId, pending, peerLost(pending)) : undefined;
      pending = {
        kind,
        socket: candidate,
        generation,
        resolve,
        timer,
        assembler: kind === "list" ? new SessionPeerListAssembler(requestId) : undefined,
        ...(signal ? { signal } : {}),
        ...(abortListener ? { abortListener } : {}),
      };
      pendingPeerCalls.set(requestId, pending);
      if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted || !active || shutdownRequested || generation !== sessionGeneration
        || candidate !== socket || candidate.destroyed) {
        settlePeerCall(requestId, pending, notSent); // Still before the write.
        return;
      }
      // A synchronous write refusal accepted nothing.
      if (!tryWriteFrame(frame)) settlePeerCall(requestId, pending, notSent);
    });
  };

  const messagingClient: SessionPeerClient = Object.freeze({
    peers: (signal?: AbortSignal): Promise<SessionPeerListing> =>
      requestPeerCall("list", undefined, signal) as Promise<SessionPeerListing>,
    send: (input: SessionPeerSend, signal?: AbortSignal): Promise<SessionPeerResult> => {
      let candidate: unknown;
      try {
        // Copy exactly the three contract fields once; extra caller keys never reach the wire.
        candidate = { hostId: input.hostId, sessionId: input.sessionId, message: input.message };
      } catch {
        return Promise.resolve("refused");
      }
      if (!isSessionPeerSend(candidate)) return Promise.resolve("refused");
      return requestPeerCall("send", candidate, signal) as Promise<SessionPeerResult>;
    },
  });

  /** Routes one authenticated list page or send result; false means the connection was closed. */
  const processPeerResult = (
    candidate: net.Socket,
    generation: number,
    message: SessionHostPeerListResult | SessionHostPeerSendResult,
  ): boolean => {
    if (message.instanceId !== bootstrap.instanceId || message.generation !== bootstrap.generation
      || !tokenMatches(message.token, bootstrap.token)) {
      candidate.destroy();
      return false;
    }
    const pending = pendingPeerCalls.get(message.requestId);
    if (!pending) {
      if (recentPeerRequestIds.has(message.requestId)) return true; // Late reply after timeout/cancellation.
      candidate.destroy();
      return false;
    }
    const expectedKind = message.type === "peer_list_result" ? "list" : "send";
    if (pending.socket !== candidate || pending.generation !== generation || pending.kind !== expectedKind) {
      settlePeerCall(message.requestId, pending, peerLost(pending));
      candidate.destroy();
      return false;
    }
    if (message.type === "peer_send_result") {
      settlePeerCall(message.requestId, pending, message.result);
      return true;
    }
    const step = pending.assembler!.accept(message);
    if (step.status === "pending") return true;
    if (step.status === "done") {
      settlePeerCall(message.requestId, pending, step.listing);
      return true;
    }
    // Out-of-order, inconsistent, or over-bound pages: never a partial listing.
    settlePeerCall(message.requestId, pending, UNAVAILABLE_PEER_LISTING);
    candidate.destroy();
    return false;
  };

  /** Writes one bounded control reply, queueing behind backpressure within the shared bound. */
  const sendControlReply = (candidate: net.Socket, generation: number, frame: string): void => {
    if (!active || candidate.destroyed || generation !== sessionGeneration || candidate !== socket) return;
    if (drainPending) {
      if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
        candidate.destroy(); // Never grow an unbounded reply queue.
        return;
      }
      renameAckQueue.push(frame);
      return;
    }
    if (!tryWriteFrame(frame)) candidate.destroy();
  };

  const rememberPeerDelivery = (ack: SessionHostPeerDeliverResult): void => {
    recentPeerDeliveries.delete(ack.requestId);
    recentPeerDeliveries.set(ack.requestId, ack);
    while (recentPeerDeliveries.size > MAX_RECENT_PEER_DELIVERIES) {
      const oldest = recentPeerDeliveries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      recentPeerDeliveries.delete(oldest);
    }
  };

  /**
   * One authenticated host-originated delivery. The exact current conversation
   * is proved at write (see ./session-peer-pi); a replayed request id is
   * answered from its recorded result and never handed to Pi twice.
   */
  const processPeerDeliver = (
    candidate: net.Socket,
    generation: number,
    request: SessionHostPeerDeliverRequest,
  ): void => {
    if (!active || candidate.destroyed || generation !== sessionGeneration || candidate !== socket) return;
    if (request.instanceId !== bootstrap.instanceId
      || request.generation !== bootstrap.generation
      || !tokenMatches(request.token, bootstrap.token)) {
      candidate.destroy(); // Wrong capability or identity is a protocol failure.
      return;
    }
    const replay = recentPeerDeliveries.get(request.requestId);
    if (replay) {
      if (replay.expectedSessionId !== request.expectedSessionId
        || replay.expectedSessionEpoch !== request.expectedSessionEpoch) {
        candidate.destroy();
        return;
      }
      try {
        sendControlReply(candidate, generation, encodeFrame(replay));
      } catch {
        candidate.destroy();
      }
      return;
    }
    if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
      candidate.destroy(); // Never deliver without bounded reply capacity.
      return;
    }
    const ctx = currentContext;
    const owns = (): boolean => active && !candidate.destroyed && generation === sessionGeneration
      && candidate === socket && currentContext === ctx;
    const result = deliverSessionPeerMessageToPi(pi, request.envelope, {
      owns,
      shuttingDown: () => shutdownRequested || shutdownInProgress,
      humanInputPending: () => inputSurface || pendingInput === true,
      // Unknown, or no longer verifiably observed, question-panel state is never clear.
      humanInputUnknown: peerQuestionStateUnknown,
      provesConversation: () => {
        if (!owns() || !contextModeIsTui(ctx)) return false;
        const live = readNativeSession(ctx);
        return owns() && live !== undefined && live.sessionId === request.expectedSessionId
          && nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch);
      },
    });
    const ack: SessionHostPeerDeliverResult = {
      version: 1,
      type: "peer_deliver_result",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      requestId: request.requestId,
      expectedSessionId: request.expectedSessionId,
      expectedSessionEpoch: request.expectedSessionEpoch,
      result,
    };
    rememberPeerDelivery(ack);
    let frame: string;
    try {
      frame = encodeFrame(ack);
    } catch {
      candidate.destroy();
      return;
    }
    sendControlReply(candidate, generation, frame);
  };

  const flushQueuedRenameAcks = (candidate: net.Socket, generation: number): boolean => {
    if (!active || generation !== sessionGeneration || candidate !== socket) return false;
    while (renameAckQueue.length > 0) {
      const frame = renameAckQueue.shift()!;
      if (!tryWriteFrame(frame)) {
        candidate.destroy();
        return false;
      }
      // write(false) accepts this frame but asks us to stop until another drain.
      if (drainPending) return false;
    }
    return true;
  };

  const teardownSocket = (): void => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    connecting = false;
    drainPending = false;
    snapshotQueued = false;
    renameAckQueue.length = 0;
    inboundBuffer = Buffer.alloc(0);
    if (socket) {
      const stale = socket;
      settleSpawnCallsForConnection(stale, undefined, "unknown");
      settleHostsCallsForConnection(stale, undefined);
      settlePeerCallsForConnection(stale, undefined);
      socket = undefined;
      stale.removeAllListeners();
      try {
        stale.destroy();
      } catch {
        // Already gone.
      }
    }
  };

  const scheduleReconnect = (): void => {
    if (!active || shutdownRequested || reconnectTimer || socket || connecting) return;
    if (reconnectAttempts >= maxReconnectAttempts) return; // Finite: give up until the next session_start.
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectSocket();
    }, reconnectDelayMs);
    reconnectTimer.unref?.();
  };

  const connectSocket = (): void => {
    teardownSocket();
    if (!active || shutdownRequested) return;
    const generation = sessionGeneration;
    let candidate: net.Socket;
    try {
      candidate = options.connectSocket?.(bootstrap.socketPath) ?? net.connect(bootstrap.socketPath);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = candidate;
    connecting = true;
    try {
      options.onSocket?.(candidate);
    } catch {
      // A seam failure must not affect the transport.
    }
    candidate.unref?.();
    // Bound the connection attempt so a wedged listener cannot hold the
    // session open. Incoming bytes are parsed below under the shared cap.
    candidate.resume();
    candidate.setTimeout(CONNECT_TIMEOUT_MS);
    candidate.on("timeout", () => {
      candidate.destroy();
    });
    candidate.on("connect", () => {
      if (generation !== sessionGeneration || !active || candidate !== socket) return; // Stale callback.
      connecting = false;
      const firstConnection = !connectedOnce;
      connectedOnce = true;
      // The retry budget is NOT reset here: an accept-then-close broker must
      // not mint fresh attempts forever. installSession resets it instead.
      candidate.setTimeout(0);
      const hello: SessionHostHello = {
        version: 1,
        type: "hello",
        instanceId: bootstrap.instanceId,
        generation: bootstrap.generation,
        token: bootstrap.token,
        // Messaging is advertised only under the host's opt-in grant, so the
        // broker never sends a delivery a non-messaging incarnation refuses.
        capabilities: messagingEnabled
          ? [ACTIVITY_CENSUS_CAPABILITY, SESSION_MESSAGING_CAPABILITY]
          : [ACTIVITY_CENSUS_CAPABILITY],
      };
      if (!tryWriteMessage(hello)) return;
      if (firstConnection && lastSnapshot && !drainPending) {
        // The first connection may be established after the authoritative
        // first status was built while still connecting; deliver that exact
        // snapshot once. A reconnect never replays it (the registration
        // retains its sequence and would reject an unchanged duplicate).
        snapshotQueued = tryWriteMessage(lastSnapshot);
      }
      // A safe reconnect never replays the pre-disconnect snapshot: the host's
      // registration already retains its last sequence, and an unchanged replay
      // would be rejected as non-monotonic. Instead, re-run the coalesced
      // authoritative owning-source refresh and publish a genuinely fresh
      // snapshot (or let the host's own reconnect request do so). The pass is a
      // no-op while every source is already complete and known.
      if (startupStatusPending || firstConnection) return; // Startup/initial delivery owns the first status.
      void (async () => {
        try {
          await refreshOwnedActivityIntent();
        } catch {
          // A failed read stays truthful unknown; emit whatever is observable.
        }
        if (!active || shutdownRequested || generation !== sessionGeneration
          || candidate !== socket || startupStatusPending) return;
        syncOwnedActivity();
        applyReadiness(probeReadiness(currentContext));
        // Force one freshly sequenced frame even when the rebuilt values match
        // the pre-disconnect cache: the host registration must observe a newer
        // sequence than it already retained, and the frame is still built from
        // the actual post-refresh readiness/owning-source state.
        emit(true);
      })();
    });
    candidate.on("drain", () => {
      if (!drainPending || generation !== sessionGeneration || !active || candidate !== socket) return;
      drainPending = false;
      if (renameAckQueue.length > 0 && !flushQueuedRenameAcks(candidate, generation)) return;
      // Status backpressure retains only the latest snapshot; flush it once,
      // and never retransmit a snapshot already queued in the buffer.
      if (!lastSnapshot || snapshotQueued) return;
      snapshotQueued = tryWriteMessage(lastSnapshot);
    });
    candidate.on("data", (chunk: Buffer) => {
      processInbound(candidate, generation, chunk);
    });
    candidate.on("error", () => {
      // 'close' follows and drives the bounded reconnect decision.
    });
    candidate.on("close", () => {
      candidate.setTimeout(0);
      if (candidate !== socket) return;
      settleSpawnCallsForConnection(candidate, generation, "unknown");
      settleHostsCallsForConnection(candidate, generation);
      settlePeerCallsForConnection(candidate, generation);
      socket = undefined;
      connecting = false;
      drainPending = false;
      renameAckQueue.length = 0;
      inboundBuffer = Buffer.alloc(0);
      if (generation === sessionGeneration && active) scheduleReconnect();
    });
  };

  // ------------------------------------------------------------------
  // State and emission
  // ------------------------------------------------------------------

  const clearStartupCoordination = (): void => {
    if (startupDeadline) {
      clearTimeout(startupDeadline);
      startupDeadline = undefined;
    }
    try {
      unsubscribeRestore?.();
    } catch {
      // Listener detach is best effort; the coordination state is process-local.
    }
    unsubscribeRestore = undefined;
    startupStatusPending = false;
    startupFinishing = false;
    const waiters = startupWaiters.splice(0);
    for (const resolve of waiters) {
      try {
        resolve();
      } catch {
        // A request waiter's Promise machinery is outside the reporter contract.
      }
    }
  };

  /** Resolve after the first authoritative loaded status has been emitted. */
  const waitForStartupAuthoritative = (): Promise<void> => {
    if (!startupStatusPending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      startupWaiters.push(resolve);
    });
  };

  /**
   * Emit the FIRST authoritative loaded status. Readiness is probed from the
   * actual current context and the activity-intent counts are read only after
   * the awaited authoritative refresh plus the gate's restore boundary, so a
   * restored conversation with no current work publishes actual idle/zero.
   */
  const finishStartup = (): void => {
    if (!startupStatusPending || startupFinishing) return;
    startupFinishing = true;
    const generation = sessionGeneration;
    void (async () => {
      // The pre-restore pass ran before the gate's association restore. Run
      // ONE final explicit owning-source pass now, at the true restored
      // boundary, so a restored idle/zero or restored current work is observed
      // from the source's own post-restore state before the first Ready frame.
      try {
        await refreshOwnedActivityIntent();
      } catch {
        // A failed read stays truthful unknown; never infer zero.
      }
      if (!startupStatusPending || !active || shutdownRequested || generation !== sessionGeneration) {
        startupFinishing = false;
        return;
      }
      const waiters = startupWaiters;
      startupWaiters = [];
      clearStartupCoordination();
      syncOwnedActivity();
      // An explicit lifecycle/tool event observed while the authoritative
      // startup pass was settling is real current work; never overwrite it
      // with a possibly stale idle probe. With no such event, probe readiness.
      const eventObserved = busy === true || activity.length > 0;
      if (!eventObserved) applyReadiness(probeReadiness(currentContext));
      emit();
      // Request handlers waiting on startup now rebuild their own fresh
      // correlated snapshot (including another explicit read).
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // A request waiter's Promise machinery is outside this contract.
        }
      }
    })();
  };

  const restoreMatchesStartup = (): boolean => {
    const state = restoreCoordinationState(false);
    if (!state || state.epoch <= startupRestoreBaseline) return false;
    if (state.sessionId !== undefined && startupRestoreSessionId !== undefined
      && state.sessionId !== startupRestoreSessionId) return false;
    return true;
  };

  /** Build one complete status snapshot with a fresh monotonic sequence. */
  const createSnapshot = (): SessionHostStatus => ({
    version: 1,
    type: "status",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    sequence: nextSequence(),
    busy,
    pendingInput,
    inputSurface,
    backgroundTasks,
    backgroundShells,
    activeTasks,
    activeShells,
    activity: [...activity],
    // Model display metadata is published only under the messaging opt-in.
    ...(messagingEnabled ? { model: readPiModelId(currentContext) } : {}),
    ...(messagingEnabled && nativeSession && explicitSessionName ? { explicitSessionName: true as const } : {}),
    nativeSession: nativeSession ? { ...nativeSession } : null,
  });

  /**
   * Wait for this exact session's gate restore to settle. The gate hook begins
   * after this reporter's hook resolves; one macrotask of slack lets that
   * synchronous begin marker land. The single fallback deadline prevents a
   * permanently latched first status if the gate path is unavailable.
   */
  const awaitStartupRestore = (): void => {
    const generation = sessionGeneration;
    const waiting = (): boolean => startupStatusPending
      && active && !shutdownRequested && generation === sessionGeneration;
    const state = restoreCoordinationState(false);
    if (state?.phase === "in-progress" && restoreMatchesStartup()) {
      if (startupDeadline === undefined) {
        startupDeadline = setTimeout(() => {
          startupDeadline = undefined;
          if (waiting()) finishStartup();
        }, STARTUP_RESTORE_DEADLINE_MS);
        startupDeadline.unref?.();
      }
      if (unsubscribeRestore === undefined) {
        unsubscribeRestore = subscribeSessionHostRestore(() => {
          const current = restoreCoordinationState(false);
          if (current?.phase === "complete" && restoreMatchesStartup() && waiting()) finishStartup();
        });
      }
      return;
    }
    if (state?.phase === "complete" && restoreMatchesStartup()) {
      finishStartup();
      return;
    }
    setImmediate(() => {
      if (!waiting()) return;
      const current = restoreCoordinationState(false);
      if (current?.phase === "in-progress" && restoreMatchesStartup()) {
        awaitStartupRestore();
        return;
      }
      // No gate restore phase is present (for example a standalone reporter
      // harness): the authoritative source refresh was the only boundary.
      finishStartup();
    });
  };

  const emit = (force = false): void => {
    if (!active || shutdownRequested) return;
    // The first loaded status is emitted only by finishStartup after the
    // authoritative refresh and this session's restore boundary; later events
    // may update local state meanwhile without publishing a premature Ready.
    if (startupStatusPending) return;
    if (!force && lastSnapshot
      && lastSnapshot.busy === busy
      && lastSnapshot.pendingInput === pendingInput
      && lastSnapshot.inputSurface === inputSurface
      && (lastSnapshot.backgroundTasks ?? null) === backgroundTasks
      && (lastSnapshot.backgroundShells ?? null) === backgroundShells
      && (lastSnapshot.activeTasks ?? null) === activeTasks
      && (lastSnapshot.activeShells ?? null) === activeShells
      && lastSnapshot.activity.join("\u0000") === activity.join("\u0000")
      && (!messagingEnabled || (lastSnapshot.model ?? null) === readPiModelId(currentContext))
      && (!messagingEnabled || (lastSnapshot.explicitSessionName === true) === (nativeSession !== null && explicitSessionName))
      && JSON.stringify(lastSnapshot.nativeSession ?? null) === JSON.stringify(nativeSession)) {
      return; // Unchanged: no new frame.
    }
    const snapshot = createSnapshot();
    lastSnapshot = snapshot;
    snapshotQueued = false;
    writeStickyState({ bootstrap, sequence, sessionEpoch, nativeSessionId, nativePersistence: nativePersistenceTracker.snapshot(), shutdownRequested, teardown });
    // While backpressured nothing more is queued: the latest snapshot is
    // retained in lastSnapshot and flushes once on drain.
    if (socket && !connecting && !drainPending) {
      snapshotQueued = tryWriteMessage(snapshot);
    }
  };

  /** Mirror both process-local channels into the next status frame. */
  const syncOwnedActivity = (): void => {
    const owned = ownedActivitySnapshot();
    backgroundTasks = owned.backgroundTasks;
    backgroundShells = owned.backgroundShells;
    const active = activeActivitySnapshot();
    activeTasks = active.activeTasks;
    activeShells = active.activeShells;
  };

  // Event-driven only: the registry notifies on a real ownership change, so no
  // timer or polling ever runs. A late reload event is fenced by `active`.
  const unsubscribeOwnedActivity = subscribeOwnedActivity(() => {
    if (!active) return;
    syncOwnedActivity();
    emit();
  });

  const refreshNativeSession = (
    ctx: unknown,
    epochAlreadyAdvanced = false,
    emitUpdate = true,
  ): NativeSessionRead | undefined => {
    currentContext = ctx;
    const read = readNativeSession(ctx);
    if (!read) {
      nativeSession = null;
      if (emitUpdate) emit();
      return undefined;
    }
    if (nativeSessionId !== read.sessionId) {
      if (!epochAlreadyAdvanced) sessionEpoch += 1;
      nativeSessionId = read.sessionId;
    }
    explicitSessionName = read.storedName !== undefined;
    nativeSession = {
      sessionId: read.sessionId,
      epoch: Math.max(1, sessionEpoch),
      name: read.displayName,
      persistence: nativePersistenceTracker.observe(read.sessionId, readNativePersistence(ctx, read.sessionId))?.persistence ?? "unknown",
      ...(read.currentFile === undefined ? {} : { currentFile: read.currentFile }),
    };
    if (sessionEpoch < 1) sessionEpoch = nativeSession.epoch;
    writeStickyState({ bootstrap, sequence, sessionEpoch, nativeSessionId, nativePersistence: nativePersistenceTracker.snapshot(), shutdownRequested, teardown });
    if (emitUpdate) emit();
    return read;
  };

  const scheduleStoredUserRefresh = (): void => {
    if (pendingStoredUserRefresh) return; // Coalesce same-turn user messages.
    const generation = sessionGeneration;
    // Pi 1.0.4 dispatches message_end before appending the message entry. Defer
    // one turn so this reads the persisted native SessionManager entries, not
    // event payload text, while still updating during a long first response.
    pendingStoredUserRefresh = setImmediate(() => {
      pendingStoredUserRefresh = undefined;
      if (!active || generation !== sessionGeneration) return;
      try {
        if (contextModeIsTui(currentContext)) refreshNativeSession(currentContext);
      } catch {
        // A transient persistence/context failure leaves metadata unknown until the next public refresh.
      }
    });
  };

  const nativeTuple = (): { sessionId: string | null; sessionEpoch: number | null } => ({
    sessionId: nativeSession?.sessionId ?? null,
    sessionEpoch: nativeSession?.epoch ?? null,
  });

  const sendRenameAck = (
    candidate: net.Socket,
    generation: number,
    request: SessionHostRenameRequest,
    outcome: SessionHostRenameAck["outcome"],
    reason: SessionHostRenameAck["reason"],
  ): void => {
    if (!active || generation !== sessionGeneration || candidate !== socket) return;
    const tuple = nativeTuple();
    const ack: SessionHostRenameAck = {
      version: 1,
      type: "rename_result",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      requestId: request.requestId,
      expectedSessionId: request.expectedSessionId,
      expectedSessionEpoch: request.expectedSessionEpoch,
      ...tuple,
      outcome,
      reason,
    };
    let frame: string;
    try {
      frame = encodeFrame(ack);
    } catch {
      candidate.destroy();
      return;
    }
    if (drainPending) {
      if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
        candidate.destroy(); // Never grow an unbounded acknowledgement queue.
        return;
      }
      renameAckQueue.push(frame);
      return;
    }
    if (!tryWriteFrame(frame)) candidate.destroy();
  };

  const sendShutdownAck = (candidate: net.Socket, generation: number, ack: SessionHostShutdownAck): void => {
    if (!active || candidate.destroyed || generation !== sessionGeneration || candidate !== socket) return;
    const cached = recentShutdownRequests.get(ack.requestId);
    if (cached
      && cached.expectedSessionId === ack.expectedSessionId
      && cached.expectedSessionEpoch === ack.expectedSessionEpoch) cached.ack = ack;
    let frame: string;
    try {
      frame = encodeFrame(ack);
    } catch {
      candidate.destroy();
      return;
    }
    if (drainPending) {
      if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
        candidate.destroy();
        return;
      }
      renameAckQueue.push(frame);
      return;
    }
    if (!tryWriteFrame(frame)) candidate.destroy();
  };

  const sendShutdownResult = (
    candidate: net.Socket,
    generation: number,
    request: SessionHostShutdownRequest,
    outcome: SessionHostShutdownAck["outcome"],
    reason: SessionHostShutdownAck["reason"],
  ): void => {
    const ack: SessionHostShutdownAck = {
      version: 1,
      type: "shutdown_result",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      requestId: request.requestId,
      expectedSessionId: request.expectedSessionId,
      expectedSessionEpoch: request.expectedSessionEpoch,
      outcome,
      reason,
    };
    sendShutdownAck(candidate, generation, ack);
  };

  const rememberShutdownRequest = (request: SessionHostShutdownRequest): boolean => {
    if (recentShutdownRequests.has(request.requestId)) return false;
    recentShutdownRequests.set(request.requestId, {
      expectedSessionId: request.expectedSessionId,
      expectedSessionEpoch: request.expectedSessionEpoch,
    });
    if (recentShutdownRequests.size > MAX_RECENT_SHUTDOWN_REQUEST_IDS) {
      const oldest = recentShutdownRequests.keys().next().value as string | undefined;
      if (oldest) recentShutdownRequests.delete(oldest);
    }
    return true;
  };

  const rememberActivityRequest = (requestId: string): boolean => {
    if (recentActivityRequestIds.has(requestId)) return false;
    recentActivityRequestIds.add(requestId);
    if (recentActivityRequestIds.size > MAX_RECENT_ACTIVITY_REQUEST_IDS) {
      const oldest = recentActivityRequestIds.values().next().value as string | undefined;
      if (oldest) recentActivityRequestIds.delete(oldest);
    }
    return true;
  };

  const sendActivityResult = (
    candidate: net.Socket,
    generation: number,
    result: SessionHostActivityResult,
  ): void => {
    if (!active || shutdownRequested || candidate.destroyed
      || generation !== sessionGeneration || candidate !== socket) return;
    let frame: string;
    try {
      frame = encodeFrame(result);
    } catch {
      candidate.destroy();
      return;
    }
    if (drainPending) {
      if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
        candidate.destroy(); // Never grow an unbounded reply queue.
        return;
      }
      renameAckQueue.push(frame);
      return;
    }
    if (!tryWriteFrame(frame)) candidate.destroy();
  };

  /**
   * One authenticated request for a complete freshly observed status. The
   * response is never built from `lastSnapshot` or the reporter's cached
   * aggregate: after the startup authority fence and an awaited explicit
   * owning-source refresh, readiness is probed from the actual current
   * context and the activity counts are read from the owning-source registry
   * at that moment. Work that starts or settles while this read is in flight
   * is visible to the completed build; a session change replies stale-session
   * instead of replacing the host's row with another conversation's state.
   */
  const processActivityRequest = (
    candidate: net.Socket,
    generation: number,
    request: SessionHostActivityRequest,
  ): void => {
    if (!active || shutdownRequested || generation !== sessionGeneration || candidate !== socket) return;
    if (request.instanceId !== bootstrap.instanceId
      || request.generation !== bootstrap.generation
      || !tokenMatches(request.token, bootstrap.token)) {
      candidate.destroy(); // Wrong capability or identity is a protocol failure.
      return;
    }
    if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
      candidate.destroy(); // No bounded reply capacity: never silently drop.
      return;
    }
    if (pendingActivityRequestIds.size >= MAX_CONCURRENT_ACTIVITY_REQUESTS) {
      // A bounded read-only request may be ignored: the broker settles it as a
      // truthful timeout without retiring the channel. Never grow unbounded
      // work while an authoritative startup fence is still settling.
      return;
    }
    if (!rememberActivityRequest(request.requestId)) return; // Replay: never re-run a read twice.
    pendingActivityRequestIds.add(request.requestId);
    void (async () => {
      try {
        await waitForStartupAuthoritative();
        if (!active || shutdownRequested || generation !== sessionGeneration || candidate !== socket) return;
        let refreshed = true;
        try {
          await refreshOwnedActivityIntent();
        } catch {
          refreshed = false; // A failed read is truthful unknown, never cached success.
        }
        if (!active || shutdownRequested || generation !== sessionGeneration || candidate !== socket) return;
        const ctx = currentContext;
        // Re-read the exact current native tuple from the live context. A
        // session change during the awaited refresh makes this reply stale.
        refreshNativeSession(ctx, false, false);
        const observed = nativeTuple();
        const expectedMatches = request.expectedSessionId === null
          || (observed.sessionId === request.expectedSessionId
            && observed.sessionEpoch === request.expectedSessionEpoch);
        if (!refreshed || !expectedMatches) {
          sendActivityResult(candidate, generation, {
            version: 1,
            type: "activity_result",
            instanceId: bootstrap.instanceId,
            generation: bootstrap.generation,
            requestId: request.requestId,
            outcome: expectedMatches ? "unavailable" : "stale-session",
            observedSessionId: observed.sessionId,
            observedSessionEpoch: observed.sessionEpoch,
          });
          return;
        }
        syncOwnedActivity();
        // This is an authoritative census, not an ordinary lifecycle
        // notification: a failed/unavailable readiness read must report
        // unknown rather than certifying cached busy/activity. Ordinary
        // agent_settled behavior keeps its existing cached-busy semantics.
        const readiness = probeReadiness(ctx);
        if (readiness === "unknown") {
          busy = null;
          activity = [];
        } else {
          applyReadiness(readiness);
        }
        const snapshot = createSnapshot();
        if (snapshot.sequence <= request.afterSequence) {
          // Defensive: the fresh build always advances the shared sequence.
          sendActivityResult(candidate, generation, {
            version: 1,
            type: "activity_result",
            instanceId: bootstrap.instanceId,
            generation: bootstrap.generation,
            requestId: request.requestId,
            outcome: "unavailable",
            observedSessionId: observed.sessionId,
            observedSessionEpoch: observed.sessionEpoch,
          });
          return;
        }
        // Commit the fresh snapshot as the latest local/sticky state without
        // also pushing it as an ordinary status: the correlated result is the
        // one authoritative delivery, and the registration sequence stays
        // monotonic for both paths.
        lastSnapshot = snapshot;
        // The correlated result carries this exact snapshot. Mark it queued so
        // a later drain can never re-send lastSnapshot as an ordinary status
        // with the same sequence (which the broker would reject as
        // non-monotonic and close the authenticated connection). This holds
        // whether sendActivityResult writes directly or queues behind existing
        // backpressure. A genuinely newer emit() resets this flag itself.
        snapshotQueued = true;
        writeStickyState({ bootstrap, sequence, sessionEpoch, nativeSessionId, nativePersistence: nativePersistenceTracker.snapshot(), shutdownRequested, teardown });
        sendActivityResult(candidate, generation, {
          version: 1,
          type: "activity_result",
          instanceId: bootstrap.instanceId,
          generation: bootstrap.generation,
          requestId: request.requestId,
          outcome: "complete",
          status: snapshot,
          observedSessionId: observed.sessionId,
          observedSessionEpoch: observed.sessionEpoch,
        });
      } finally {
        pendingActivityRequestIds.delete(request.requestId);
      }
    })();
  };

  const processShutdownRequest = (
    candidate: net.Socket,
    generation: number,
    request: SessionHostShutdownRequest,
  ): void => {
    if (!active || candidate.destroyed || generation !== sessionGeneration || candidate !== socket) return;
    if (request.instanceId !== bootstrap.instanceId
      || request.generation !== bootstrap.generation
      || !tokenMatches(request.token, bootstrap.token)) {
      candidate.destroy(); // Wrong capability or identity is a protocol failure.
      return;
    }
    if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
      candidate.destroy(); // Do not request shutdown without bounded reply capacity.
      return;
    }
    const recent = recentShutdownRequests.get(request.requestId);
    if (recent) {
      if (recent.expectedSessionId !== request.expectedSessionId
        || recent.expectedSessionEpoch !== request.expectedSessionEpoch) {
        candidate.destroy(); // Reusing an ID for a different session tuple is a protocol violation.
        return;
      }
      if (recent.ack) sendShutdownAck(candidate, generation, recent.ack);
      return; // Pending or completed replay never repeats public side effects.
    }
    if (shutdownInProgress || pendingShutdownRequestIds.size >= MAX_CONCURRENT_SHUTDOWN_REQUESTS) {
      candidate.destroy(); // Never silently discard an authenticated shutdown command.
      return;
    }
    rememberShutdownRequest(request);
    pendingShutdownRequestIds.add(request.requestId);
    shutdownInProgress = true;
    void completeShutdownRequest(candidate, generation, request);
  };

  /**
   * The public shutdown request. Its identity, session, capability, idleness, and
   * public-API admission stays byte-for-byte synchronous. The host's existing grace
   * window and POSIX fallback stay the only bounds on the stop.
   */
  const completeShutdownRequest = async (
    candidate: net.Socket,
    generation: number,
    request: SessionHostShutdownRequest,
  ): Promise<void> => {
    try {
      const ownsTransport = (): boolean => active && !candidate.destroyed
        && generation === sessionGeneration && candidate === socket;
      const reject = (reason: SessionHostShutdownAck["reason"]): void => {
        sendShutdownResult(candidate, generation, request, "rejected", reason);
      };
      if (shutdownRequested) {
        reject("already-requested");
        return;
      }

      const ctx = currentContext;
      if (!isRecord(ctx) || !ownsTransport()) {
        reject("unavailable");
        return;
      }
      if (!contextModeIsTui(ctx)) {
        if (ownsTransport()) reject("unavailable");
        return;
      }
      if (currentContext !== ctx || !ownsTransport()) return;

      const current = readNativeSession(ctx);
      if (!ownsTransport()) return;
      if (currentContext !== ctx) {
        reject("stale-session");
        return;
      }
      if (!current || !nativeSession) {
        reject("unavailable");
        return;
      }
      if (current.sessionId !== request.expectedSessionId
        || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) {
        reject("stale-session");
        return;
      }

      let isIdle: unknown;
      try {
        isIdle = ctx.isIdle;
      } catch {
        if (ownsTransport() && currentContext === ctx) reject("unavailable");
        return;
      }
      if (!ownsTransport() || currentContext !== ctx) return;
      if (typeof isIdle !== "function") {
        reject("unavailable");
        return;
      }
      let idle: unknown;
      try {
        idle = isIdle.call(ctx);
      } catch {
        if (ownsTransport() && currentContext === ctx) reject("unavailable");
        return;
      }
      if (!ownsTransport() || currentContext !== ctx) return;
      if (typeof idle !== "boolean") {
        reject("unavailable");
        return;
      }

      let shutdown: unknown;
      try {
        shutdown = ctx.shutdown;
      } catch {
        if (ownsTransport() && currentContext === ctx) reject("unavailable");
        return;
      }
      if (!ownsTransport() || currentContext !== ctx) return;
      if (typeof shutdown !== "function") {
        reject("unavailable");
        return;
      }

      let abort: unknown;
      if (!idle) {
        try {
          abort = ctx.abort;
        } catch {
          if (ownsTransport() && currentContext === ctx) reject("unavailable");
          return;
        }
        if (!ownsTransport() || currentContext !== ctx) return;
        if (typeof abort !== "function") {
          reject("unavailable");
          return;
        }
      }

      // Re-read the public shutdown API and native session after all earlier
      // getters/probes, but before committing the terminal fence. A confirmed
      // pre-invocation rejection must leave ordinary reporting/reload intact.
      let currentShutdown: unknown;
      try {
        currentShutdown = ctx.shutdown;
      } catch {
        if (ownsTransport() && currentContext === ctx) reject("unavailable");
        return;
      }
      if (!ownsTransport() || currentContext !== ctx) return;
      if (currentShutdown !== shutdown || typeof currentShutdown !== "function") {
        reject("unavailable");
        return;
      }
      const beforeShutdown = readNativeSession(ctx);
      if (!ownsTransport()) return;
      if (currentContext !== ctx) {
        reject("stale-session");
        return;
      }
      if (!beforeShutdown
        || beforeShutdown.sessionId !== request.expectedSessionId
        || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) {
        reject(beforeShutdown ? "stale-session" : "unavailable");
        return;
      }

      const completelyIdleNow = (): boolean => {
        const readiness = probeReadiness(ctx);
        if (!ownsTransport() || currentContext !== ctx) return false;
        const owned = ownedActivitySnapshot();
        applyReadiness(readiness);
        backgroundTasks = owned.backgroundTasks;
        backgroundShells = owned.backgroundShells;
        // Keep the intent channel current for the frame; the idle-only stop
        // gate below remains the conservative ownership channel.
        const active = activeActivitySnapshot();
        activeTasks = active.activeTasks;
        activeShells = active.activeShells;
        return hasCompleteSessionIdle({ busy, pendingInput, inputSurface, backgroundTasks, backgroundShells });
      };
      if (request.requireIdle === true) {
        const clear = completelyIdleNow();
        if (!ownsTransport() || currentContext !== ctx) return;
        if (!clear) { emit(); reject("not-idle"); return; }
      }

      // Commit the terminal fence immediately before invoking the public API.
      // If a post-write check confirms a failure while this exact context,
      // connection, and sticky object are still ours, roll it back; uncertainty
      // or teardown preserves the terminal state rather than reviving a stale
      // reporter incarnation.
      const stickyStorage = globalThis as Record<PropertyKey, unknown>;
      const stickyBeforeTerminal = stickyStorage[SESSION_HOST_STICKY_STATE_KEY];
      const terminalStickyState: StickyState = {
        bootstrap, sequence, sessionEpoch, nativeSessionId, nativePersistence: nativePersistenceTracker.snapshot(), shutdownRequested: true, teardown,
      };
      shutdownRequested = true;
      const stickyTerminalWritten = writeStickyState(terminalStickyState);
      const restoreUninvokedFence = (): boolean => {
        if (!ownsTransport() || currentContext !== ctx) return false;
        const currentSticky = stickyStorage[SESSION_HOST_STICKY_STATE_KEY];
        if (!ownsTransport() || currentContext !== ctx) return false;
        if (currentSticky === stickyBeforeTerminal) {
          shutdownRequested = false;
          return true;
        }
        if (currentSticky !== terminalStickyState) return false;
        const restoredStickyState: StickyState = {
          bootstrap, sequence, sessionEpoch, nativeSessionId, nativePersistence: nativePersistenceTracker.snapshot(), shutdownRequested: false, teardown,
        };
        if (!writeStickyState(restoredStickyState)
          || !ownsTransport()
          || currentContext !== ctx
          || stickyStorage[SESSION_HOST_STICKY_STATE_KEY] !== restoredStickyState) return false;
        shutdownRequested = false;
        return true;
      };
      if (!ownsTransport() || currentContext !== ctx) return;
      if (!stickyTerminalWritten) {
        if (restoreUninvokedFence()) reject("unavailable");
        return;
      }
      const immediatelyBeforeShutdown = readNativeSession(ctx);
      if (!ownsTransport() || currentContext !== ctx) return;
      if (request.requireIdle === true) {
        const clear = completelyIdleNow();
        if (!ownsTransport() || currentContext !== ctx) return;
        if (!clear) {
          if (restoreUninvokedFence()) { emit(); reject("not-idle"); }
          return;
        }
      }
      if (!immediatelyBeforeShutdown
        || immediatelyBeforeShutdown.sessionId !== request.expectedSessionId
        || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) {
        const reason = immediatelyBeforeShutdown ? "stale-session" : "unavailable";
        if (restoreUninvokedFence()) reject(reason);
        return;
      }
      try {
        currentShutdown.call(ctx);
      } catch {
        if (ownsTransport() && currentContext === ctx) reject("shutdown-failed");
        return;
      }

      // Public shutdown was requested first. Abort only a previously observed
      // busy operation, and only while the exact context/connection incarnation
      // still owns this request. A re-entrant session_shutdown may teardown the
      // socket; in that case no acknowledgement is fabricated.
      if (!ownsTransport() || currentContext !== ctx) return;
      const afterShutdown = readNativeSession(ctx);
      if (!ownsTransport() || currentContext !== ctx) return;
      if (!afterShutdown
        || afterShutdown.sessionId !== request.expectedSessionId
        || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) return;
      let stillBusy = false;
      if (!idle) {
        let currentIsIdle: unknown;
        try {
          currentIsIdle = ctx.isIdle;
        } catch {
          if (!ownsTransport() || currentContext !== ctx) return;
        }
        if (!ownsTransport() || currentContext !== ctx) return;
        if (typeof currentIsIdle === "function") {
          try {
            stillBusy = currentIsIdle.call(ctx) === false;
          } catch {
            stillBusy = false; // A throwing public probe never authorizes a stale abort.
          }
          if (!ownsTransport() || currentContext !== ctx) return;
        }
      }
      if (stillBusy) {
        let currentAbort: unknown;
        try {
          currentAbort = ctx.abort;
        } catch {
          if (!ownsTransport() || currentContext !== ctx) return;
          currentAbort = undefined; // Shutdown was already requested; do not call an unavailable/stale API.
        }
        if (!ownsTransport() || currentContext !== ctx) return;
        if (typeof currentAbort === "function") {
          const beforeAbort = readNativeSession(ctx);
          if (!ownsTransport() || currentContext !== ctx) return;
          if (!beforeAbort
            || beforeAbort.sessionId !== request.expectedSessionId
            || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) return;
          try {
            currentAbort.call(ctx);
          } catch {
            // shutdown() itself succeeded, so the truthful result remains requested.
          }
          if (!ownsTransport() || currentContext !== ctx) return;
          const afterAbort = readNativeSession(ctx);
          if (!ownsTransport() || currentContext !== ctx) return;
          if (!afterAbort
            || afterAbort.sessionId !== request.expectedSessionId
            || !nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) return;
        }
      }
      sendShutdownResult(candidate, generation, request, "requested", "none");
    } finally {
      shutdownInProgress = false;
      pendingShutdownRequestIds.delete(request.requestId);
    }
  };

  const rememberRenameRequest = (requestId: string): boolean => {
    if (recentRenameRequestIds.has(requestId)) return false;
    recentRenameRequestIds.add(requestId);
    if (recentRenameRequestIds.size > MAX_RECENT_RENAME_REQUEST_IDS) {
      const oldest = recentRenameRequestIds.values().next().value as string | undefined;
      if (oldest) recentRenameRequestIds.delete(oldest);
    }
    return true;
  };

  const processRenameRequest = (candidate: net.Socket, generation: number, request: SessionHostRenameRequest): void => {
    if (!active || generation !== sessionGeneration || candidate !== socket) return;
    if (request.instanceId !== bootstrap.instanceId
      || request.generation !== bootstrap.generation
      || !tokenMatches(request.token, bootstrap.token)) {
      candidate.destroy(); // Wrong capability or identity is a protocol failure.
      return;
    }
    if (shutdownRequested) {
      candidate.destroy(); // A terminal shutdown incarnation accepts no more mutations.
      return;
    }
    if (renameAckQueue.length >= MAX_QUEUED_RENAME_ACKS) {
      candidate.destroy(); // Do not mutate native state when no reply capacity remains.
      return;
    }
    if (pendingRenameRequestIds.size >= MAX_CONCURRENT_RENAME_REQUESTS) {
      candidate.destroy(); // Fail closed instead of silently dropping an authenticated command.
      return;
    }
    if (!rememberRenameRequest(request.requestId)) return; // Replay: never invoke the setter twice.
    pendingRenameRequestIds.add(request.requestId);
    try {
      if (!isValidRenameName(request.name)) {
        sendRenameAck(candidate, generation, request, "rejected", "invalid-name");
        return;
      }
      const before = refreshNativeSession(currentContext);
      if (!before || !nativeSession) {
        sendRenameAck(candidate, generation, request, "rejected", "unavailable");
        return;
      }
      if (!nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) {
        sendRenameAck(candidate, generation, request, "rejected", "stale-session");
        return;
      }

      let setter: unknown;
      try {
        setter = isRecord(pi) ? (pi as Record<string, unknown>).setSessionName : undefined;
      } catch {
        setter = undefined;
      }
      if (typeof setter !== "function") {
        sendRenameAck(candidate, generation, request, "rejected", "unavailable");
        return;
      }
      try {
        // Public ExtensionAPI method; it synchronously appends native
        // session_info and emits session_info_changed in Pi 1.0.4.
        (setter as (name: string) => void).call(pi, request.name);
      } catch {
        sendRenameAck(candidate, generation, request, "rejected", "setter-failed");
        return;
      }
      if (!active || generation !== sessionGeneration || candidate !== socket) return;
      const after = refreshNativeSession(currentContext);
      if (!after || !nativeSession) {
        sendRenameAck(candidate, generation, request, "rejected", "unavailable");
        return;
      }
      if (!nativeSessionMatches(nativeSession, request.expectedSessionId, request.expectedSessionEpoch)) {
        sendRenameAck(candidate, generation, request, "rejected", "stale-session");
        return;
      }
      // Pi 1.0.4 stores the public setter value after trimming surrounding whitespace.
      if (after.storedName !== request.name.trim()) {
        sendRenameAck(candidate, generation, request, "rejected", "verification-failed");
        return;
      }
      sendRenameAck(candidate, generation, request, "renamed", "none");
    } finally {
      pendingRenameRequestIds.delete(request.requestId);
    }
  };

  const processInboundLine = (candidate: net.Socket, generation: number, lineBytes: Buffer): boolean => {
    let line: string;
    try {
      line = new TextDecoder("utf-8", { fatal: true }).decode(lineBytes);
    } catch {
      candidate.destroy();
      return false;
    }
    const message = decodeFrame(line);
    if (!message) {
      candidate.destroy(); // Reporter accepts only authenticated host commands.
      return false;
    }
    if (message.type === "spawn_result") {
      if (message.instanceId !== bootstrap.instanceId || message.generation !== bootstrap.generation) {
        candidate.destroy();
        return false;
      }
      const pending = pendingSpawnCalls.get(message.requestId);
      if (!pending) {
        if (recentSpawnRequestIds.has(message.requestId)) return true; // Late result after timeout/cancellation.
        candidate.destroy();
        return false;
      }
      if (pending.socket !== candidate || pending.generation !== generation) {
        candidate.destroy();
        return false;
      }
      // A confirmed launch may carry the started child's public address; a
      // definite failure of a clone request (only) may carry its fixed reason. A
      // reason on any other request is dropped, never the failure itself.
      settleSpawnCall(message.requestId, pending, message.address !== undefined
        ? Object.freeze({ outcome: "started" as const, address: Object.freeze({ ...message.address }) })
        : message.cloneFailure !== undefined && pending.clone
          ? Object.freeze({ outcome: "failed" as const, cloneFailure: message.cloneFailure })
          : message.outcome);
      return !candidate.destroyed;
    }
    if (message.type === "hosts_result") {
      return processHostsResult(candidate, generation, message) && !candidate.destroyed;
    }
    if (messagingEnabled && (message.type === "peer_list_result" || message.type === "peer_send_result")) {
      return processPeerResult(candidate, generation, message) && !candidate.destroyed;
    }
    if (messagingEnabled && message.type === "peer_deliver_request") {
      processPeerDeliver(candidate, generation, message);
      return !candidate.destroyed;
    }
    if (message.type !== "rename_request" && message.type !== "shutdown_request"
      && message.type !== "activity_request") {
      candidate.destroy(); // No status or peer-originated control frame is accepted from the broker.
      return false;
    }
    if (message.type === "rename_request") processRenameRequest(candidate, generation, message);
    else if (message.type === "shutdown_request") processShutdownRequest(candidate, generation, message);
    else processActivityRequest(candidate, generation, message);
    return !candidate.destroyed;
  };

  const processInbound = (candidate: net.Socket, generation: number, chunk: Buffer): void => {
    if (!active || generation !== sessionGeneration || candidate !== socket) return;
    let offset = 0;
    while (offset < chunk.length) {
      const newlineIndex = chunk.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        const remainingLength = chunk.length - offset;
        const frameLength = inboundBuffer.length + remainingLength;
        if (frameLength + 1 > MAX_STATUS_FRAME_BYTES) {
          candidate.destroy();
          return;
        }
        const bounded = Buffer.allocUnsafe(frameLength);
        inboundBuffer.copy(bounded, 0);
        chunk.copy(bounded, inboundBuffer.length, offset);
        inboundBuffer = bounded;
        return;
      }
      const segmentLength = newlineIndex - offset;
      const frameLength = inboundBuffer.length + segmentLength;
      if (frameLength + 1 > MAX_STATUS_FRAME_BYTES) {
        candidate.destroy();
        return;
      }
      let lineBytes: Buffer;
      if (inboundBuffer.length === 0) lineBytes = chunk.subarray(offset, newlineIndex);
      else {
        lineBytes = Buffer.allocUnsafe(frameLength);
        inboundBuffer.copy(lineBytes, 0);
        chunk.copy(lineBytes, inboundBuffer.length, offset, newlineIndex);
        inboundBuffer = Buffer.alloc(0);
      }
      offset = newlineIndex + 1;
      if (!processInboundLine(candidate, generation, lineBytes)) return;
    }
  };

  // Shared exception-safe readiness probe (session_start + agent_settled).
  // A valid false isIdle result establishes busy; a missing or throwing
  // probe is unknown and must never establish idle.
  const probeReadiness = (ctx: unknown): "idle" | "busy" | "unknown" => {
    if (!isRecord(ctx)) return "unknown";
    let isIdle: unknown;
    try {
      isIdle = (ctx as { isIdle?: unknown }).isIdle;
    } catch {
      return "unknown"; // A stale context getter may throw.
    }
    if (typeof isIdle !== "function") return "unknown";
    try {
      // Only actual boolean probe results are interpreted, and the context
      // receiver is preserved for methods that use `this`.
      const idle = (isIdle as () => unknown).call(ctx);
      return idle === true ? "idle" : idle === false ? "busy" : "unknown";
    } catch {
      return "unknown"; // A throwing probe must not establish idle.
    }
  };

  const applyReadiness = (readiness: "idle" | "busy" | "unknown"): void => {
    if (readiness === "idle") {
      busy = false;
      activity = ["Ready"];
    } else if (readiness === "busy") {
      busy = true;
      activity = ["Working"];
    } else if (busy !== true) {
      // Unknown may retain an established busy state, but never an idle claim.
      busy = null;
      activity = [];
    }
  };

  const installSession = (ctx: unknown): void => {
    if (shutdownRequested) {
      deactivate();
      return;
    }
    clearStartupCoordination();
    restoreObserver(); // Every session gets a fresh observation generation.
    cancelPendingStoredUserRefresh();
    sessionGeneration += 1;
    sessionEpoch += 1; // Every native session_start/reload invalidates older host commands.
    nativeSessionId = undefined;
    nativeSession = null;
    active = true;
    subscribeApplicationEvents();
    busy = null;
    // The decorator only observes future setWidget calls and nothing queries
    // an already-present panel: pending presence is unknown until the first
    // observed set/clear of the known key (or forever, if observation is
    // unavailable — no fabricated "clear").
    pendingInput = null;
    inputSurface = false;
    activity = [];
    lastSnapshot = undefined;
    snapshotQueued = false;
    reconnectAttempts = 0;
    // Process-owned work survives a native session change: read the current
    // registry snapshot rather than resetting counts to zero.
    syncOwnedActivity();
    questionPanelContext = ctx;
    installObserver(ctx);
    refreshNativeSession(ctx, true, false);
    // Defer the FIRST loaded status until the awaited authoritative refresh and
    // this exact session's restore boundary. The baseline is captured before
    // the gate's later session_start hook can begin its restore marker.
    const initialRestoreState = restoreCoordinationState(false);
    // A reload can replace the reporter while the same session's restore is
    // still in flight. Treat that exact marker as the boundary to await rather
    // than publishing a pre-restore first status.
    startupRestoreBaseline = initialRestoreState?.phase === "in-progress"
      ? Math.max(0, initialRestoreState.epoch - 1)
      : (initialRestoreState?.epoch ?? 0);
    startupRestoreSessionId = nativeSessionId;
    startupStatusPending = true;
    connectSocket();
    // Local readiness is probed when the authoritative first status is built;
    // emitting here would publish Ready before index restoration.
  };

  const deactivate = (): void => {
    clearStartupCoordination();
    sessionGeneration += 1;
    cancelPendingStoredUserRefresh();
    active = false;
    releaseApplicationEvents();
    currentContext = undefined;
    questionPanelContext = undefined;
    nativeSession = null;
    restoreObserver();
    teardownSocket();
    busy = null;
    pendingInput = null;
    inputSurface = false;
    // Counts are unknown while no reporter incarnation observes them; the
    // process-local registry keeps its tokens for the next incarnation.
    backgroundTasks = null;
    backgroundShells = null;
    activeTasks = null;
    activeShells = null;
    pendingActivityRequestIds.clear();
    recentActivityRequestIds.clear();
    activity = [];
    lastSnapshot = undefined;
  };

  const spawnCapability: SessionHostSpawnCapability | undefined = bootstrap.payloadDir === undefined
    ? undefined
    : Object.freeze({
      spawn: requestSessionSpawn,
      // 0 is deliberately invalid: without a host-issued visible-layout budget
      // the model-visible tool must not invent a constant width recommendation.
      titleColumns: titleColumns ?? 0,
      routing,
      ...(canCreate ? { createWorkspace: true } : {}),
      ...(canClone ? { cloneWorkspace: true } : {}),
      ...(routing && bootstrap.sessionHosts === SESSION_HOSTS_DISCOVERY_MODE ? { inspectHosts: requestSessionHosts } : {}),
      // SessionPeers/SessionSend exists only under the host's opt-in grant.
      ...(messagingEnabled ? { messaging: messagingClient } : {}),
    });

  const teardown = (): void => {
    try {
      unsubscribeOwnedActivity();
    } catch {
      // Best-effort reader detach; the registry contains listener failures.
    }
    deactivate();
    if (spawnCapability) revokeSessionHostSpawnCapability(spawnCapability);
  };

  // ------------------------------------------------------------------
  // Native hooks (exception-safe: reporting never changes native operation)
  // ------------------------------------------------------------------

  const safe = (fn: (...args: unknown[]) => void): HookHandler => {
    return (...args: unknown[]): undefined => {
      try {
        fn(...args);
      } catch {
        // A reporting failure must never break a run or a hook chain.
      }
    };
  };

  registerHook(pi, "session_start", async (...args) => {
    try {
      const ctx = extractSafeContext(args);
      if (!contextModeIsTui(ctx)) {
        deactivate(); // print/no-op/unreadable hosts: no observation, no reporting, no UI mutation
        return;
      }
      // Fence the prior session synchronously before the first await: a public
      // getter can re-enter session_start while a shutdown request is handled.
      installSession(ctx);
      // The reporter extension is loaded before the review-gate extension, so
      // this awaited, read-only census completes before its ordinary
      // restoreAssociations hook can detach/rebuild controller state.
      await reconcileRetiredExecutionActivity();
      // One bounded coalesced pass over every current source that is still
      // intent-uncertain: each refresher returns its complete exact activity
      // tokens or incomplete, so a deliberately stale/unknown loaded status
      // recovers to the actual idle/zero or running/nonzero value at startup
      // without polling, manual refresh, a new prompt, or a new task.
      await refreshOwnedActivityIntent();
      // The public explicit refresh above is authoritative for owning-source
      // activity. The FIRST loaded status still waits for the gate's own
      // restore boundary (or the single fallback deadline), so a restored
      // conversation with no current work is first shown as idle/zero rather
      // than a pre-restore guess.
      awaitStartupRestore();
    } catch {
      // Telemetry recovery/reporting never changes native session startup.
      // A failed recovery must not latch the first status forever: publish the
      // honestly unknown/observable state after the same restore boundary.
      awaitStartupRestore();
    }
  });

  // Terminal retirement stays synchronous: this reporter awaits nothing here, and the
  // host's existing bounded stop stays authoritative.
  registerHook(pi, "session_shutdown", safe(() => {
    deactivate();
    // Terminal shutdown: no later reader can consume an uncertain payload.
    discardOutstandingSpawnPayloads();
  }));

  // Public Pi notification emitted by native /name and setSessionName.
  // It refreshes only the bounded canonical title/identity, never session
  // entries or message text other than the clipped first-user fallback.
  registerHook(pi, "session_info_changed", safe((...args) => {
    if (!active) return;
    const eventContext = extractSafeContext(args);
    const ctx = contextModeIsTui(eventContext) ? eventContext : currentContext;
    if (!contextModeIsTui(ctx)) {
      nativeSession = null;
      emit();
      return;
    }
    refreshNativeSession(ctx);
  }));

  registerHook(pi, "message_end", safe((...args) => {
    if (!active) return;
    const event = args.find((arg) => isRecord(arg) && arg.type === "message_end");
    if (!isRecord(event) || !isRecord(event.message) || event.message.role !== "user") return;
    // The public event is dispatched before native persistence; the deferred
    // refresh reads only the subsequently stored SessionManager entries.
    scheduleStoredUserRefresh();
  }));

  registerHook(pi, "message_start", safe((...args) => {
    if (!active || nativeSession?.name !== "(no messages)") return;
    const event = args.find((arg) => isRecord(arg) && arg.type === "message_start");
    if (!isRecord(event) || !isRecord(event.message) || event.message.role !== "assistant") return;
    // In Pi's event order, the assistant message starts only after initial user
    // message_end handlers return and their SessionManager entries are appended.
    if (contextModeIsTui(currentContext)) refreshNativeSession(currentContext);
  }));

  registerHook(pi, "agent_start", safe(() => {
    if (!active) return;
    busy = true;
    activity = ["Working"];
    emit();
  }));

  // agent_settled is the only boundary where Pi guarantees no automatic
  // continuation remains; probe live idleness instead of assuming it, and
  // never treat agent_end as idle (Pi may still auto-continue after it).
  registerHook(pi, "agent_settled", safe((...args) => {
    if (!active) return;
    // Settled is the only boundary where Pi guarantees no automatic
    // continuation remains. A valid false probe establishes busy; an
    // unavailable or throwing probe (or context) cannot preserve an idle claim.
    const ctx = extractSafeContext(args);
    if (contextModeIsTui(ctx)) refreshNativeSession(ctx);
    applyReadiness(probeReadiness(ctx));
    emit();
  }));

  registerHook(pi, "tool_execution_start", safe((...args) => {
    if (!active) return;
    // Top-level executions only: native nested calls carry a parent marker,
    // and task children are never introspected.
    if (hasNativeParentMarker(args)) return;
    const line = sanitizeActivityLine(extractToolName(args));
    if (!line) return;
    activity = [line];
    emit();
  }));

  registerHook(pi, "ui_prompt_start", safe(() => {
    if (!active) return;
    inputSurface = true;
    emit();
  }));

  registerHook(pi, "ui_prompt_end", safe(() => {
    if (!active) return;
    inputSurface = false;
    emit();
  }));

  // Compaction may recreate the session context object; re-probe the widget
  // surface on the real public compaction completion events. No compaction
  // semantics are reported — readiness only.
  const reprobesReadiness = safe((...args) => {
    if (!active) return;
    const ctx = extractSafeContext(args);
    if (!contextModeIsTui(ctx)) {
      // Unavailable or non-interactive replacement surface: the old observer
      // is stale; unknown until a TUI surface is observed again.
      restoreObserver();
      pendingInput = null;
      emit();
      return;
    }
    // Under messaging the observer stays on the session's question-panel sink
    // (the gate keeps writing there); the new event context is used only for
    // native session and readiness observations.
    if (installObserver(messagingEnabled ? questionPanelContext : ctx)) {
      refreshNativeSession(ctx);
      emit();
    } else {
      pendingInput = null; // Observation no longer available: unknown.
      refreshNativeSession(ctx);
      emit();
    }
  });
  // Public Pi model change: republish the bounded model id under the messaging opt-in.
  registerHook(pi, "model_select", safe(() => {
    if (!active || !messagingEnabled) return;
    // The model is read from the live current context at emit time.
    emit();
  }));
  registerHook(pi, "session_compact", reprobesReadiness);
  registerHook(pi, "session_compact_failed", reprobesReadiness);

  return {
    bootstrap,
    sequence,
    sessionEpoch,
    nativeSessionId,
    nativePersistence: nativePersistenceTracker.snapshot(),
    teardown,
    shutdownRequested,
    spawnCapability,
  };
}
