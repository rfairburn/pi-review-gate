/**
 * Lifetime of authenticated native MCP connections and the tool calls on them.
 *
 * Two lifetimes are deliberately separate. A connection ends when its socket
 * does: its calls are aborted and detached, so a late result is dropped and
 * never retried. The broker-wide slot of a call ends only when the endpoint's
 * promise settles, because an abort cannot prove that the owner stopped.
 *
 * The broker authenticates the hello, decodes and encodes frames, calls the
 * endpoint object, and owns the socket.
 */

import { abortQuietly, DeliveryCapacity } from "./broker-delivery-primitives";
import {
  MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION,
  MAX_NATIVE_MCP_REQUEST_FRAME_BYTES,
  NativeMcpFrameReader,
  type NativeMcpClientFrame,
  type NativeMcpRequestFrame,
} from "./native-mcp-protocol";
import type { NativeCliBackend } from "./session-backend";

/**
 * Broker-wide authenticated native MCP requests in flight, across every lane.
 * Applied only after authentication and beside the per-connection bound.
 */
const MAX_NATIVE_MCP_IN_FLIGHT = 32;

/**
 * #839: authenticated connections one Codex native MCP registration may hold
 * open at once. The native Codex CLI starts one stdio server process per loaded
 * thread (its root, an in-session `/new`, `/resume`, or `/fork` successor, and
 * each attached child agent), so a Codex lane is not one connection. Every
 * Codex call names its provider thread, and the trusted owner serves a call
 * only when that thread is its bound root; a connection itself grants nothing.
 */
export const MAX_NATIVE_MCP_CODEX_CONNECTIONS = 16;

/** #839: authenticated connections one Codex registration admits over its whole lifetime. */
export const MAX_NATIVE_MCP_CODEX_ADMISSIONS = 256;

/**
 * #911: authenticated connections one Claude registration opted into
 * continuity may hold open at once. A real Claude Code Agents view was seen
 * running three stdio server processes from one configuration; this leaves
 * headroom for more views and for a relay's replacement connection while its
 * old one is still being torn down. There is deliberately no lifetime budget:
 * a closed connection frees its slot, so a long session can keep recovering.
 */
export const MAX_NATIVE_MCP_CLAUDE_CONTINUITY_CONNECTIONS = 8;

/** How many connections one registration admits. No policy ever evicts a live one. */
export interface McpAdmissionPolicy {
  readonly concurrent: number;
  readonly lifetime: number;
  /** A full lane tells an authenticated relay so, instead of closing silently. */
  readonly reportsCapacity: boolean;
}

export function mcpAdmissionPolicy(backend: NativeCliBackend, continuity: boolean): McpAdmissionPolicy {
  if (backend === "codex") {
    return {
      concurrent: MAX_NATIVE_MCP_CODEX_CONNECTIONS,
      lifetime: continuity ? Number.POSITIVE_INFINITY : MAX_NATIVE_MCP_CODEX_ADMISSIONS,
      reportsCapacity: continuity,
    };
  }
  return continuity
    ? {
      concurrent: MAX_NATIVE_MCP_CLAUDE_CONTINUITY_CONNECTIONS,
      lifetime: Number.POSITIVE_INFINITY,
      reportsCapacity: true,
    }
    // First authenticated connection wins for the registration's lifetime.
    : { concurrent: 1, lifetime: 1, reportsCapacity: false };
}

/** How one request ended. `busy` means the endpoint was never called. */
export type McpCallOutcome =
  | { readonly settled: "value"; readonly value: unknown }
  | { readonly settled: "failed" }
  | { readonly settled: "busy" };

/** One registration's codec and endpoint. */
export interface McpDeliveryOwner {
  /** Strict decode of one relay line; `undefined` is a protocol violation. */
  decode(line: string): NativeMcpClientFrame | undefined;
  /** Calls the endpoint. It may throw, or return a value, promise, or thenable. */
  invoke(frame: NativeMcpRequestFrame, signal: AbortSignal): unknown;
}

/** What a connection may do to its socket. */
export interface McpDeliveryTransport {
  reply(frame: NativeMcpRequestFrame, outcome: McpCallOutcome): void;
  /** Destroys the connection, which reports back through {@link McpDelivery.close}. */
  close(): void;
}

interface McpDeliveryHost extends McpDeliveryOwner {
  revoked(): boolean;
  reserveCall(): (() => void) | undefined;
  detach(delivery: McpDelivery): void;
}

/** Broker-wide MCP call budget, across every source. */
export class McpDeliveryLane {
  readonly #calls: DeliveryCapacity;

  constructor(inFlightLimitOverride: () => number | undefined) {
    this.#calls = new DeliveryCapacity(() => inFlightLimitOverride() ?? MAX_NATIVE_MCP_IN_FLIGHT);
  }

  /** Calls whose endpoint promise has not settled, whether or not anyone still waits. */
  get inFlight(): number {
    return this.#calls.held;
  }

  openSource(policy: McpAdmissionPolicy, owner: McpDeliveryOwner): McpDeliverySource {
    return new McpDeliverySource(policy, owner, this.#calls);
  }
}

/** One registration's connections, from registration to revocation. */
class McpDeliverySource {
  readonly #policy: McpAdmissionPolicy;
  readonly #host: McpDeliveryHost;
  /** Open connections, oldest first. */
  readonly #connections = new Map<McpDelivery, McpDeliveryTransport>();
  #admissions = 0;
  #revoked = false;

