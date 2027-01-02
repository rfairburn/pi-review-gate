/**
 * Lifetime of authenticated one-shot native hook and status-line deliveries.
 *
 * A delivery holds its slot from admission until its socket is gone: neither
 * the consumer callback returning nor the ACK being queued gives it back. An
 * over-bound lifecycle delivery is refused with its own ACK and counted against
 * a separate refusal bound until that ACK has flushed. Status-line samples are
 * display only, so they have a separate budget, and one that cannot be admitted
 * is dropped without an ACK, leaving only a loss cutoff on its source.
 *
 * The broker authenticates the frame, contains the consumer callbacks, encodes
 * the ACK, and owns the socket.
 */

import { DeliveryCapacity, ONE_SHOT_CLOSE_TIMEOUT_MS } from "./broker-delivery-primitives";
import { nativeHookMonotonicMs } from "./native-hook-protocol";

/**
 * Per-source simultaneous authenticated native hook deliveries. Native hooks
 * may overlap inside one launch, but each one-shot delivery occupies a bounded
 * authenticated slot until its acknowledgement close.
 */
const MAX_NATIVE_HOOK_DELIVERIES_PER_SOURCE = 8;

/**
 * Broker-wide simultaneous authenticated native hook deliveries. The broker's
 * shared pre-auth listener pool is separate; this bound is applied only AFTER a
 * native source authenticates.
 */
const MAX_NATIVE_HOOK_DELIVERIES = 32;

// Display-only statusLine callbacks have their own post-auth budget: even
// clients that hold these sockets open cannot consume a lifecycle slot.
const MAX_CLAUDE_STATUS_LINE_DELIVERIES = 8;
const MAX_CLAUDE_STATUS_LINE_DELIVERIES_PER_SOURCE = 2;

/**
 * Separate bound for authenticated native deliveries refused by post-auth
 * admission. Each refused socket remains counted only until its fixed ACK is
 * flushed and the socket is destroyed; the cap prevents a half-open client
 * that never sends FIN from retaining connections outside both admission pools.
 */
const MAX_NATIVE_HOOK_REFUSED_CONNECTIONS = 8;
const NATIVE_HOOK_REFUSED_CLOSE_TIMEOUT_MS = 250;

/** What a delivery may do to its socket. Either write may throw. */
export interface HookDeliveryTransport {
  /** Queues the fixed accepted ACK and ends the socket. */
  acknowledge(): void;
  /** Queues the fixed refusal ACK; `flushed` runs once it has left. */
  refuse(flushed: () => void): void;
  /** Destroys the connection, which reports back through {@link HookDelivery.close}. */
  close(): void;
}

/** Consumer callbacks of one lifecycle delivery, already contained by the caller. */
export interface HookDeliveryConsumer {
  deliver(): void;
  /** Reports the known observation loss; runs before the refusal is answered. */
  refused(): void;
}

type ReleaseSlot = () => void;

interface HookAdmission {
  lifecycle(): ReleaseSlot | undefined;
  statusLine(): ReleaseSlot | undefined;
  refusal(): ReleaseSlot | undefined;
}

/** Broker-wide hook budgets, across every source. */
export class HookDeliveryLane {
  readonly #lifecycle: DeliveryCapacity;
  readonly #statusLine = new DeliveryCapacity(() => MAX_CLAUDE_STATUS_LINE_DELIVERIES);
  readonly #refusals = new DeliveryCapacity(() => MAX_NATIVE_HOOK_REFUSED_CONNECTIONS);

  constructor(lifecycleLimitOverride: () => number | undefined) {
    this.#lifecycle = new DeliveryCapacity(() => lifecycleLimitOverride() ?? MAX_NATIVE_HOOK_DELIVERIES);
  }

