/** Operational vocabulary shared by the host and hosted Pi process. No file
 * access here: only the host holding agent-directory ownership opens a log. */
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";

const events = [
  "host.start", "host.stop", "event-loop.delay", "log.dropped",
  "session.create", "session.start", "session.restore", "session.attach", "session.exit", "session.identity",
  "status.change", "question.open", "question.answer", "question.decline",
  "network.connection", "network.route", "network.relay", "network.roster", "network.stale", "network.recovery",
  "roster.restore", "roster.save", "roster.fit",
  "prompt.submit", "prompt.queue", "prompt.accept", "prompt.start",
  "review.capture", "review.compare", "review.invoke", "review.settle", "review.complete", "review.handoff",
  "subtask.launch", "subtask.state", "callback.attempt", "callback.delivery", "callback.receipt", "callback.missed", "callback.recovery",
] as const;
const levels = ["error", "warn", "info", "debug"] as const;
const states = [
  "unknown", "starting", "alive", "waiting", "running", "idle", "background", "unsupported", "exited", "error",
  "pending", "clear", "open", "closed", "stale", "fresh", "connected", "disconnected", "direct", "relay", "unavailable",
  "queued", "capturing", "reviewing", "accepted", "waiting_to_land", "landing", "landed", "reported", "failed", "paused",
  "interrupted", "conflicted", "paused_recoverable", "stopped_for_application_exit",
] as const;
const outcomes = [
  "started", "succeeded", "failed", "skipped", "cancelled", "rejected", "unknown", "unavailable", "timeout", "accepted",
  "delivered", "queued", "missed", "recovered", "connected", "disconnected", "sent", "received", "forwarded", "changed",
  "unchanged", "passed", "blocked", "aborted", "partial", "empty", "declined", "deferred", "removed", "stale",
  "sent-unconfirmed", "turn-started", "paused",
] as const;
const reasons = [
  "startup", "shutdown", "runtime", "restore", "create", "launch", "attach", "exit", "error", "timeout", "unavailable",
  "cancelled", "rejected", "disconnected", "reconnected", "connected", "reporter", "native-observation", "status-update",
  "input-surface", "input-unknown", "busy-unknown", "counts-unknown", "activity-refresh", "observer-lost", "identity-change",
  "answer", "decline", "question", "notice", "user", "initial", "follow-up", "steer", "next-turn", "previous-review",
  "capture", "comparison", "reviewer", "settlement", "no-changes", "disabled", "incomplete", "unsupported", "not-ready",
  "invalid", "missing", "oversized", "byte-limit", "entry-limit", "storage", "write-failed", "read-failed", "ownership",
  "direct", "relay", "route-change", "peer-change", "peer-closed", "transport", "refresh", "snapshot", "propagation",
  "expired", "stale", "recovery", "superseded", "removed", "replaced", "updated", "lost", "closed", "retry", "backpressure",
  "watch", "completion", "failure", "state", "attention", "delivery-failed", "sender-unavailable", "no-target", "session-changed",
  "user-interrupted", "turn-interrupted", "stop-unknown", "connection-changed", "facts-unavailable", "facts-thread-mismatch",
  "server-input-pending", "activity-unknown", "version-unproved", "workspace-unproved",
  "executor", "review", "landing", "conflict", "interrupted", "overload", "slow", "other",
] as const;
const labels = { event: events, level: levels, backend: ["pi", "claude", "codex"], previous: states, current: states,
  outcome: outcomes, reason: reasons, kind: ["execute", "research", "inplace", "watch", "completion", "failure", "state", "attention", "agent", "input", "lifecycle"] } as const;
const identifiers = ["sessionId", "conversationId", "previousId", "correlationId", "parentId", "peerId", "ownerId", "relayId", "hostRunId", "executionId", "taskId"] as const;
const measures = ["durationMs", "waitMs", "retryAfterMs", "count", "bytes", "limitBytes", "entries", "limitEntries", "omitted", "revision", "exitCode", "attempt", "missed"] as const;
export type ApplicationLevel = typeof levels[number];
export type ApplicationEvent = { readonly event: typeof events[number] }
  & { readonly [K in keyof typeof labels]?: typeof labels[K][number] }
  & { readonly [K in typeof identifiers[number]]?: string }
  & { readonly [K in typeof measures[number]]?: number };
export type ObservedEvent = ApplicationEvent & { readonly level: ApplicationLevel; readonly observedAt: number };

// Also works across independently loaded copies of the reporter and extension.
const observations = channel("pi-review-gate.session-host.application.v1");

/** IDs can be provider-controlled and must never be mistaken for safe labels.
 * Stable fingerprints allow the same opaque handle to be joined across hosts. */
export function applicationId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function project(value: unknown, wire: boolean): ObservedEvent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const record: Record<string, unknown> = {};
  for (const [key, allowed] of Object.entries(labels)) {
    const item = source[key];
    if (typeof item === "string" && (allowed as readonly string[]).includes(item)) record[key] = item;
  }
  if (!record.event) return undefined;
  record.level ??= "info";
  for (const key of identifiers) {
    const id = source[key];
    if (typeof id !== "string" || !id) continue;
    if (!wire) record[key] = applicationId(id);
    else if (/^[a-f0-9]{24}$/.test(id)) record[key] = id;
  }
  for (const key of measures) {
    const n = source[key];
    if (typeof n === "number" && Number.isFinite(n)) record[key] = Math.round(n);
  }
  const observedAt = wire ? source.observedAt : Date.now();
  if (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > 8640000000000000) return undefined;
  record.observedAt = observedAt;
  return record as ObservedEvent;
}

export function logApplicationEvent(event: ApplicationEvent): void {
  if (!observations.hasSubscribers) return;
  try {
    const record = project(event, false);
    if (record) observations.publish(record);
  } catch { /* Diagnostics never determine the operation's outcome. */ }
}

export function observeApplicationEvents(consume: (event: ObservedEvent) => void): () => void {
  const listener = (value: unknown): void => {
    try {
      // A diagnostics channel is process-local, not an authorization boundary.
      const event = project(value, true);
      if (event) consume(event);
    } catch { /* Isolate even a failing sink. */ }
  };
  observations.subscribe(listener);
  return () => { observations.unsubscribe(listener); };
}

/** Only authenticated local Pi reporters may supply these observations. Never
 * trust a child-supplied row identity or pass an arbitrary frame to the sink. */
export function receiveApplicationEvent(value: unknown, instanceId: string): void {
  if (!observations.hasSubscribers) return;
  try {
    const record = project(value, true);
    if (!record || !/^(prompt|review|question|subtask|callback|log)\./.test(record.event)) return;
    observations.publish({ ...record, backend: "pi", sessionId: applicationId(instanceId) });
  } catch { /* Malformed diagnostics cannot disrupt authenticated control. */ }
}
