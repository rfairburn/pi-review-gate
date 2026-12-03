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
} from "./native-codex-rpc";
import { isValidNativeDisplayName } from "./protocol";

export interface NativeCodexThreadRenameOptions {
  /** The host's retained lease for this row, not connection data from an editor or peer. */
  readonly lease: Pick<OwnedCodexBackendLease, "identity" | "readiness" | "status">;
  /** The row's already-proven root conversation UUID, not a name, alias, or selected descendant. */
  readonly threadId: string;
  /** Exact, publishable single-line name; never normalized or clipped here. */
  readonly name: string;
  /**
   * Mandatory synchronous ownership read for this exact lease, root thread and rename
   * attempt. The caller must fence row switches/rebinds, including away and back. It is
   * checked at admission, immediately before the rename write, and on a valid ack.
   * The caller must check it again before using the result in a later continuation.
   */
  readonly isCurrent: () => boolean;
  readonly signal?: AbortSignal;
  /** Total deadline (readiness, upgrade, handshake and reply), default 5s, max 30s. */
  readonly timeoutMs?: number;
}

type RenameInterruption = "not-current" | "aborted" | "timeout" | "connection";

export type NativeCodexThreadRenameOutcome =
  | { readonly kind: "not-sent"; readonly reason: RenameInterruption | "invalid-input" | "readiness-failed" | "endpoint-invalid" | "handshake" }
  /** The provider acknowledged the request. This is NOT title or persistence evidence. */
  | { readonly kind: "accepted" }
  /** The frame was handed to the socket; do not replay. No provider payload crosses this seam. */
  | { readonly kind: "unknown"; readonly reason: RenameInterruption | "unconfirmed-reply" };

export interface NativeCodexThreadRenameAttempt {
  readonly outcome: Promise<NativeCodexThreadRenameOutcome>;
  /** Actual client WebSocket close, or proof that the attempt created no socket. */
  readonly socketClosed: Promise<void>;
}

/** Keep an unresolved readiness promise from retaining the finished attempt. */
function watchReadiness(
  readiness: Promise<OwnedCodexBackendReady>,
  receive: ((ready: OwnedCodexBackendReady | null) => void) | undefined,
): () => void {
  void readiness.then((ready) => receive?.(ready), () => receive?.(null));
  return () => { receive = undefined; };
}

/**
 * One dedicated, authenticated connection to the ready lease's existing private backend.
 * Its only writes are initialize, initialized, and exactly one `thread/name/set`.
 * It neither subscribes nor replies to server requests, and never uses the TUI relay or
 * observer connection. The owner must use ordinary observer read-back for the title.
 */
