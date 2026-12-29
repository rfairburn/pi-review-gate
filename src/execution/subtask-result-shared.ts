/**
 * Renderer-neutral projection and request-selection helpers for the Subtasks*
 * result renderers. Display formatting remains in the collapsed and expanded
 * renderer modules.
 */
import { isActiveTaskState, type BackgroundTaskState } from "./task-state";

/** Tool names by operation action; kept in step with EXECUTION_TOOL_NAMES in
 * src/execution/tool.ts. The renderers import this map rather than tool.ts,
 * avoiding a module cycle and keeping the tool registration boundary unchanged. */
export const ACTION_TOOL_NAMES: Record<string, string> = {
  start: "SubtasksStart",
  add: "SubtasksAdd",
  inspect: "SubtasksInspect",
  watch: "SubtasksWatch",
  continue: "SubtasksContinue",
  steer: "SubtasksSteer",
  interrupt: "SubtasksInterrupt",
  force_merge: "SubtasksForceMerge",
  mark_clean: "SubtasksMarkClean",
  models: "SubtasksModels",
};

/** Aggregate state word for a set of task records: the first active task's
 * merged state (the live projection wins per task), else the first task's. */
export function aggregateStateWord(tasks: Array<Record<string, any>>, dispatchView?: Record<string, any>): string {
  const states = tasks.map((task) => {
    const live = dispatchViewEntry(dispatchView, task.taskId);
    return (live && typeof live.state === "string" ? live.state : task.state) as unknown;
  });
  // isActiveTaskState is a Set lookup: unknown strings simply report inactive.
  const activeIndex = states.findIndex((state) => typeof state === "string" && isActiveTaskState(state as BackgroundTaskState));
  if (activeIndex >= 0) return stringOr(states[activeIndex], "active");
  if (states.length > 0) return stringOr(states[0], "settled");
  return "no tasks";
}

/** One task's entry in the renderer-only dispatch projection, by exact task
 * identity — concurrent Start/Add rows for different executions never share a
 * row-local state key, and a projection entry always belongs to its own task. */
export function dispatchViewEntry(view: Record<string, any> | undefined, taskId: unknown): Record<string, any> | undefined {
  if (!view || !Array.isArray(view.tasks)) return undefined;
  const entry = view.tasks.find((candidate) => isRecord(candidate) && candidate.taskId === taskId);
  return isRecord(entry) ? entry : undefined;
}

/** The actual dispatch record for one task: the live projection wins, then the
 * returned record's own snapshot. Absent means not yet sent — never inferred. */
export function dispatchRecordOf(live: Record<string, any> | undefined, task: Record<string, any>): Record<string, any> | undefined {
  if (live && isRecord(live.dispatch)) return live.dispatch;
  return isRecord(task.dispatch) ? task.dispatch : undefined;
}

/** The FIRST actual dispatch record for one task (kept immutable across
 * recovery re-dispatches), same precedence as {@link dispatchRecordOf}. */
export function initialDispatchRecordOf(live: Record<string, any> | undefined, task: Record<string, any>): Record<string, any> | undefined {
  if (live && isRecord(live.initialDispatch)) return live.initialDispatch;
  return isRecord(task.initialDispatch) ? task.initialDispatch : undefined;
}

/** Resolves the task record the request targeted (explicit args handle, or the
 * single returned task). Never inferred beyond the returned inventory. */
export function taskForRequest(details: Record<string, any>, args: Record<string, any> | undefined): Record<string, any> | undefined {
  const tasks = Array.isArray(details.tasks) ? details.tasks.filter(isRecord) : [];
  const requested = typeof args?.taskId === "string" ? args.taskId : undefined;
  if (requested) return tasks.find((task) => task.taskId === requested);
  return tasks.length === 1 ? tasks[0] : undefined;
}

/** The returned command record for this request, matched by the actual
 * instructionId (or the most recent matching action as a fallback). */
export function matchingCommand(details: Record<string, any>, args: Record<string, any> | undefined): Record<string, any> | undefined {
  const task = taskForRequest(details, args);
  const commands = task && Array.isArray(task.commands) ? task.commands.filter(isRecord) : [];
  if (commands.length === 0) return undefined;
  const requestedId = typeof args?.instructionId === "string" ? args.instructionId : undefined;
  if (requestedId) {
    const matched = commands.find((command) => command.instructionId === requestedId);
    if (matched) return matched;
  }
  // Fall back to the newest returned control command for this task (the
  // request's own record when no idempotency handle was supplied).
  return commands.filter((command) => ["continue", "steer", "interrupt", "force_merge"].includes(stringOr(command.action, "?"))).at(-1);
}

export function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
