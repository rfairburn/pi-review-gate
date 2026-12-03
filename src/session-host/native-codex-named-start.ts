import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import WebSocket from "ws";
import { isRecord } from "../record-guard";
import { isNativeConversationId } from "./native-conversation";
import type { OwnedCodexBackendLease, OwnedCodexBackendReady } from "./native-codex-backend";
import { readNativeCodexOwnedObserverEndpoint } from "./native-codex-owned-composite";
import {
  NATIVE_CODEX_RPC_CLIENT_NAME,
  NATIVE_CODEX_RPC_CLIENT_VERSION,
  NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS,
  NATIVE_CODEX_RPC_MAX_MESSAGE_BYTES,
  NATIVE_CODEX_RPC_OPT_OUT_NOTIFICATION_METHODS,
  nativeCodexWorkspaceMatches,
} from "./native-codex-rpc";
import { isValidRenameName, MAX_SESSION_SPAWN_TITLE_BYTES } from "./protocol";

export interface PrepareNamedNativeCodexThreadOptions {
  /** Retained raw lease of this launch's just-started private backend, already ready. Never the composite or a peer endpoint. */
  readonly lease: Pick<OwnedCodexBackendLease, "identity" | "readiness" | "status">;
  /** The exact canonical workspace already admitted for this launch. */
  readonly workspace: string;
  /** Original SessionSpawn title, without host display clipping or normalization. */
  readonly title: string;
  /**
   * Owner's synchronous proof of the same live startup admission: exclusive use of
   * this raw lease for this workspace, title and attempt, before any TUI attaches.
   * Must fence retirements/rebinds including ABA. Rechecked at every send and
   * before ready; the owner must recheck it again before a later continuation.
   */
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal;
  /** One monotonic deadline, including connector closure on success (default 5s, max 30s). */
  readonly timeoutMs?: number;
}

type FailureReason = "invalid-input" | "already-attempted" | "aborted" | "not-current" | "timeout"
  | "readiness-failed" | "endpoint-invalid" | "connection" | "handshake"
  | "start-unconfirmed" | "name-unconfirmed" | "read-back-unconfirmed";

export type NamedNativeCodexThreadOutcome =
  | { readonly kind: "ready"; readonly conversationId: string; readonly workspace: string }
  // A failed write can still have created a durable thread. Do not retry or try to adopt/clean it up here.
  // startMayHaveRun applies only to this invocation; it is not evidence about an earlier attempt.
  | { readonly kind: "failed"; readonly reason: FailureReason; readonly startMayHaveRun: boolean };

export interface NamedNativeCodexThreadAttempt {
  readonly outcome: Promise<NamedNativeCodexThreadOutcome>;
  /** Actual local WebSocket close, or proof of no socket. Await even on failure before releasing ownership. */
  readonly socketClosed: Promise<void>;
}

const attemptedLeases = new WeakSet<PrepareNamedNativeCodexThreadOptions["lease"]>();

type Request =
  | { method: "initialize"; params: Record<string, unknown> }
  | { method: "thread/start"; params: { cwd: string; historyMode: "paginated"; ephemeral: false } }
  | { method: "thread/name/set"; params: { threadId: string; name: string } }
  | { method: "thread/read"; params: { threadId: string; includeTurns: false } };

/**
 * One dedicated authenticated connector, never the observer or TUI relay. `thread/start`
 * can subscribe this connector, so it is closed before ready and never replies to a
 * server request or issues a turn. The correlated start alone proposes an identity;
 * a name ack plus an exact read on the same backend confirms it. No list, notification,
 * existing name or other connection can supply a target.
 */
