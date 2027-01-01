/**
 * #673: names, choices, and messages for choosing a subtask's model.
 *
 * Every harness reaches these through the one controller, so the choices, the
 * refusals, and the reported models are identical for native Pi and MCP
 * callers. This module only reads and formats: ./worker-dispatch owns the checks
 * and the reservation of a worker slot.
 */
import type { ExecutorPoolEntry, ExecutorSelection } from "../config";
import { isActiveTaskState, type BackgroundTaskKind, type BackgroundTaskState } from "./task-state";

/** One name `model` accepts, with its shared limit and current use. */
export interface SubtaskModelChoice {
  model: string;
  maxConcurrent: number;
  running: number;
}

/** What SubtasksModels reports. A snapshot: nothing is reserved by reading it. */
export interface SubtaskModelInventory {
  enabled: boolean;
  configuredWorkerLimit: number;
  activeWorkers: number;
  /** In default priority order. In-place tasks use the execute list. */
  roles: Array<{ kind: "execute" | "research"; models: SubtaskModelChoice[] }>;
}

/** A task's chosen model cannot start now. Nothing was attached or queued. */
export class SubtaskModelRefusal extends Error {}

export const SUBTASK_MODEL_SELECTION_OFF =
  "Subtask model selection is off in the current settings. Omit model: tasks then follow the configured priority order. The user can turn it on in /review-settings under Subtasks.";

/** The one name for a worker: the Pi model, or the external worker's ID. */
export function workerModelName(selection: ExecutorSelection): string {
  return selection.source === "pi" ? selection.model : selection.id;
}

export function subtaskModelChoices(
  route: readonly ExecutorPoolEntry[],
  runningCount: (entryId: string) => number,
): SubtaskModelChoice[] {
  return route.map((entry) => ({
    model: workerModelName(entry.selection),
    maxConcurrent: entry.maxConcurrent,
    running: runningCount(entry.entryId),
  }));
}

function choiceList(choices: readonly SubtaskModelChoice[]): string {
  return choices.length === 0
    ? "none configured"
    : choices.map((choice) => `${choice.model} (${choice.running} of ${choice.maxConcurrent} running)`).join(", ");
}

export function formatSubtaskModelInventory(inventory: SubtaskModelInventory): string {
  if (!inventory.enabled) return SUBTASK_MODEL_SELECTION_OFF;
  return [
    "Models a SubtasksStart or SubtasksAdd task may name in model, in default priority order:",
    ...inventory.roles.map((role) =>
      `- ${role.kind === "execute" ? "execute and inplace" : role.kind}: ${choiceList(role.models)}`),
    `Session workers: ${inventory.activeWorkers} of ${inventory.configuredWorkerLimit} running. A model's count is shared by every kind.`,
    "These counts are a snapshot and reserve nothing. A task that names a model starts at once or its whole call is refused; omit model to use the priority order and queue when full.",
  ].join("\n");
}

/** Why one call's explicit model choices cannot start, with the current choices. */
export function subtaskModelRefusal(
  reason:
    | { type: "unknown"; model: string }
    | { type: "model-full"; model: string; requested: number }
    | { type: "session-full"; requested: number },
  kind: BackgroundTaskKind,
  choices: readonly SubtaskModelChoice[],
  workers: { active: number; limit: number },
): SubtaskModelRefusal {
  const current = ` Nothing was started or queued. Current ${kind} models: ${choiceList(choices)}. Session workers: ${workers.active} of ${workers.limit} running.`;
  const tasks = (count: number) => `${count} task${count === 1 ? "" : "s"}`;
  const them = (count: number) => (count === 1 ? "it" : "them");
  if (reason.type === "unknown") {
    return new SubtaskModelRefusal(`${JSON.stringify(reason.model)} is not a model the current settings offer for ${kind} tasks.${current}`);
  }
  if (reason.type === "model-full") {
    return new SubtaskModelRefusal(
      `The model is at capacity: this call names ${reason.model} for ${tasks(reason.requested)}, and it has no room for ${them(reason.requested)}.${current} Choose another model, try again later, or omit model to follow the priority order and queue.`,
    );
  }
  return new SubtaskModelRefusal(
    `The session worker limit is full: this call names a model for ${tasks(reason.requested)}, and there is no room for ${them(reason.requested)}.${current} Choosing a model and queueing are mutually exclusive: only a task without model can queue.`,
  );
}

/**
 * How a result reports a task's chosen model, or undefined when none was
 * chosen. Compares worker names, never the model an external worker reported.
 * Reads the record structurally because renderers receive restored results.
 */
export function requestedModelStatus(
  task: { requestedModel?: unknown; executorSelection?: unknown; state?: unknown },
): string | undefined {
  const requested = task.requestedModel;
  if (typeof requested !== "string" || !requested) return undefined;
  const current = recordedWorkerName(task.executorSelection);
  if (current === undefined || current === requested) return `requested ${requested}`;
  const now = task.state === "queued"
    ? "now assigned to"
    : isActiveTaskState(task.state as BackgroundTaskState) ? "now running on" : "last ran on";
  return `requested ${requested}, ${now} ${current}`;
}

/** The same report, only for a task that is no longer on its chosen model. */
export function movedModelStatus(task: Parameters<typeof requestedModelStatus>[0]): string | undefined {
  const current = recordedWorkerName(task.executorSelection);
  return current === undefined || current === task.requestedModel ? undefined : requestedModelStatus(task);
}

function recordedWorkerName(selection: unknown): string | undefined {
  if (typeof selection !== "object" || selection === null) return undefined;
  const record = selection as { source?: unknown; model?: unknown; id?: unknown };
  const name = record.source === "pi" ? record.model : record.id;
  return typeof name === "string" && name ? name : undefined;
}
