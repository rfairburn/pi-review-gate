/**
 * The seam between one viewer channel binding and an optional owner exchange
 * that rides its channel.
 *
 * The binding owns the handshake, the acknowledged capabilities, the
 * subscription and its run, the ordered send queue, and every decision to fail
 * the channel. An exchange owns its own requests and answers, and reaches the
 * binding through nothing but the authority and the send below. Incoherent owner
 * data is reported back as a {@link ViewerExchangeVerdict}, never acted on by an
 * exchange itself.
 */

import { ownedTimer } from "./owned-deadline";
import type { RosterBridgeFrame } from "./roster-bridge-protocol";

/** Why a write was refused before it was handed to the transport. */
export type ViewerSendRefusal = "not-ready" | "target-unavailable";

export type ViewerSendOutcome =
  | { readonly ok: true }
  /** No bytes were handed to the transport: nothing was submitted. */
  | { readonly ok: false; readonly sent: false; readonly reason: ViewerSendRefusal }
  /** The transport write was invoked, so acceptance can no longer be excluded. */
  | { readonly ok: false; readonly sent: true };

/**
 * One last-instant decision, evaluated synchronously inside the write that is
 * about to call `channel.send`. Refusing here is positive proof of a
 * pre-submission lifetime end: the transport was never invoked.
 */
export type ViewerSendGate = () =>
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: ViewerSendRefusal };

/**
 * One write on the binding's single ordered queue. `onSubmit` runs immediately
 * before the transport is invoked, after the gate and the encoder accepted it.
 */
export type ViewerExchangeSend = (
  frame: RosterBridgeFrame,
  gate: ViewerSendGate,
  onSubmit?: () => void,
) => Promise<ViewerSendOutcome>;

/** Live facts about the channel an exchange rides, asked again every time. */
export interface ViewerExchangeAuthority {
  /** Acknowledged, and not stopped, failed, or detached: a request may be admitted. */
  admitting(): boolean;
  /** Not stopped, failed, or detached: an admitted request may still be written. */
  live(): boolean;
  /** The owner acknowledged this exchange's own capability. */
  granted(): boolean;
  /** This is the exact run of the live subscription's own complete snapshot. */
  runCurrent(hostRunId: string): boolean;
}

/**
 * What one owner frame meant to its exchange. `violation` is incoherent data for
 * this side's own outstanding request: that request is already settled, and the
 * binding must fail the channel closed.
 */
export type ViewerExchangeVerdict = "handled" | "violation";

/**
 * One request's patience. The instant is compared directly at the write boundary
 * and on every arriving frame, so a delayed timer dispatch can never let an
 * expired request be submitted or settled late. Elapsing is requester patience
 * only: the owner's operation is not cancelled and nothing is sent again.
 */
export class ViewerRequestDeadline {
  readonly #onElapsed: () => void;
  #timer: NodeJS.Timeout | null = null;
  #deadlineAt = 0;

  constructor(onElapsed: () => void) {
    this.#onElapsed = onElapsed;
  }

  /** Start, or restart, the full wait from now. */
  arm(ms: number): void {
    this.release();
    this.#deadlineAt = Date.now() + ms;
    this.#timer = ownedTimer(() => {
      this.#timer = null;
      this.#onElapsed();
    }, ms);
  }

  expired(): boolean {
    return Date.now() > this.#deadlineAt;
  }

  release(): void {
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
  }
}

/** The write gate for one exchange request, including the caller's own fence. */
export function viewerRequestGate(
  authority: ViewerExchangeAuthority,
  request: {
    readonly hostRunId: string;
    readonly deadline: ViewerRequestDeadline;
    readonly outstanding: () => boolean;
  },
  stillCurrent: (() => boolean) | undefined,
): ViewerSendGate {
  const refusal = (): ViewerSendRefusal | null => {
    if (!authority.live() || !request.outstanding() || request.deadline.expired()) return "not-ready";
    return authority.runCurrent(request.hostRunId) ? null : "target-unavailable";
  };
  return () => {
    const before = refusal();
    if (before !== null) return { allow: false, reason: before };
    if (stillCurrent !== undefined) {
      try {
        if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
      } catch {
        // An unavailable fence decision is no decision at all.
        return { allow: false, reason: "target-unavailable" };
      }
      // The caller's fence is arbitrary code: re-prove this side's own facts after it.
      const after = refusal();
      if (after !== null) return { allow: false, reason: after };
    }
    return { allow: true };
  };
}

/** One caller's answer, settled later by the exchange that owns the request. */
export function viewerAnswer<Result>(): {
  readonly promise: Promise<Result>;
  readonly settle: (result: Result) => void;
} {
  let settle: (result: Result) => void = () => undefined;
  const promise = new Promise<Result>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}
