import type { BackgroundSteerOutcome } from "./background-controller";

/** #1371: display order of the per-task outcomes of a multi-task steer. */
const STEER_OUTCOME_STATUSES = ["acknowledged", "delivered", "queued", "failed", "skipped"] as const;

export type SteerOutcomeCounts = Record<BackgroundSteerOutcome["status"], number>;

export function steerOutcomeCounts(outcomes: readonly { status?: unknown }[]): SteerOutcomeCounts {
  const counts: SteerOutcomeCounts = { acknowledged: 0, delivered: 0, queued: 0, failed: 0, skipped: 0 };
  for (const status of STEER_OUTCOME_STATUSES) counts[status] = outcomes.filter((outcome) => outcome.status === status).length;
  return counts;
}

/** For example `2 acknowledged, 1 queued, 1 skipped`. */
export function formatSteerOutcomeCounts(counts: SteerOutcomeCounts): string {
  return STEER_OUTCOME_STATUSES.filter((status) => counts[status] > 0)
    .map((status) => `${counts[status]} ${status}`).join(", ") || "no tasks";
}