  openSource(): HookDeliverySource {
    return new HookDeliverySource(this.#lifecycle, this.#statusLine, this.#refusals);
  }

  counts(): { readonly deliveries: number; readonly refused: number } {
    return { deliveries: this.#lifecycle.held, refused: this.#refusals.held };
  }
}

/** One registration's share of the lane, and its status-line loss cutoff. */
class HookDeliverySource {
  readonly #lifecycle = new DeliveryCapacity(() => MAX_NATIVE_HOOK_DELIVERIES_PER_SOURCE);
  readonly #statusLine = new DeliveryCapacity(() => MAX_CLAUDE_STATUS_LINE_DELIVERIES_PER_SOURCE);
  readonly #admission: HookAdmission;
  #statusLineLossAt: number | undefined;

  constructor(laneLifecycle: DeliveryCapacity, laneStatusLine: DeliveryCapacity, laneRefusals: DeliveryCapacity) {
    this.#admission = {
      lifecycle: () => DeliveryCapacity.reserve(laneLifecycle, this.#lifecycle),
      statusLine: () => {
        const release = DeliveryCapacity.reserve(laneStatusLine, this.#statusLine);
        // Keep a single cutoff on this authenticated source: an older sample in
        // flight cannot restore a model after a possible change was missed.
        if (release === undefined) this.#statusLineLossAt = nativeHookMonotonicMs();
        return release;
      },
      refusal: () => DeliveryCapacity.reserve(laneRefusals),
    };
  }

  /** When a display sample was last dropped for lack of capacity. */
  get statusLineLossAt(): number | undefined {
    return this.#statusLineLossAt;
  }

  /** Starts the delivery of one authenticated connection; it holds nothing yet. */
  open(transport: HookDeliveryTransport): HookDelivery {
    return new HookDelivery(transport, this.#admission);
  }
}
export type { HookDeliverySource };

/** One authenticated connection's single delivery. */
class HookDelivery {
  readonly #transport: HookDeliveryTransport;
  readonly #admission: HookAdmission;
  #phase: "authenticated" | "delivering" | "draining" | "closed" = "authenticated";
  /** The one slot this connection occupies: lifecycle, status-line, or refusal. */
  #releaseSlot: ReleaseSlot | undefined;
  #closeTimer: NodeJS.Timeout | undefined;

  constructor(transport: HookDeliveryTransport, admission: HookAdmission) {
    this.#transport = transport;
    this.#admission = admission;
  }

  /** Delivers one lifecycle event or failure, or refuses it over the bound. */
  deliver(consumer: HookDeliveryConsumer): void {
    if (this.#phase !== "authenticated") return;
    this.#phase = "delivering";
    this.#releaseSlot = this.#admission.lifecycle();
    if (this.#releaseSlot === undefined) {
      consumer.refused();
      this.#refuse();
      return;
    }
    consumer.deliver();
    this.#acknowledge();
  }

  /** Delivers one display sample; without an owner or capacity it only closes. */
  deliverStatusLine(show: (() => void) | undefined): void {
    if (this.#phase !== "authenticated") return;
    this.#phase = "delivering";
    this.#releaseSlot = show === undefined ? undefined : this.#admission.statusLine();
    if (show === undefined || this.#releaseSlot === undefined) {
      this.#transport.close();
      return;
    }
    show();
    this.#acknowledge();
  }

  /** The connection is gone: everything it held returns now, once. */
  close(): void {
    if (this.#phase === "closed") return;
    this.#phase = "closed";
    clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
    this.#releaseSlot?.();
  }

  #acknowledge(): void {
    // A release inside the consumer callback may already have closed the
    // connection; the ACK is then simply skipped.
    if (this.#phase !== "delivering") return;
    this.#phase = "draining";
    try {
      this.#transport.acknowledge();
    } catch {
      this.#transport.close();
      return;
    }
    this.#closeAfter(ONE_SHOT_CLOSE_TIMEOUT_MS);
  }

  #refuse(): void {
    if (this.#phase !== "delivering") return;
    this.#phase = "draining";
    this.#releaseSlot = this.#admission.refusal();
    if (this.#releaseSlot === undefined) {
      // Prompt refusal at the refusal bound: no ACK, no lingering socket.
      this.#transport.close();
      return;
    }
    // The flush callback normally closes as soon as the tiny frame is out; the
    // short timer is only a fallback for a stuck transport.
    this.#closeAfter(NATIVE_HOOK_REFUSED_CLOSE_TIMEOUT_MS);
    try {
      this.#transport.refuse(() => this.#transport.close());
    } catch {
      this.#transport.close();
    }
  }

  #closeAfter(delayMs: number): void {
    if (this.#phase === "closed") return;
    this.#closeTimer = setTimeout(() => this.#transport.close(), delayMs);
    this.#closeTimer.unref?.();
  }
}
export type { HookDelivery };
