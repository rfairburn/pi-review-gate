/**
 * Lifetime of held native review requests.
 *
 * Two independent lifetimes end here. The host's signal is aborted only while
 * its review is still running: once it has settled, the socket merely carries a
 * reply, and closing it is not a cancellation. An admitted slot returns only
 * after BOTH the host settled and the socket closed, so neither abandoned review
 * work nor an unread verdict escapes the lane's bounds.
 *
 * At most one answer frame is ever written. A verdict with a tracked handoff
 * settles it as `not-written`, `uncertain`, or `handed-off`.
 *
 * The broker authenticates the request, decides when a connection leaves the
 * pre-auth pool, and owns the socket.
 */

import { createHash } from "node:crypto";
import { abortQuietly, DeliveryCapacity, ONE_SHOT_CLOSE_TIMEOUT_MS } from "./broker-delivery-primitives";
import { takeNativeReviewHandoff, type Handoff } from "./native-review-handoff";
import {
  encodeNativeReviewServerFrame,
  parseNativeReviewVerdict,
  type NativeReviewRequest,
  type NativeReviewServerFrame,
  type NativeReviewVerdict,
} from "./native-review-hook-protocol";

/**
 * Per-source simultaneous held native review requests. A row can only have one
 * turn in flight in practice, but a provider may overlap a `Stop` with a queued
 * `UserPromptSubmit`; this bound admits that much and refuses anything wider as
 * `busy` instead of letting one row occupy the whole lane.
 */
const MAX_NATIVE_REVIEW_REQUESTS_PER_SOURCE = 2;

/**
 * Broker-wide held native review requests, across every row. Each held request
 * is an in-flight host callback, so this is the lane's real concurrency bound:
 * a host that cannot answer this many turns at once answers `busy` (and the
 * relay tells the user the turn was not reviewed) rather than queueing verdicts
 * behind each other past the provider's own hook timeout.
 */
const MAX_NATIVE_REVIEW_REQUESTS = 8;

/** The host's review callback, bound once at registration. */
export type NativeReviewer = (request: NativeReviewRequest, signal: AbortSignal) => Promise<NativeReviewVerdict>;

/** What a delivery may do to its connection. Either write may throw. */
export interface ReviewDeliveryTransport {
  /** The request holds a slot, so the connection leaves the pre-auth pool. */
  admitted(): void;
  /** Writes a frame, leaving the socket open; `flushed` runs once it has left. */
  write(frame: string, flushed?: () => void): void;
  /** Writes the last frame and ends the socket. */
  end(frame: string): void;
  /** Destroys the connection, which reports back through {@link ReviewDelivery.close}. */
  close(): void;
}

interface HandoffReceipt {
  readonly expected: Buffer;
  received: Buffer;
  readonly settle: Handoff;
}

type ReleaseSlot = () => void;

/** A refused request is answered without ever holding a slot. */
type ReviewState =
  | { readonly phase: "intake" }
  | { readonly phase: "reviewing"; readonly controller: AbortController; readonly releaseSlot: ReleaseSlot }
  /** The socket closed first; only the host's settlement is outstanding. */
  | { readonly phase: "abandoned"; readonly releaseSlot: ReleaseSlot }
  /** The host settled (or was never asked) and no answer has been chosen yet. */
  | { readonly phase: "deciding"; readonly releaseSlot: ReleaseSlot | undefined }
  | {
    readonly phase: "answered";
    readonly releaseSlot: ReleaseSlot | undefined;
    receipt?: HandoffReceipt;
    closeTimer?: NodeJS.Timeout;
  }
  | { readonly phase: "closed" };

interface ReviewDeliveryHost {
  readonly review: NativeReviewer;
  reserve(): ReleaseSlot | undefined;
  revoked(): boolean;
}

const FAILED: NativeReviewServerFrame = { version: 1, type: "native_review_error", code: "failed" };
const BUSY: NativeReviewServerFrame = { version: 1, type: "native_review_error", code: "busy" };