export function prepareNamedNativeCodexThread(options: PrepareNamedNativeCodexThreadOptions): NamedNativeCodexThreadAttempt {
  const { lease, workspace, title, isCurrent, signal, timeoutMs = NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS } = options;
  const { leaseId, generation } = lease?.identity ?? {};
  const readiness = lease?.readiness;
  if (typeof leaseId !== "string" || leaseId.length === 0
    || !Number.isSafeInteger(generation) || generation === undefined || generation < 0
    || !(readiness instanceof Promise) || typeof lease.status !== "function"
    || !nativeCodexWorkspaceMatches(workspace, workspace) || Buffer.from(workspace, "utf8").toString("utf8") !== workspace
    || !isValidRenameName(title) || Buffer.byteLength(title, "utf8") > MAX_SESSION_SPAWN_TITLE_BYTES
    // Rust's JSON decoder cannot decode unpaired UTF-16 surrogates as strings.
    || Buffer.from(title, "utf8").toString("utf8") !== title
    || typeof isCurrent !== "function" || !(signal instanceof AbortSignal)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    return { outcome: Promise.resolve({ kind: "failed", reason: "invalid-input", startMayHaveRun: false }), socketClosed: Promise.resolve() };
  }

  // `normalize_thread_name` uses Rust str::trim (Unicode White_Space, not JS trim).
  // This is only the read-back expectation: the provider gets the whole original title.
  const canonicalName = title.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  const deadline = performance.now() + timeoutMs;
  let resolveOutcome!: (value: NamedNativeCodexThreadOutcome) => void;
  const outcome = new Promise<NamedNativeCodexThreadOutcome>((resolve) => { resolveOutcome = resolve; });
  let resolveSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolve) => { resolveSocketClosed = resolve; });
  let done = false;
  let startMayHaveRun = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: Disposable | undefined;
  let socket: WebSocket | undefined;
  let unwatchReadiness: (() => void) | undefined;
  let pending: { readonly id: string; readonly method: Request["method"] } | undefined;
  let writesInFlight = 0;
  let thread: { readonly id: string; readonly sessionId: string } | undefined;
  let verified = false;
  let closingAfterVerification = false;

  function finish(result: NamedNativeCodexThreadOutcome): void {
    if (done) return;
    done = true;
    clearTimeout(timer);
    abortListener?.[Symbol.dispose]();
    unwatchReadiness?.();
    if (socket === undefined) resolveSocketClosed();
    else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    resolveOutcome(result);
  }

  function fail(reason: FailureReason): void {
    finish({ kind: "failed", reason, startMayHaveRun });
  }

  function withinDeadline(): boolean {
    if (done) return false;
    if (signal.aborted) fail("aborted");
    else if (performance.now() >= deadline) fail("timeout");
    else return true;
    return false;
  }

  function current(): boolean {
    if (!withinDeadline()) return false;
    try {
      if (isCurrent() === true) {
        // Host code can synchronously stop or abort the lease even if it returns true.
        const status = lease.status();
        if (status.identity.leaseId === leaseId && status.identity.generation === generation
          && status.phase === "ready" && status.ready === true && status.stopRequested === false
          && status.childWitnessed === true && status.spawnObserved === true && status.exitObserved === false
          && status.childErrorObserved === false && status.readerErrorObserved === false && status.settled === false) {
          return withinDeadline();
        }
      }
    } catch {
      // Unreadable ownership is not current. Do not surface exception text.
    }
    if (withinDeadline()) fail("not-current");
    return false;
  }

  function request(value: Request): void {
    const id = randomUUID();
    const { method, params } = value;
    send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), { id, method });
  }

  function send(text: string, next?: NonNullable<typeof pending>): void {
    if (!current()) return;
    if (socket?.readyState !== WebSocket.OPEN) return fail("connection");
    pending = next;
    // Once handed to ws, even an error callback is not proof the provider never received it.
    if (next?.method === "thread/start") startMayHaveRun = true;
    writesInFlight += 1;
    try {
      socket.send(text, (error) => {
        writesInFlight -= 1;
        if (error) fail("connection");
        else closeAfterVerification();
      });
    } catch {
      fail("connection");
    }
  }

  function closeAfterVerification(): void {
    if (!verified || closingAfterVerification || writesInFlight !== 0 || !current()) return;
    if (socket?.readyState !== WebSocket.OPEN) return fail("connection");
    closingAfterVerification = true;
    socket.terminate();
  }

  function onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (!withinDeadline() || pending === undefined || isBinary) return;
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    // Server requests (including one reusing our id), notifications and unrelated replies are never evidence.
    if (!isRecord(frame) || Object.hasOwn(frame, "method") || frame.id !== pending.id) return;
    const { method } = pending;
    pending = undefined;
    const result = isRecord(frame.result)
      && (!Object.hasOwn(frame, "jsonrpc") || frame.jsonrpc === "2.0")
      && Object.keys(frame).every((key) => key === "id" || key === "jsonrpc" || key === "result")
      ? frame.result : null;
    switch (method) {
      case "initialize":
        if (result === null || typeof result.userAgent !== "string" || result.userAgent.length === 0) return fail("handshake");
        send('{"jsonrpc":"2.0","method":"initialized"}');
        request({ method: "thread/start", params: { cwd: workspace, historyMode: "paginated", ephemeral: false } });
        break;
      case "thread/start": {
        const row = readEmptyRoot(result?.thread, workspace);
        // A fresh thread can report no title by omitting name or by sending null.
        if (row === null || row.status !== "idle" || (row.name !== null && row.name !== undefined)
          || !nativeCodexWorkspaceMatches(result?.cwd, workspace)) return fail("start-unconfirmed");
        thread = { id: row.id, sessionId: row.sessionId };
        request({ method: "thread/name/set", params: { threadId: thread.id, name: title } });
        break;
      }
      case "thread/name/set":
        if (thread === undefined || result === null || Object.keys(result).length !== 0) return fail("name-unconfirmed");
        request({ method: "thread/read", params: { threadId: thread.id, includeTurns: false } });
        break;
      case "thread/read": {
        const row = readEmptyRoot(result?.thread, workspace);
        if (row === null || row.id !== thread?.id || row.sessionId !== thread.sessionId || row.name !== canonicalName) {
          return fail("read-back-unconfirmed");
        }
        verified = true;
        closeAfterVerification();
        break;
      }
    }
  }

  function connect(ready: OwnedCodexBackendReady | null): void {
    if (!current()) return;
    if (ready === null) return fail("readiness-failed");
    let port: number;
    let bearer: string;
    try {
      if (ready.tuiRootFacts !== undefined || ready.tuiRootCallbackFacts !== undefined) return fail("endpoint-invalid");
      const endpoint = readNativeCodexOwnedObserverEndpoint(ready);
      if (endpoint.kind !== "loopback-ws") return fail("endpoint-invalid");
      port = endpoint.port;
      bearer = endpoint.authorization.token();
    } catch {
      return fail("endpoint-invalid");
    }
    if (!current()) return;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${port}/rpc`, {
        headers: { authorization: `Bearer ${bearer}` },
        maxPayload: NATIVE_CODEX_RPC_MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
      });
    } catch {
      return fail("connection");
    }
    socket.once("close", () => {
      resolveSocketClosed();
      if (!closingAfterVerification || thread === undefined) return fail("connection");
      if (current()) finish({ kind: "ready", conversationId: thread.id, workspace });
    });
    socket.on("error", () => fail("connection"));
    socket.on("message", onMessage);
    socket.once("open", () => request({
      method: "initialize",
      params: {
        clientInfo: { name: NATIVE_CODEX_RPC_CLIENT_NAME, title: null, version: NATIVE_CODEX_RPC_CLIENT_VERSION },
        // historyMode is a gated thread/start field on the pinned provider. No approval/attestation opt-in.
        capabilities: {
          experimentalApi: true,
          requiredHumanApproval: false,
          optOutNotificationMethods: NATIVE_CODEX_RPC_OPT_OUT_NOTIFICATION_METHODS,
        },
      },
    }));
  }

  if (current()) {
    if (attemptedLeases.has(lease)) fail("already-attempted");
    else {
      attemptedLeases.add(lease);
      timer = setTimeout(() => fail("timeout"), Math.max(0, deadline - performance.now()));
      abortListener = addAbortListener(signal, () => fail("aborted"));
      unwatchReadiness = watchReadiness(readiness, connect);
    }
  }
  return { outcome, socketClosed };
}

/** A pending readiness promise must not retain the finished attempt and its title. */
function watchReadiness(
  readiness: Promise<OwnedCodexBackendReady>,
  receive: ((ready: OwnedCodexBackendReady | null) => void) | undefined,
): () => void {
  void readiness.then((ready) => receive?.(ready), () => receive?.(null));
  return () => { receive = undefined; };
}

function readEmptyRoot(row: unknown, workspace: string): { id: string; sessionId: string; status: string; name: unknown } | null {
  if (!isRecord(row) || !isNativeConversationId(row.id) || !isNativeConversationId(row.sessionId)
    // This is the app-server CLI default source on the pinned protocol, not an externally created CLI/exec/subagent row.
    || row.source !== "vscode" || row.parentThreadId != null || row.forkedFromId != null || row.attachedToThreadId != null
    || row.ephemeral !== false || row.historyMode !== "paginated"
    || row.preview !== "" || !Array.isArray(row.turns) || row.turns.length !== 0
    || !isRecord(row.status) || (row.status.type !== "idle" && row.status.type !== "notLoaded")
    || !nativeCodexWorkspaceMatches(row.cwd, workspace)) return null;
  return { id: row.id, sessionId: row.sessionId, status: row.status.type, name: row.name };
}
