/**
 * #822: the per-row callback-delivery state a session card shows.
 *
 * `degraded` is a delivery outage. `paused` (#1060) is the one case where
 * nothing is broken: the user interrupted the conversation, and callbacks wait
 * for them to continue it. A remote viewer is sent `paused` only on a channel
 * that negotiated it; an earlier viewer is sent `degraded`, the lane's first
 * agreed state.
 *
 * A row carries this only while its managed-subtask callback channel is in a
 * lost-delivery episode (see ./native-callback-delivery-health). Absence means "not
 * degraded, or not reported": it is never a claim that callbacks work, and a
 * viewer that never negotiated the roster capability simply never sees it. The
 * state carries only a fixed word and a bounded count — no reason code, event
 * content, endpoint, or credential — so it is safe to show to any viewer that
 * may already see the row.
 */

/**
 * #1060: the sender-loss reason that proves an intentional pause: the user's own
 * interrupt is the only thing keeping the sender from being current.
 */
export const NATIVE_CALLBACK_USER_INTERRUPTED = "user-interrupted";

/** The shown state: callbacks to this row's conversation are degraded, or paused by the user. */
export interface NativeCallbackDeliveryState {
  readonly state: "degraded" | "paused";
  /** Task or Watch events not delivered during this episode; a nonnegative safe integer. */
  readonly undelivered: number;
}

/** The closed read of a foreign value: honest absence, a valid state, or malformed. */
export type NativeCallbackDeliveryRead =
  | { readonly status: "absent" }
  | { readonly status: "valid"; readonly value: NativeCallbackDeliveryState }
  | { readonly status: "invalid" };

const KEYS = new Set(["state", "undelivered"]);

/**
 * Reads a foreign value as a callback-delivery state. `undefined` is absence; a
 * plain record with exactly a known `state` and a nonnegative safe-integer
 * `undelivered` is valid; anything else (including `null`, extra keys, or a
 * throwing getter) is invalid. Never throws.
 */
export function readNativeCallbackDelivery(value: unknown): NativeCallbackDeliveryRead {
  if (value === undefined) return { status: "absent" };
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { status: "invalid" };
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) return { status: "invalid" };
    const keys = Object.keys(value);
    if (keys.length !== KEYS.size || keys.some((key) => !KEYS.has(key))) return { status: "invalid" };
    const { state, undelivered } = value as { state?: unknown; undelivered?: unknown };
    if ((state !== "degraded" && state !== "paused") || typeof undelivered !== "number"
      || !Number.isSafeInteger(undelivered) || undelivered < 0) {
      return { status: "invalid" };
    }
    return { status: "valid", value: Object.freeze({ state, undelivered: Math.abs(undelivered) }) };
  } catch {
    return { status: "invalid" };
  }
}

/** The card line's value text: `down` or `paused`, then `· N missed` when any were (capped at 9999+). */
export function nativeCallbackDeliveryCardValue(state: NativeCallbackDeliveryState): string {
  const word = state.state === "paused" ? "paused" : "down";
  if (state.undelivered === 0) return word;
  const count = state.undelivered > 9999 ? "9999+" : String(state.undelivered);
  return `${word} · ${count} missed`;
}