  constructor(policy: McpAdmissionPolicy, owner: McpDeliveryOwner, calls: DeliveryCapacity) {
    this.#policy = policy;
    this.#host = {
      decode: (line) => owner.decode(line),
      invoke: (frame, signal) => owner.invoke(frame, signal),
      revoked: () => this.#revoked,
      reserveCall: () => DeliveryCapacity.reserve(calls),
      detach: (delivery) => { this.#connections.delete(delivery); },
    };
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  /**
   * Identity of the newest open connection (#682). Only a registration that
   * admits exactly one connection can use it as continuity evidence.
   */
  get liveConnection(): object | undefined {
    if (this.#revoked) return undefined;
    let newest: McpDelivery | undefined;
    for (const delivery of this.#connections.keys()) newest = delivery;
    return newest?.identity;
  }

  /** Admits one exactly authenticated connection, or says how to refuse it. */
  admit(transport: McpDeliveryTransport): McpDelivery | "capacity" | "refused" {
    if (this.#revoked || this.#admissions >= this.#policy.lifetime) return "refused";
    if (this.#connections.size >= this.#policy.concurrent) {
      return this.#policy.reportsCapacity ? "capacity" : "refused";
    }
    const delivery = new McpDelivery(transport, this.#host);
    this.#connections.set(delivery, transport);
    this.#admissions += 1;
    return delivery;
  }

  /**
   * Refuses every later connection and frame; false when already revoked. It
   * aborts nothing, so a caller can revoke several sources before any owner's
   * abort listener runs, then close each.
   */
  revoke(): boolean {
    if (this.#revoked) return false;
    this.#revoked = true;
    return true;
  }

  closeConnections(): void {
    for (const transport of [...this.#connections.values()]) transport.close();
  }
}
export type { McpDeliverySource };

/** One authenticated connection: its framing, its sequence space, and its calls. */
class McpDelivery {
  /** Opaque identity of this authenticated connection (#682); never wire data. */
  readonly identity: object = Object.freeze({});
  readonly #transport: McpDeliveryTransport;
  readonly #host: McpDeliveryHost;
  readonly #reader = new NativeMcpFrameReader(MAX_NATIVE_MCP_REQUEST_FRAME_BYTES);
  /** Calls this connection still awaits; the controller fences a late settlement. */
  readonly #calls = new Map<number, AbortController>();
  /** Highest accepted request seq; a request must exceed it. */
  #lastSeq = 0;
  #closed = false;

  constructor(transport: McpDeliveryTransport, host: McpDeliveryHost) {
    this.#transport = transport;
    this.#host = host;
  }

  /** Bounded framing of received bytes; overflow or invalid UTF-8 closes the connection. */
  receive(chunk: Buffer): void {
    if (this.#closed) return;
    const result = this.#reader.push(chunk, (line) => this.#receiveLine(line));
    if (result === "overflow" || result === "invalid_utf8") this.#transport.close();
  }

  /** The connection is gone: detaches every reply, then aborts the calls behind them. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const abandoned = [...this.#calls.values()];
    this.#calls.clear();
    this.#host.detach(this);
    for (const controller of abandoned) abortQuietly(controller);
  }

  /** One relay frame; false stops reading this chunk. */
  #receiveLine(line: string): boolean {
    if (this.#closed || this.#host.revoked()) return false;
    const frame = this.#host.decode(line);
    const violation = frame === undefined
      // Cancelling a request that was never sent is a violation, and so is
      // reusing a correlation number or going back to an earlier one.
      || (frame.type === "native_mcp_cancel" ? frame.seq > this.#lastSeq : frame.seq <= this.#lastSeq);
    if (frame === undefined || violation) {
      this.#transport.close();
      return false;
    }
    if (frame.type === "native_mcp_cancel") {
      // A cancel crossing its response is normal and changes nothing.
      const controller = this.#calls.get(frame.seq);
      if (controller) abortQuietly(controller);
    } else {
      this.#lastSeq = frame.seq;
      this.#request(frame);
    }
    return !this.#closed;
  }

  /** Calls the endpoint exactly once for an admitted request; never retried. */
  #request(frame: NativeMcpRequestFrame): void {
    const releaseSlot = this.#calls.size >= MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION
      ? undefined
      : this.#host.reserveCall();
    if (releaseSlot === undefined) {
      this.#transport.reply(frame, { settled: "busy" });
      return;
    }
    const controller = new AbortController();
    this.#calls.set(frame.seq, controller);
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(this.#host.invoke(frame, controller.signal));
    } catch (error) {
      promise = Promise.reject(error);
    }
    const settle = (outcome: McpCallOutcome): void => {
      // The owner's work is over: only now does the broker-wide slot return,
      // whether or not the connection is still open to hear the answer.
      releaseSlot();
      if (this.#calls.get(frame.seq) !== controller) return;
      this.#calls.delete(frame.seq);
      if (this.#host.revoked()) return;
      this.#transport.reply(frame, outcome);
    };
    promise.then(
      (value) => settle({ settled: "value", value }),
      () => settle({ settled: "failed" }),
    );
  }
}
export type { McpDelivery };