export function renameNativeCodexThread(options: NativeCodexThreadRenameOptions): NativeCodexThreadRenameAttempt {
  const { lease, threadId, name, isCurrent, signal, timeoutMs = NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS } = options;
  const { leaseId, generation } = lease?.identity ?? {};
  const readiness = lease?.readiness;
  if (
    typeof leaseId !== "string" || leaseId.length === 0
    || generation === undefined || !Number.isSafeInteger(generation) || generation < 0
    || !(readiness instanceof Promise) || typeof lease.status !== "function"
    || !isNativeConversationId(threadId) || !isValidNativeDisplayName(name)
    // Lone UTF-16 surrogates cannot be decoded as strings by Codex's Rust JSON parser.
    || Buffer.from(name, "utf8").toString("utf8") !== name
    || typeof isCurrent !== "function" || (signal !== undefined && !(signal instanceof AbortSignal))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
  ) {
    return { outcome: Promise.resolve({ kind: "not-sent", reason: "invalid-input" }), socketClosed: Promise.resolve() };
  }

  const deadline = performance.now() + timeoutMs;
  let resolveOutcome!: (result: NativeCodexThreadRenameOutcome) => void;
  const outcome = new Promise<NativeCodexThreadRenameOutcome>((resolve) => { resolveOutcome = resolve; });
  let resolveSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolve) => { resolveSocketClosed = resolve; });
  let ws: WebSocket | undefined;
  let phase: "opening" | "initializing" | "renaming" | "done" = "opening";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: Disposable | undefined;
  let unwatchReadiness: (() => void) | undefined;
  const initializeId = randomUUID();
  const renameId = randomUUID();

  function finish(result: NativeCodexThreadRenameOutcome): void {
    if (phase === "done") return;
    phase = "done";
    clearTimeout(timer);
    abortListener?.[Symbol.dispose]();
    unwatchReadiness?.();
    if (ws === undefined) resolveSocketClosed();
    else if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    resolveOutcome(result);
  }

  function interrupt(reason: RenameInterruption): void {
    finish(phase === "renaming" ? { kind: "unknown", reason } : { kind: "not-sent", reason });
  }

  function withinDeadline(): boolean {
    if (phase === "done") return false;
    if (signal?.aborted) interrupt("aborted");
    else if (performance.now() >= deadline) interrupt("timeout");
    else return true;
    return false;
  }

  function current(): boolean {
    if (!withinDeadline()) return false;
    try {
      if (isCurrent() === true) {
        // Re-read the lease after host code; a guard can synchronously abort or
        // retire the lease even if it returns true. No await at the send edge.
        const status = lease.status();
        if (status.identity.leaseId === leaseId && status.identity.generation === generation
          && status.ready === true && status.phase === "ready" && status.stopRequested === false
          && status.exitObserved === false && status.settled === false) return withinDeadline();
      }
    } catch {
      // Unreadable ownership is not current; no host error details escape.
    }
    if (withinDeadline()) interrupt("not-current");
    return false;
  }

  function onReady(ready: OwnedCodexBackendReady | null): void {
    if (!current()) return;
    if (ready === null) {
      finish({ kind: "not-sent", reason: "readiness-failed" });
      return;
    }
    let port: number;
    let bearer: string;
    try {
      const endpoint = readNativeCodexOwnedObserverEndpoint(ready);
      if (endpoint.kind !== "loopback-ws") throw new Error("not loopback");
      port = endpoint.port;
      bearer = endpoint.authorization.token();
    } catch {
      finish({ kind: "not-sent", reason: "endpoint-invalid" });
      return;
    }
    if (!current()) return; // the lease's credential accessor ran host code

    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${port}/rpc`, {
        headers: { authorization: `Bearer ${bearer}` },
        maxPayload: NATIVE_CODEX_RPC_MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
      });
    } catch {
      interrupt("connection");
      return;
    }
    ws = socket;
    socket.once("close", () => {
      resolveSocketClosed();
      interrupt("connection");
    });
    socket.on("error", () => interrupt("connection"));
    socket.once("open", () => {
      if (!current()) return;
      phase = "initializing";
      send(JSON.stringify({
        jsonrpc: "2.0",
        id: initializeId,
        method: "initialize",
        params: {
          clientInfo: { name: NATIVE_CODEX_RPC_CLIENT_NAME, title: null, version: NATIVE_CODEX_RPC_CLIENT_VERSION },
          capabilities: {
            requiredHumanApproval: false,
            optOutNotificationMethods: NATIVE_CODEX_RPC_OPT_OUT_NOTIFICATION_METHODS,
          },
        },
      }));
    });
    socket.on("message", (data, isBinary) => {
      if (!withinDeadline() || isBinary) return;
      let frame: unknown;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      // Never act on a server method, even if it reuses one of our ids.
      if (!isRecord(frame) || Object.hasOwn(frame, "method")) return;
      if (frame.id !== (phase === "initializing" ? initializeId : phase === "renaming" ? renameId : undefined)
        || typeof frame.id !== "string") return;
      const result = isRecord(frame.result)
        && (!Object.hasOwn(frame, "jsonrpc") || frame.jsonrpc === "2.0")
        && Object.keys(frame).every((key) => key === "id" || key === "jsonrpc" || key === "result")
        ? frame.result : null;
      if (phase === "initializing") {
        if (result === null) {
          finish({ kind: "not-sent", reason: "handshake" });
          return;
        }
        if (!current()) return;
        send('{"jsonrpc":"2.0","method":"initialized"}');
        const request = JSON.stringify({ jsonrpc: "2.0", id: renameId, method: "thread/name/set", params: { threadId, name } });
        if (!current()) return;
        if (socket.readyState !== WebSocket.OPEN) {
          interrupt("connection");
          return;
        }
        // Latch before calling ws.send: even a send error is not proof of no write.
        phase = "renaming";
        send(request);
      } else if (phase === "renaming") {
        if (result === null || Object.keys(result).length !== 0) {
          // Including an RPC error: this transport assumes no non-mutation guarantee.
          finish({ kind: "unknown", reason: "unconfirmed-reply" });
        } else if (current()) {
          finish({ kind: "accepted" });
        }
      }
    });

    function send(text: string): void {
      try {
        socket.send(text, (error) => { if (error) interrupt("connection"); });
      } catch {
        interrupt("connection");
      }
    }
  }

  if (current()) {
    timer = setTimeout(() => interrupt("timeout"), Math.max(0, deadline - performance.now()));
    if (signal !== undefined) abortListener = addAbortListener(signal, () => interrupt("aborted"));
    unwatchReadiness = watchReadiness(readiness, onReady);
  }
  return { outcome, socketClosed };
}
