/**
 * The reporter's outgoing SessionPeers listings and SessionSend messages
 * (issue #1020; opt-in grant only). Both share one bound on calls in flight.
 *
 * Nothing here connects, reconnects or retries. Before the write every failure
 * is definite (`unavailable`/`refused`). Afterwards a deadline, cancellation or
 * disconnect is `unknown` for a send, which may have been delivered, and
 * `unavailable` for a listing, which is never reported in part.
 */

import { randomUUID } from "node:crypto";
import {
  SESSION_MESSAGING_MODE,
  SessionPeerListAssembler,
  encodeFrame,
  parsePeerListRequest,
  parsePeerSendRequest,
  type SessionHostBootstrap,
  type SessionHostMessage,
  type SessionHostPeerListResult,
  type SessionHostPeerSendResult,
} from "./protocol";
import {
  ReporterCallLedger,
  reporterResolver,
  sameReporterLink,
  tokenMatches,
  type ReporterCall,
  type ReporterLink,
  type ReporterOutbound,
} from "./reporter-calls";
import {
  SESSION_PEER_TIMEOUT_MS,
  isSessionPeerSend,
  type SessionPeerClient,
  type SessionPeerListing,
  type SessionPeerResult,
  type SessionPeerSend,
} from "./session-peer";
import { isPiWorkerRuntime } from "./session-peer-pi";

const MAX_CONCURRENT_PEER_REQUESTS = 2;
/** Caller deadline for one SessionPeers list/send answer; above the broker's own deadline. */
const DEFAULT_SESSION_PEER_TIMEOUT_MS = SESSION_PEER_TIMEOUT_MS + 2_000;
const UNAVAILABLE_PEER_LISTING: SessionPeerListing = Object.freeze({ outcome: "unavailable", peers: Object.freeze([]) });

/** The exact native conversation a call speaks for. */
export interface PeerSender {
  readonly sessionId: string;
  readonly sessionEpoch: number;
}

/** The reporter's connection, plus its proof of who is calling on it. */
export interface ReporterPeerOutbound extends ReporterOutbound {
  /** Undefined unless the host observes this same conversation and no shutdown is being decided. */
  provenSender(): PeerSender | undefined;
}

type PeerOperation =
  | {
    readonly kind: "list";
    readonly assembler: SessionPeerListAssembler;
    readonly resolve: (listing: SessionPeerListing) => void;
  }
  | { readonly kind: "send"; readonly resolve: (result: SessionPeerResult) => void };

export class ReporterPeerCalls {
  /** Opt-in SessionPeers messaging, fixed by the immutable host-issued bootstrap marker. */
  readonly granted: boolean;
  readonly client: SessionPeerClient;
  readonly #bootstrap: SessionHostBootstrap;
  readonly #outbound: ReporterPeerOutbound;
  readonly #timeoutMs: () => number | undefined;
  readonly #calls = new ReporterCallLedger<PeerOperation>(MAX_CONCURRENT_PEER_REQUESTS);

  constructor(bootstrap: SessionHostBootstrap, outbound: ReporterPeerOutbound, timeoutMs: () => number | undefined = () => undefined) {
    this.#bootstrap = bootstrap;
    this.#outbound = outbound;
    this.#timeoutMs = timeoutMs;
    this.granted = bootstrap.sessionMessaging === SESSION_MESSAGING_MODE;
    this.client = Object.freeze({
      peers: (signal?: AbortSignal) => this.#list(signal),
      send: (input: SessionPeerSend, signal?: AbortSignal) => this.#send(input, signal),
    });
  }

