import type { ActiveReviewExchange, ReviewBaseline, ReviewExchangeContext, ReviewWindow } from "./state";

/**
 * A comparison basis only the current run knows about, together with the single
 * right to release whatever record backs it. The right is spent once: by a
 * release, or by a transfer to the window that adopted the basis. A tool basis
 * has no record, so its release does nothing.
 */
export class PrivateReviewBasis<B extends ReviewBaseline = ReviewBaseline> {
  readonly basis: B;
  readonly #release: (() => Promise<void>) | undefined;
  #held = true;

  constructor(basis: B, release?: () => Promise<void>) {
    this.basis = basis;
    this.#release = release;
  }

  /**
   * Release the record unless it was already released or transferred. The right
   * is spent before the release is awaited, so an overlapping or later call
   * never repeats it, even when the release fails. `strict` replaces the
   * ordinary release for a caller that must stop on an unconfirmed one.
   */
  async release(strict?: () => Promise<void>): Promise<void> {
    if (!this.#held) return;
    this.#held = false;
    await (strict ?? this.#release)?.();
  }

  /** The window's ordinary baseline ownership now holds the record. */
  transfer(): void {
    this.#held = false;
  }
}

/**
 * How a staged transition recognizes the completion it may undo.
 * - `recorded_exchange`: only the exact record passed to `recordCompletion`,
 *   never another one that matches its sequence or position.
 * - `next_bound_sequence`: the one exchange appended since staging, when it
 *   carries the sequence of the exchange that was active at staging.
 */
export type StagedCompletionRule = "recorded_exchange" | "next_bound_sequence";

/** `already_committed` and `cancelled` published nothing. */
export type StagedCommitOutcome = "committed" | "already_committed" | "cancelled";

interface OriginalBases {
  baseline: ReviewBaseline | undefined;
  exchange: ActiveReviewExchange | undefined;
  exchangeBaseline: ReviewBaseline | undefined;
  exchangeCount: number;
  requestIndex: number;
}

/**
 * One reversible move of a review window to a private basis. The window's
 * bases, active exchange and request index are captured at construction. Until
 * `commit` succeeds, `cancel` puts them back and releases the private record.
 * The caller decides whether it still owns the window and performs the
 * publication itself. This class decides whether that publication may run,
 * whether it can still be undone, and who releases the record.
 */
export class StagedReviewBasis {
  readonly #window: ReviewWindow | undefined;
  readonly #staged: PrivateReviewBasis;
  readonly #completionRule: StagedCompletionRule;
  readonly #originals: OriginalBases | undefined;
  #completed: ReviewExchangeContext | undefined;
  #phase: "staged" | "committed" | "cancelled" = "staged";

  constructor(window: ReviewWindow | undefined, staged: PrivateReviewBasis, completionRule: StagedCompletionRule) {
    this.#window = window;
    this.#staged = staged;
    this.#completionRule = completionRule;
    this.#originals = window && {
      baseline: window.baseline,
      exchange: window.activeExchange,
      exchangeBaseline: window.activeExchange?.baseline,
      exchangeCount: window.exchanges.length,
      requestIndex: window.nextExchangeRequestIndex,
    };
  }

  /** Record the exact exchange this run's completion produced. */
  recordCompletion(completed: ReviewExchangeContext): void {
    this.#completed = completed;
  }

  /**
   * True when no exchange is active and the last completion is this run's own.
   * When no exchange was active at staging, nothing may have completed since.
   */
  ownsCompletedExchange(): boolean {
    const window = this.#window;
    const originals = this.#originals;
    if (!window || !originals || window.activeExchange !== undefined) return false;
    return originals.exchange === undefined
      ? window.exchanges.length === originals.exchangeCount
      : this.#lastCompletionIsOwn(window, originals.exchange, originals.exchangeCount);
  }

  /**
   * Run `publish` and make the move final. A throw from `publish` leaves the
   * transition staged, so it can still be cancelled. `publish` receives the
   * recorded completion, if any. Once it returns, the window owns the record.
   */
  commit(publish: (completed: ReviewExchangeContext | undefined) => void): StagedCommitOutcome {
    if (this.#phase === "committed") return "already_committed";
    if (this.#phase === "cancelled") return "cancelled";
    publish(this.#completed);
    this.#phase = "committed";
    this.#staged.transfer();
    return "committed";
  }

  /**
   * Undo the move without releasing the private record, for a failure that must
   * decide separately whether a release is safe. Returns false after a commit
   * or an earlier undo.
   */
  revert(): boolean {
    if (this.#phase !== "staged") return false;
    this.#phase = "cancelled";
    this.#restoreOriginals();
    return true;
  }

  /** Undo the move synchronously, then release the private record. Returns false
   * after a commit or an earlier undo. */
  async cancel(): Promise<boolean> {
    if (!this.revert()) return false;
    await this.#staged.release();
    return true;
  }

  #lastCompletionIsOwn(window: ReviewWindow, original: ActiveReviewExchange, countAtStaging: number): boolean {
    const last = window.exchanges.at(-1);
    return this.#completionRule === "recorded_exchange"
      ? this.#completed !== undefined && last === this.#completed
      : window.exchanges.length === countAtStaging + 1 && last?.sequence === original.sequence;
  }

  /** Only values this transition put in place are replaced: a basis, completion
   * or active exchange that belongs to newer work is left alone. */
  #restoreOriginals(): void {
    const window = this.#window;
    const originals = this.#originals;
    if (!window || !originals) return;
    const { basis } = this.#staged;
    const { exchange } = originals;
    if (window.baseline === basis) window.baseline = originals.baseline;
    if (!exchange) return;
    if (!window.activeExchange && this.#lastCompletionIsOwn(window, exchange, originals.exchangeCount)) {
      window.exchanges.pop();
      window.activeExchange = exchange;
      window.nextExchangeRequestIndex = originals.requestIndex;
    }
    if (window.activeExchange === exchange && exchange.baseline === basis) exchange.baseline = originals.exchangeBaseline;
  }
}