/** Broker-wide held review budget, across every source. */
export class ReviewDeliveryLane {
  readonly #requests: DeliveryCapacity;

  constructor(inFlightLimitOverride: () => number | undefined) {
    this.#requests = new DeliveryCapacity(() => inFlightLimitOverride() ?? MAX_NATIVE_REVIEW_REQUESTS);
  }

  get inFlight(): number {
    return this.#requests.held;
  }

  openSource(review: NativeReviewer): ReviewDeliverySource {
    return new ReviewDeliverySource(review, this.#requests);
  }
}

/** One registration's share of the lane, from registration to revocation. */
class ReviewDeliverySource {
  readonly #requests = new DeliveryCapacity(() => MAX_NATIVE_REVIEW_REQUESTS_PER_SOURCE);
  readonly #host: ReviewDeliveryHost;
  #revoked = false;

  constructor(review: NativeReviewer, laneRequests: DeliveryCapacity) {
    this.#host = {
      review,
      reserve: () => DeliveryCapacity.reserve(laneRequests, this.#requests),
      revoked: () => this.#revoked,
    };
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  /** Drops every later verdict; false when already revoked. The broker then closes the sockets. */
  revoke(): boolean {
    if (this.#revoked) return false;
    this.#revoked = true;
    return true;
  }

  open(transport: ReviewDeliveryTransport): ReviewDelivery {
    return new ReviewDelivery(transport, this.#host);
  }
}
export type { ReviewDeliverySource };

/** One authenticated connection's single held request. */
class ReviewDelivery {
  readonly #transport: ReviewDeliveryTransport;
  readonly #host: ReviewDeliveryHost;
  #state: ReviewState = { phase: "intake" };

  constructor(transport: ReviewDeliveryTransport, host: ReviewDeliveryHost) {
    this.#transport = transport;
    this.#host = host;
  }

  /**
   * Admits the request and asks the host exactly once, or answers `busy`. There
   * is deliberately no deadline on the held verdict: the provider's own hook
   * timeout ends a wait the host cannot finish.
   */
  start(request: NativeReviewRequest): void {
    if (this.#state.phase !== "intake") return;
    const releaseSlot = this.#host.reserve();
    if (releaseSlot === undefined) {
      // Never admitted, so the connection stays in the bounded pre-auth pool and
      // under its deadline until this refusal has flushed.
      this.#state = { phase: "deciding", releaseSlot: undefined };
      this.#answer(BUSY);
      return;
    }
    const controller = new AbortController();
    this.#state = { phase: "reviewing", controller, releaseSlot };
    this.#transport.admitted();
    // An async wrapper always yields a fresh native promise: a synchronous
    // throw, a rejection, or a thenable whose own `then` accessor throws all
    // become a rejection of it, so attaching the callbacks can never throw.
    const { review } = this.#host;
    const promise = (async () => review(request, controller.signal))();
    promise.then(
      // Nothing awaits these callbacks, so anything thrown inside one would
      // otherwise surface as an unhandled rejection.
      (verdict) => {
        try {
          this.#hostSettled({ verdict });
        } catch {
          this.#answer(FAILED);
          this.#transport.close();
        }
      },
      () => {
        try {
          this.#hostSettled(undefined);
        } catch {
          this.#transport.close();
        }
      },
    );
  }

  /** Bytes after the request: only an awaited handoff receipt may follow it. */
  receive(chunk: Buffer): void {
    const receipt = this.#state.phase === "answered" ? this.#state.receipt : undefined;
    // Reject excess before buffering it.
    if (receipt && receipt.received.length + chunk.length <= receipt.expected.length) {
      receipt.received = Buffer.concat([receipt.received, chunk]);
      return;
    }
    this.#transport.close();
  }

  /**
   * The peer ended its write side. With its exact receipt the verdict was handed
   * off; otherwise it can no longer be answered, so a running review is aborted.
   */
  peerEnded(): void {
    const state = this.#state;
    if (state.phase === "answered" && state.receipt?.expected.equals(state.receipt.received)) {
      const { settle } = state.receipt;
      state.receipt = undefined;
      settle("handed-off");
    }
    this.#transport.close();
  }

  /** The connection is gone; idempotent. */
  close(): void {
    const state = this.#state;
    switch (state.phase) {
      case "reviewing":
        // Aborting cannot prove the host stopped: the slot waits for its promise.
        this.#state = { phase: "abandoned", releaseSlot: state.releaseSlot };
        abortQuietly(state.controller);
        return;
      case "answered":
        this.#state = { phase: "closed" };
        state.receipt?.settle("uncertain");
        state.releaseSlot?.();
        clearTimeout(state.closeTimer);
        return;
      case "deciding":
        this.#state = { phase: "closed" };
        state.releaseSlot?.();
        return;
      case "intake":
        this.#state = { phase: "closed" };
        return;
      case "abandoned":
      case "closed":
        return;
    }
  }

  /** `undefined` is a host that threw or rejected. */
  #hostSettled(outcome: { readonly verdict: NativeReviewVerdict } | undefined): void {
    const state = this.#state;
    if (state.phase !== "reviewing" && state.phase !== "abandoned") return;
    const handoff = outcome === undefined ? undefined : takeNativeReviewHandoff(outcome.verdict);
    if (state.phase === "abandoned" || this.#host.revoked()) {
      // The provider hook is gone: a late verdict is dropped, never queued.
      this.#state = { phase: "closed" };
      handoff?.("not-written");
      state.releaseSlot();
      return;
    }
    this.#state = { phase: "deciding", releaseSlot: state.releaseSlot };
    let verdict: NativeReviewVerdict | undefined;
    try {
      // A resolved verdict is still caller-supplied data whose getters may throw.
      verdict = outcome === undefined ? undefined : parseNativeReviewVerdict(outcome.verdict);
    } catch {
      verdict = undefined;
    }
    if (verdict === undefined) {
      handoff?.("not-written");
      this.#answer(FAILED);
      return;
    }
    this.#answer({
      version: 1,
      type: "native_review_response",
      action: verdict.action,
      ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
      ...(verdict.userMessage === undefined ? {} : { userMessage: verdict.userMessage }),
    }, handoff);
  }

  /** Writes the one answer frame, if the connection is still waiting for it. */
  #answer(frame: NativeReviewServerFrame, handoff?: Handoff): void {
    const state = this.#state;
    if (state.phase !== "deciding") return;
    const answered: Extract<ReviewState, { phase: "answered" }> = {
      phase: "answered",
      releaseSlot: state.releaseSlot,
    };
    this.#state = answered;
    let encoded: string;
    let tracked = handoff;
    try {
      encoded = encodeNativeReviewServerFrame(frame);
    } catch {
      // A verdict that cannot fit its own bound is a failed review, never a
      // truncated frame and never a block.
      tracked?.("not-written");
      tracked = undefined;
      encoded = encodeNativeReviewServerFrame(FAILED);
    }
    try {
      if (frame === BUSY) {
        this.#transport.write(encoded, () => this.#transport.close());
        return;
      }
      if (tracked) {
        answered.receipt = {
          expected: createHash("sha256").update(encoded).digest(),
          received: Buffer.alloc(0),
          settle: tracked,
        };
        this.#transport.write(encoded);
      } else {
        this.#transport.end(encoded);
      }
    } catch {
      this.#transport.close();
      return;
    }
    if (this.#state !== answered) return;
    // Bounds only an answered socket that lingers half-closed.
    answered.closeTimer = setTimeout(() => this.#transport.close(), ONE_SHOT_CLOSE_TIMEOUT_MS);
    answered.closeTimer.unref?.();
  }
}
export type { ReviewDelivery };