  /** Applies one list page or send result. False is a protocol violation: the caller closes the connection. */
  accept(link: ReporterLink, message: SessionHostPeerListResult | SessionHostPeerSendResult): boolean {
    if (message.instanceId !== this.#bootstrap.instanceId || message.generation !== this.#bootstrap.generation
      || !tokenMatches(message.token, this.#bootstrap.token)) return false;
    const call = this.#calls.answeredBy(message.requestId);
    if (call === "settled") return true; // Late reply after timeout/cancellation.
    if (call === "unknown") return false;
    const { operation } = call;
    if (sameReporterLink(call.link, link)) {
      if (message.type === "peer_send_result" && operation.kind === "send") {
        if (this.#calls.close(call)) operation.resolve(message.result);
        return true;
      }
      if (message.type === "peer_list_result" && operation.kind === "list") {
        const step = operation.assembler.accept(message);
        if (step.status === "pending") return true;
        if (step.status === "done") {
          if (this.#calls.close(call)) operation.resolve(step.listing);
          return true;
        }
      }
    }
    // Another connection's call, the other operation's reply, or out-of-order,
    // inconsistent, or over-bound pages: never a partial listing.
    this.#lose(call);
    return false;
  }

  disconnected(socket: object, generation?: number): void {
    for (const call of this.#calls.writtenOn(socket, generation)) this.#lose(call);
  }

  #list(signal: AbortSignal | undefined): Promise<SessionPeerListing> {
    const sender = this.#admit(signal);
    if (sender === "refused") return Promise.resolve({ outcome: "refused", peers: [] });
    if (sender === "unavailable") return Promise.resolve(UNAVAILABLE_PEER_LISTING);
    const requestId = randomUUID();
    const frame = this.#encode(parsePeerListRequest({ ...this.#envelope(requestId, sender), type: "peer_list_request" }));
    const link = this.#outbound.link();
    if (frame === undefined || !link) return Promise.resolve(UNAVAILABLE_PEER_LISTING);
    return new Promise((resolve) => {
      const assembler = new SessionPeerListAssembler(requestId);
      this.#dispatch(requestId, link, frame, { kind: "list", assembler, resolve: reporterResolver(resolve) }, signal);
    });
  }

  #send(input: SessionPeerSend, signal: AbortSignal | undefined): Promise<SessionPeerResult> {
    let send: unknown;
    try {
      // Copy exactly the three contract fields once; extra caller keys never reach the wire.
      send = { hostId: input.hostId, sessionId: input.sessionId, message: input.message };
    } catch {
      return Promise.resolve("refused");
    }
    if (!isSessionPeerSend(send)) return Promise.resolve("refused");
    const sender = this.#admit(signal);
    if (sender === "refused" || sender === "unavailable") return Promise.resolve(sender);
    const requestId = randomUUID();
    const frame = this.#encode(parsePeerSendRequest({
      ...this.#envelope(requestId, sender), type: "peer_send_request", send,
    }));
    if (frame === undefined) return Promise.resolve("refused");
    const link = this.#outbound.link();
    if (!link) return Promise.resolve("unavailable");
    return new Promise((resolve) => {
      this.#dispatch(requestId, link, frame, { kind: "send", resolve: reporterResolver(resolve) }, signal);
    });
  }

  /** Who a new call speaks for, or why it is definitely not sent. */
  #admit(signal: AbortSignal | undefined): PeerSender | "refused" | "unavailable" {
    try {
      if (signal?.aborted) return "unavailable";
    } catch {
      return "unavailable";
    }
    if (!this.granted || isPiWorkerRuntime()) return "refused";
    if (!this.#outbound.ready() || this.#calls.full()) return "unavailable";
    return this.#outbound.provenSender() ?? "unavailable";
  }

  #envelope(requestId: string, sender: PeerSender): Record<string, unknown> {
    return {
      version: 1,
      instanceId: this.#bootstrap.instanceId,
      generation: this.#bootstrap.generation,
      token: this.#bootstrap.token,
      requestId,
      senderSessionId: sender.sessionId,
      senderSessionEpoch: sender.sessionEpoch,
    };
  }

  #encode(request: SessionHostMessage | undefined): string | undefined {
    try {
      return request && encodeFrame(request);
    } catch {
      return undefined;
    }
  }

  #dispatch(
    requestId: string,
    link: ReporterLink,
    frame: string,
    operation: PeerOperation,
    signal: AbortSignal | undefined,
  ): void {
    const call = this.#calls.open(requestId, link, operation, {
      timeoutMs: this.#timeoutMs() ?? DEFAULT_SESSION_PEER_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      expired: (expired) => this.#lose(expired),
      aborted: (aborted) => this.#lose(aborted),
    });
    // A synchronous write refusal accepted nothing, so it too is definite.
    if ((signal?.aborted || !this.#outbound.live(link) || !this.#outbound.write(frame)) && this.#calls.close(call)) {
      if (operation.kind === "list") operation.resolve(UNAVAILABLE_PEER_LISTING);
      else operation.resolve("unavailable");
    }
  }

  /** After the write a lost send may have been delivered; a lost listing is only unavailable. */
  #lose(call: ReporterCall<PeerOperation>): void {
    if (!this.#calls.close(call)) return;
    if (call.operation.kind === "list") call.operation.resolve(UNAVAILABLE_PEER_LISTING);
    else call.operation.resolve("unknown");
  }
}
