/**
 * Correlated calls from the reporter to its session host.
 *
 * SessionSpawn, SessionHosts and SessionPeers each own one ledger. The ledger
 * owns what makes a call answerable at most once: the request ids in flight,
 * the deadline and abort listener of each, and the bounded memory of settled
 * ids that separates a late reply from a forged one. It knows no frame, result
 * or outcome. What a deadline, cancellation, lost connection or reply means is
 * decided by the operation that owns the ledger.
 */

import { timingSafeEqual } from "node:crypto";

/** One connection as used by one native session generation. */
export interface ReporterLink {
  /** Compared by identity only; the reporter alone reads, writes, or closes it. */
  readonly socket: object;
  readonly generation: number;
}

/** What an outbound operation may ask of the reporter's live connection. */
export interface ReporterOutbound {
  /** Connected and open, with no graceful shutdown requested. */
  ready(): boolean;
  /** The connection a frame written now would use. */
  link(): ReporterLink | undefined;
  /** True while `link` is still that connection, open, with no graceful shutdown requested. */
  live(link: ReporterLink): boolean;
  /** False only when nothing was accepted. An accepted frame may already have reached the host. */
  write(frame: string): boolean;
}

export interface ReporterCall<Operation> {
  readonly requestId: string;
  readonly link: ReporterLink;
  readonly operation: Operation;
}

export interface ReporterCallTerms<Operation> {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  expired(call: ReporterCall<Operation>): void;
  aborted(call: ReporterCall<Operation>): void;
}

interface PendingCall<Operation> {
  readonly call: ReporterCall<Operation>;
  readonly timer: NodeJS.Timeout;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
}

const MAX_SETTLED_REQUEST_IDS = 64;

export class ReporterCallLedger<Operation> {
  readonly #maxPending: number;
  readonly #pending = new Map<string, PendingCall<Operation>>();
  /** Insertion-ordered; the oldest is forgotten first. */
  readonly #settled = new Set<string>();

  constructor(maxPending: number) {
    this.#maxPending = maxPending;
  }

  full(): boolean {
    return this.#pending.size >= this.#maxPending;
  }

  /** Registers a call, its deadline and its abort listener before anything is written. */
  open(
    requestId: string,
    link: ReporterLink,
    operation: Operation,
    terms: ReporterCallTerms<Operation>,
  ): ReporterCall<Operation> {
    const call: ReporterCall<Operation> = { requestId, link, operation };
    const { signal } = terms;
    const timer = setTimeout(() => terms.expired(call), Math.max(0, terms.timeoutMs));
    timer.unref?.();
    const abortListener = signal ? () => terms.aborted(call) : undefined;
    this.#pending.set(requestId, {
      call,
      timer,
      ...(signal ? { signal } : {}),
      ...(abortListener ? { abortListener } : {}),
    });
    if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
    return call;
  }

  /** Ends a call exactly once. False means another event already settled it. */
  close(call: ReporterCall<Operation>, beforeRemember?: () => void): boolean {
    const pending = this.#pending.get(call.requestId);
    if (pending?.call !== call) return false;
    this.#pending.delete(call.requestId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener("abort", pending.abortListener);
    beforeRemember?.();
    this.#settled.delete(call.requestId);
    this.#settled.add(call.requestId);
    for (const oldest of this.#settled) {
      if (this.#settled.size <= MAX_SETTLED_REQUEST_IDS) break;
      this.#settled.delete(oldest);
    }
    return true;
  }

  /** The call a reply answers, `settled` for a late reply, or `unknown` for an id never issued here. */
  answeredBy(requestId: string): ReporterCall<Operation> | "settled" | "unknown" {
    return this.#pending.get(requestId)?.call ?? (this.#settled.has(requestId) ? "settled" : "unknown");
  }

  /** Calls written on a lost connection, oldest first; every generation unless one is given. */
  writtenOn(socket: object, generation: number | undefined): ReporterCall<Operation>[] {
    return [...this.#pending.values()]
      .map((pending) => pending.call)
      .filter(({ link }) => link.socket === socket && (generation === undefined || link.generation === generation));
  }
}

/** A stale caller must not interrupt transport processing or another call's settlement. */
export function reporterResolver<T>(resolve: (value: T) => void): (value: T) => void {
  return (value) => {
    try { resolve(value); } catch { /* The call is already settled. */ }
  };
}

export function sameReporterLink(left: ReporterLink, right: ReporterLink): boolean {
  return left.socket === right.socket && left.generation === right.generation;
}

export function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
