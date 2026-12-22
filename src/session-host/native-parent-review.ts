import type { ParentReviewHost } from "../execution/parent-checkpoint-ledger";
import type { NativeMcpLaneRunScope } from "./instances";

// #1209: a hosted row's review lane and its managed tasks are separate owners.
// Joined by the exact run, never by a reusable row or conversation name.
const parents = new WeakMap<NativeMcpLaneRunScope, ParentReviewHost>();

export function attachParentReview(run: NativeMcpLaneRunScope, parent: ParentReviewHost | undefined): void {
  if (parent) parents.set(run, parent);
}

/** Absent when the run has no review lane: there is no window to maintain. */
export function parentReviewForRun(run: NativeMcpLaneRunScope): ParentReviewHost | undefined {
  return parents.get(run);
}
