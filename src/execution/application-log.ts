/**
 * Application-log observations of subtask execution (#1309). Diagnostics only:
 * nothing here is persisted, read back, or able to change an operation. The
 * task record stays the one state history; an observation only reports the
 * transition that record just made.
 */
import { logApplicationEvent, type ApplicationEvent } from "../session-host/application-events";
import type { BackgroundExecutionGroup } from "./background-group-store";
import { transitionTaskState, type BackgroundTaskRecord, type BackgroundTaskState } from "./task-state";

/** The conversation that owns an execution, as raw internal ids. `sessionId` is
 * the host's runtime row id, never the persisted roster slot. */
export type ApplicationSession = Pick<ApplicationEvent, "backend" | "sessionId" | "conversationId">;
export type ApplicationSessionReader = () => ApplicationSession | undefined;
export type ApplicationReason = NonNullable<ApplicationEvent["reason"]>;

/** Owner captured at attachment: late work of a detached execution must not be
 * attributed to whichever conversation is current by then. Never persisted. */
const owners = new WeakMap<BackgroundExecutionGroup, ApplicationSession>();

export function readApplicationSession(read: ApplicationSessionReader | undefined): ApplicationSession | undefined {
  try {
    return read?.();
  } catch {
    return undefined;
  }
}

export function bindApplicationSession(group: BackgroundExecutionGroup, read: ApplicationSessionReader | undefined): void {
  const session = readApplicationSession(read);
  if (session) owners.set(group, session);
}

export function logTaskEvent(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, event: ApplicationEvent): void {
  logApplicationEvent({ ...owners.get(group), kind: group.kind, executionId: group.executionId, taskId: task.taskId, ...event });
}

/** Report newly admitted tasks; every later state arrives through transitionTask. */
export function logTasksAdmitted(group: BackgroundExecutionGroup, tasks: readonly BackgroundTaskRecord[]): void {
  for (const task of tasks) logTaskEvent(group, task, { event: "subtask.state", current: task.state, reason: "create" });
}

/** Every production task transition goes through here, so each is observed once. */
export function transitionTask(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  next: BackgroundTaskState,
  reason?: ApplicationReason,
): BackgroundTaskState {
  const previous = transitionTaskState(task, next);
  if (previous === next) return previous;
  const [left, entered] = task.stateHistory?.slice(-2) ?? [];
  logTaskEvent(group, task, {
    event: "subtask.state",
    level: next === "failed" ? "error" : next === "conflicted" || next === "paused_recoverable" ? "warn" : "info",
    previous,
    current: next,
    reason,
    attempt: task.generation,
    // Time spent in the state just left.
    durationMs: left && entered ? Math.max(0, Date.parse(entered.at) - Date.parse(left.at)) : undefined,
  });
  return previous;
}

/** Why a worker that settled with `status` left its task stopped. `settled`
 * names the later step that stopped a worker which itself finished. */
export function stoppedReason(status: string | undefined, settled: ApplicationReason): ApplicationReason {
  switch (status) {
    case undefined: return "error";
    case "timeout": return "timeout";
    case "cancelled": return "cancelled";
    case "executor_error": return "executor";
    case "review_error":
    case "reviewer_blocked": return "reviewer";
    case "correction_cap": return "review";
    case "no_progress": return "incomplete";
    default: return settled;
  }
}
