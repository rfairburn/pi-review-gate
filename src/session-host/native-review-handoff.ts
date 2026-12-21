import type { NativeReviewVerdict } from "./native-review-hook-protocol";

// Keep the callback out of the closed verdict schema. Only the broker holding
// this exact answer can settle it; a copied or stale verdict cannot claim it.
export type Handoff = (result: "not-written" | "uncertain" | "handed-off") => void;
const pending = new WeakMap<NativeReviewVerdict, Handoff>();

export function trackNativeReviewHandoff(verdict: NativeReviewVerdict, settle: Handoff): void {
  pending.set(verdict, settle);
}

export function takeNativeReviewHandoff(verdict: NativeReviewVerdict): Handoff | undefined {
  const settle = pending.get(verdict);
  pending.delete(verdict);
  return settle;
}
