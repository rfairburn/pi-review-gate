/**
 * Small building blocks the broker's native delivery lanes share. Neither holds
 * a delivery's state: every lane (./broker-hook-delivery, ./broker-mcp-delivery,
 * ./broker-review-delivery) decides for itself when capacity is taken and when
 * its own work is over.
 */

/** Bound on an answered one-shot native socket lingering half-closed. */
export const ONE_SHOT_CLOSE_TIMEOUT_MS = 2000;

/** Counted capacity. Only a successful reservation changes the count. */
export class DeliveryCapacity {
  #held = 0;
  readonly #limit: () => number;

  constructor(limit: () => number) {
    this.#limit = limit;
  }

  get held(): number {
    return this.#held;
  }

  /**
   * Takes one unit of EVERY given capacity, or of none. The returned release
   * gives exactly those units back once; later calls do nothing.
   */
  static reserve(...capacities: readonly DeliveryCapacity[]): (() => void) | undefined {
    if (capacities.some((capacity) => capacity.#held >= capacity.#limit())) return undefined;
    for (const capacity of capacities) capacity.#held += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      for (const capacity of capacities) capacity.#held -= 1;
    };
  }
}

/** Aborts an owner's signal, containing any synchronous throw at the broker boundary. */
export function abortQuietly(controller: AbortController): void {
  try {
    controller.abort();
  } catch {
    // Contained: owner abort handling never affects the transport.
  }
}
