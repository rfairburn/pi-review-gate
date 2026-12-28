/**
 * Subtask notification contract (finding 14). This module is the single source
 * of truth for everything the execution subsystem tells the orchestrator about
 * background subtask lifecycle events:
 *
 * - wake eligibility: quiet mode keeps ordinary RUNNING/REVIEWING state
 *   transitions passive while completion, failure, conflict, and
 *   recovery-required events stay actionable in both modes; noisy mode
 *   additionally wakes for the interactive transitions;
 * - delivery lanes and trigger-turn behavior (#452: every eligible lane steers
 *   at the next supported boundary and triggers a turn, and no event is a
 *   passive next-turn insert);
 * - the model-facing lifecycle contract prose shared by tool guidance and
 *   start/add result summaries, derived from the same state tables as the
 *   wake policy so the prose cannot drift from behavior;
 * - event formatting: execution/research lifecycle events, one-shot watch
 *   checkpoints, and the dedicated no-action acknowledgement wording;
 * - the L8 curated, explicitly bounded failure-recovery diagnostic.
 *
 * Passive widget/UI telemetry (subtask-widget.ts, the controller's indicator)
 * never routes through this module: it does not start model turns.
 *
 * The controller delegates delivery decisions and all notification text to
 * this module instead of re-deriving the policy inline. Everything here is
 * pure: no I/O, no controller state, no scheduling side effects.
 */
import { join } from "node:path";
import { DEFAULT_SUBTASK_NOTIFICATION_MODE, type ExecutorSelection, type ReviewGateConfig } from "../config";
import type { BackgroundExecutionGroup } from "./background-group-store";
import {
  clipActivity,
  isActiveTaskState,
  isInterruptibleTaskState,
  taskTiming,
  type BackgroundActivityEvent,
  type BackgroundCaptureRejection,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
  type BackgroundTaskState,
  type RestorePauseNotice,
} from "./task-state";
import { executorDisplayLabel } from "./subtask-widget";
import { formatElapsed as formatRuntime } from "../background-shell/jobs";
import { movedModelStatus } from "./model-selection";
import type { RestoreRecoveryRoute } from "./operation-actions";
import { isWorkerReviewEvidenceWarning } from "./review-evidence-warning";
import { LANDING_SAVE_WARNING } from "./landing-bookkeeping";

// ── Wake policy types ────────────────────────────────────────────────────────

/**
 * Kinds of wakes the controller delivers to the orchestrator.
 *
 * "attention" (#596 part 2) is an adapter-reported actionable notice about a
 * task that is still legitimately working but cannot settle for a verified
 * reason (for example a background job whose Windows ownership record is
 * unreadable, so cleanup stays unproven). It is actionable in quiet AND noisy
 * modes and steers like any other actionable wake, yet it is NOT a completion
 * or failure: the task keeps running, nothing lands, and no one-shot watch is
 * retired by it.
 */
export type SubtaskWakeKind = "completion" | "failure" | "state" | "attention";

/** Quiet and noisy delivery modes (see execution.subtaskNotifications). */
export type SubtaskNotificationMode = "quiet" | "noisy";

/**
 * Delivery lanes. "now" wakes the orchestrator immediately (steer delivery);
 * "soon" delivers as a follow-up that still triggers a turn.
 */
export type SubtaskNotificationLane = "now" | "soon";

export interface SubtaskWakeDelivery {
  deliverAs: "steer" | "followUp";
  triggerTurn: boolean;
}

/**
 * State labels that wake the orchestrator even in quiet mode: successful
 * completion (LANDED for execute groups, REPORTED for research groups) plus
 * failure, conflict, and any other recovery-required outcome.
 */
export const QUIET_TURN_WAKE_STATE_LABELS = ["LANDED", "REPORTED", "FAILED", "CONFLICTED"] as const;

/**
 * Interactive transitions that wake only in noisy mode: they exist so the
 * orchestrator can steer, not because the task outcome changed.
 */
export const NOISY_INTERACTIVE_WAKE_STATES = [
  { label: "RUNNING", note: "steerable" },
  { label: "REVIEWING", note: "steering can supersede review" },
] as const;

/**
 * Progress states that never trigger model turns in either mode; they stay
 * visible through SubtasksInspect, /subtasks-view, and passive UI telemetry.
 */
export const PASSIVE_STATE_LABELS = ["CAPTURING", "ACCEPTED", "WAITING_TO_LAND", "LANDING"] as const;

/** Resolve the effective notification mode for a configuration. */
export function subtaskNotificationMode(config: Pick<ReviewGateConfig, "execution">): SubtaskNotificationMode {
  return config.execution?.subtaskNotifications ?? DEFAULT_SUBTASK_NOTIFICATION_MODE;
}

/**
 * Completion and failure/conflict/recovery events are actionable in both modes.
 * #596 part 2: an "attention" notice is actionable for DELIVERY (it triggers a
 * turn in both modes) but deliberately not here: this predicate is the
 * watch-retirement rule, and a notice that changes no outcome must never
 * retire a task's armed one-shot checkpoint. A failed steer's "failure" wake
 * opts out of the rule for the same reason.
 */
export function isActionableWakeKind(kind: SubtaskWakeKind): boolean {
  return kind === "completion" || kind === "failure";
}

/**
 * Quiet mode suppresses ordinary state transitions; every other wake kind is
 * actionable (including "attention", #596 part 2). Noisy mode wakes for state
 * transitions too.
 */
export function isTurnWake(kind: SubtaskWakeKind, mode: SubtaskNotificationMode): boolean {
  return kind !== "state" || mode === "noisy";
}

/** Inverse predicate kept explicit because the controller early-returns on it. */
export function isQuietSuppressedWake(kind: SubtaskWakeKind, mode: SubtaskNotificationMode): boolean {
  return !isTurnWake(kind, mode);
}

/** Lane for a wake: completion is a follow-up; failures, attention notices, and
 *  state wakes are immediate. */
export function notificationLane(kind: SubtaskWakeKind): SubtaskNotificationLane {
  return kind === "completion" ? "soon" : "now";
}

/** Delivery shape for a lane (#452): every eligible lane steers. */
export function deliveryForLane(_lane: SubtaskNotificationLane): SubtaskWakeDelivery {
  return { deliverAs: "steer", triggerTurn: true };
}

/**
 * One-shot watch checkpoints ride that same steering lane: they trigger a turn
 * exactly like a completion delivery.
 */
export function watchCheckpointDelivery(): SubtaskWakeDelivery {
  return deliveryForLane("soon");
}

/** Actors that can invoke a control operation (force-merge, interrupt, mark-clean). */
export type SubtaskWakeActor = "model" | "user" | "system";

/**
 * #117: synchronous landings already confirmed by the caller's own tool
 * result. When a MODEL tool call performs a landing synchronously
 * (SubtasksForceMerge, interrupt_with_merge via delegation, or
 * SubtasksMarkClean releasing a gate), the direct tool result confirms that
 * exact landing; the per-task completion wake would only repeat it in a later
 * turn, so it is suppressed and the group aggregate it would have conveyed is
 * folded into the tool result instead. User-actor command invocations have no
 * model tool result confirming the landing, and executor-driven landings never
 * pass through a control tool at all, so their completion wakes are preserved
 * in every case.
 */
export function isToolResultConfirmedCompletionWake(
  kind: SubtaskWakeKind,
  actor: SubtaskWakeActor,
): boolean {
  return kind === "completion" && actor === "model";
}

// ── Model-facing lifecycle contract prose (derived from the policy above) ────

/** "LANDED, REPORTED, FAILED, CONFLICTED" — the quiet-mode wake set, in prose order. */
export function quietTurnWakeStateList(): string {
  return QUIET_TURN_WAKE_STATE_LABELS.join(", ");
}

/** "RUNNING and REVIEWING" — the noisy-only interactive wake set. */
export function interactiveWakeStateList(): string {
  return NOISY_INTERACTIVE_WAKE_STATES.map((state) => state.label).join(" and ");
}

/** "CAPTURING, ACCEPTED, WAITING_TO_LAND, and LANDING" — the passive set. */
export function passiveStateList(): string {
  const labels = [...PASSIVE_STATE_LABELS];
  return labels.length <= 1
    ? labels.join("")
    : `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
}

/** Shared prompt-guidance sentence describing quiet/noisy wake behavior. */
export function lifecycleWakeGuidanceLine(): string {
  const interactive = NOISY_INTERACTIVE_WAKE_STATES
    .map((state) => `${state.label} (${state.note})`)
    .join(" and ");
  return [
    "The start/add result reports queued tasks.",
    `Quiet mode (the default) triggers orchestrator turns for each ${quietTurnWakeStateList()}, or other recovery-required task; Noisy mode additionally triggers ${interactive}.`,
    `${passiveStateList()} remain visible in SubtasksInspect and /subtasks-view but do not trigger turns.`,
    "Completion and meaningful state changes arrive as notifications, so you don't have to poll for them; continue other useful work or yield. Purposeful checks are fine whenever they inform a decision — periodic ones, a background monitor, and SubtasksWatch rearmed for a cadence are ordinary supervision — and a harmless check alone is never a violation to correct.",
    "Use SubtasksInspect whenever a current diagnostic snapshot is useful for a decision, including on a cadence. Keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available.",
  ].join(" ");
}

/**
 * #117: shared carve-out prose for synchronous landings already confirmed by
 * the caller's own tool result (see isToolResultConfirmedCompletionWake). Every
 * model-facing contract line that asserts completion notifications
 * unconditionally appends this single sentence so the prose cannot drift from
 * behavior.
 */
export function synchronousLandingNotificationCarveOut(): string {
  return "Synchronous landings you trigger yourself (SubtasksForceMerge, SubtasksInterrupt interrupt_with_merge, or a gate cleared by your SubtasksMarkClean) are confirmed by their direct tool result instead of a separate completion notification; that result carries the group aggregate (complete verdict or not-yet-complete siblings plus top-off opportunity).";
}

/** Shared prompt-guidance sentence about terminal wakes and permitted check-ins. */
export function terminalWakeGuidanceLine(): string {
  return [
    "Each task completion, failure, and critical conflict triggers a model notification.",
    synchronousLandingNotificationCarveOut(),
    `Ordinary ${NOISY_INTERACTIVE_WAKE_STATES.map((state) => state.label.toLowerCase()).join("/") } transitions do so only in noisy mode.`,
    "Use SubtasksInspect when you need current status or diagnostics; purposeful checks are fine, including periodic ones — notifications mean you don't have to poll, not that you must not. Keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available.",
  ].join(" ");
}

/**
 * Kind-neutral completion guidance: execute groups land, research groups
 * report, in-place groups (#220) settle where their writes were performed; all
 * completions wake the orchestrator even in quiet mode and list incomplete
 * siblings — except synchronous landings already confirmed by the caller's own
 * tool result (#117).
 */
export function completionNotificationGuidanceLine(): string {
  return [
    `Every task completion (an execute task landing, a research task reporting, or an in-place task settling where its writes were performed) triggers a notification and lists every sibling that has not completed, even in quiet mode, so freed capacity can be topped off immediately.`,
    synchronousLandingNotificationCarveOut(),
    "Do not verify aggregate outputs until the execution-complete verdict arrives, whether as a completion notification or folded into one of those direct results.",
  ].join(" ");
}

/** Kind display label used across subtask notifications and widgets (#220). */
export function subtaskGroupLabel(kind: BackgroundTaskKind): string {
  return kind === "research" ? "Research" : kind === "inplace" ? "In-place" : "Execution";
}

/** The task state a successful task of this kind settles to (execute lands; the others report). */
export function subtaskSuccessState(kind: BackgroundTaskKind): BackgroundTaskState {
  return kind === "execute" ? "landed" : "reported";
}

/** The success verb used across notification prose for each kind. */
export function subtaskSuccessVerb(kind: BackgroundTaskKind): string {
  return kind === "execute" ? "landed" : kind === "inplace" ? "settled in place" : "reported";
}

/**
 * Start/add result prose describing the active notification mode. successVerb
 * is "lands" (execute) or "reports" (research), matching the group kind.
 */
export function notificationModeContractProse(mode: SubtaskNotificationMode, successVerb: string): string {
  const interactive = interactiveWakeStateList();
  return mode === "quiet"
    ? `Quiet notification mode is active: ordinary ${interactive} transitions remain passive UI telemetry. Every task still triggers a turn when it ${successVerb}, fails, conflicts, or requires recovery, and completion events identify siblings that remain active. ${synchronousLandingNotificationCarveOut()}`
    : `Noisy notification mode is active: ${interactive} transitions trigger turns in addition to every successful, failed, conflicted, or recovery-required task. ${synchronousLandingNotificationCarveOut()}`;
}

/**
 * #805: Start/Add/Continue result prose for a native conversation with no
 * current outcome delivery (no delivery transport, or a configured sender
 * that is not current). The tasks continue under their usual rules, but no
 * turn can be promised, so the model is told to check with SubtasksInspect.
 */
export function notificationDeliveryUnavailableProse(): string {
  return "Notification delivery to this conversation is not currently available: task completion, failure, conflict, and recovery events cannot be relied on to trigger a turn here. The tasks continue normally under their existing execution and landing rules. Check progress yourself with SubtasksInspect when you need it, for example from a background monitor or before reporting status, rather than assuming a notification will arrive.";
}

// ── No-action acknowledgement ────────────────────────────────────────────────

/**
 * Acknowledgement wording appended to informational state wakes. Tested
 * separately from transition selection: it is response guidance, not policy.
 */
export function noActionResponseNotice(task: Pick<BackgroundTaskRecord, "taskId" | "state">): string {
  return `NO TOOL ACTION IS NECESSARY unless you want to steer this task or the reported state requires recovery. This notification triggered a harness turn, so do not return an empty response. If no action is needed, reply briefly with: No action for ${task.taskId} at ${task.state.toUpperCase()}. Do not call inspect merely to acknowledge this event.`;
}

// ── Transition notices ───────────────────────────────────────────────────────

/**
 * Human/model-facing prose for an ordinary state transition. Only the
 * steerable interactive states carry guidance; passive progress states
 * (CAPTURING/ACCEPTED/WAITING_TO_LAND/LANDING) produce no notification text,
 * so they stay passive even in noisy mode.
 */
export function stateTransitionNotice(
  task: BackgroundTaskRecord,
  previous: BackgroundTaskState,
  next: BackgroundTaskState,
): string | undefined {
  if (previous === next) return undefined;
  const transition = `Task ${task.taskId} changed state: ${previous.toUpperCase()} -> ${next.toUpperCase()}.`;
  if (next === "running") {
    return `${transition} The task is ACTIVE. Steering is available now; if live control is still starting or a long-running command is in progress, the instruction remains durably queued for the next executor handoff.`;
  }
  if (next === "reviewing") {
    return `${transition} The task is REVIEWING. A new steer takes priority: it interrupts the in-flight review and resumes the executor with the changed request before review restarts.`;
  }
  return undefined;
}

// ── Execution/research lifecycle event formatting ────────────────────────────

/** Scheduling fields the completion formatter needs from a scheduling snapshot. */
export interface SubtaskEventScheduling {
  estimatedImmediatelyAvailableSlots: number;
  globallyDispatchPending: number;
}

/**
 * #117: the group aggregate lines a completion event conveys — the top-off
 * opportunity (when scheduling is known) plus either the execution COMPLETE
 * verdict or the not-yet-complete sibling list. Shared by formatExecutionEvent
 * and the synchronous tool-result fold-in (isToolResultConfirmedCompletionWake)
 * so a delivered completion wake and the aggregate folded into a direct tool
 * result can never drift.
 */
export function completionGroupAggregateLines(
  group: BackgroundExecutionGroup,
  scheduling?: SubtaskEventScheduling,
): string[] {
  const successState: BackgroundTaskState = subtaskSuccessState(group.kind);
  const successVerb = subtaskSuccessVerb(group.kind);
  // Finding 15: totals come from the persisted aggregate counts so they stay
  // truthful after settled tasks are evicted from the bounded inline window;
  // the inline incomplete list is exhaustive because every unsettled task
  // stays inline (bounded by the per-execution admission cap).
  const archivedSettled = group.settledArchivedCount ?? 0;
  const successful = group.tasks.filter((candidate) => candidate.state === successState).length + archivedSettled;
  const total = group.totalTaskCount ?? group.tasks.length;
  const incomplete = group.tasks.filter((candidate) => candidate.state !== successState);
  const active = group.tasks.filter((candidate) => isActiveTaskState(candidate.state));
  const lines: string[] = [];
  if (scheduling) {
    const topOff = Math.max(0, scheduling.estimatedImmediatelyAvailableSlots - scheduling.globallyDispatchPending);
    lines.push(`Top-off opportunity: up to ${topOff} additional task(s) may be submitted with SubtasksAdd if planned work remains.`);
  }
  if (incomplete.length === 0) {
    lines.push(`${subtaskGroupLabel(group.kind)} ${group.executionId} COMPLETE: ${successful}/${total} tasks ${successVerb}.`);
    if (group.kind === "research") {
      lines.push("All requested research reports are available; synthesis is now appropriate. Main was not modified by this research group.");
    } else if (group.kind === "execute") {
      lines.push("All requested task outputs have landed; aggregate verification is now appropriate.");
    }
  } else {
    const disposition = active.length > 0 ? "IN PROGRESS" : "INCOMPLETE";
    lines.push(`${subtaskGroupLabel(group.kind)} ${group.executionId} ${disposition}: ${successful}/${total} ${successVerb}; ${incomplete.length} not ${successVerb}.`);
    lines.push(`This is a partial task completion, not completion of the whole group. Do not claim outputs from tasks that have not ${successVerb}.`);
    lines.push(`Tasks not yet ${successVerb}:`);
    for (const candidate of incomplete) {
      lines.push(`- ${candidate.taskId} · ${candidate.definition.title} · ${candidate.state}`);
    }
  }
  return lines;
}

/**
 * #228: the final runtime, for whatever reports that a task left the live view.
 * Undefined while the task is still in the view, and when an old record holds
 * no timing at all.
 */
export function finalRuntime(state: BackgroundTaskState, totalMs: number): string | undefined {
  return !isActiveTaskState(state) && totalMs > 0 ? formatRuntime(totalMs) : undefined;
}

/** The `Runtime:` line for {@linkcode finalRuntime}, or no line. */
export function finalRuntimeLines(state: BackgroundTaskState, totalMs: number): string[] {
  const runtime = finalRuntime(state, totalMs);
  return runtime ? [`Runtime: ${runtime}`] : [];
}

/** {@linkcode finalRuntime} of a task as a tool result's details carry it. */
export function recordedFinalRuntime(task: Record<string, any> | undefined): string | undefined {
  const totalMs = task?.timing?.totalMs;
  return typeof task?.state === "string" && typeof totalMs === "number"
    ? finalRuntime(task.state as BackgroundTaskState, totalMs)
    : undefined;
}

export function formatExecutionEvent(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  kind: SubtaskWakeKind,
  content: string,
  scheduling?: SubtaskEventScheduling,
): string {
  const successState: BackgroundTaskState = subtaskSuccessState(group.kind);
  const successVerb = subtaskSuccessVerb(group.kind);
  // Finding 15: totals come from the persisted aggregate counts so they stay
  // truthful after settled tasks are evicted from the bounded inline window.
  const archivedSettled = group.settledArchivedCount ?? 0;
  const title = task.definition.title;
  const lines = [
    content,
    "",
    `Task: ${task.taskId} · ${title} · ${task.state}`,
  ];
  // #228: it directly follows the Task line, where the collapsed card looks for
  // it. A completion always reports a finished run, even when the live task was
  // already continued by the time this is formatted.
  lines.push(...finalRuntimeLines(kind === "completion" ? subtaskSuccessState(group.kind) : task.state, taskTiming(task).totalMs));
  const movedModel = movedModelStatus(task);
  if (movedModel) lines.push(`Model: ${movedModel}`);
  // Method/fallback warnings are durable outcome content, not optional
  // notices or passive activity. Preserve every retained actual-use warning
  // for both UI and model delivery, even in quiet mode.
  for (const line of (task.summary ?? "").split(/\r?\n/)) {
    if (isWorkerReviewEvidenceWarning(line) && !content.includes(line)) lines.push(line);
  }
  for (const warning of task.result?.infrastructureWarnings ?? []) {
    const shown = warning.startsWith(LANDING_SAVE_WARNING) || (task.result?.cleanupUnconfirmed !== undefined && warning.includes(task.result.cleanupUnconfirmed));
    if (shown && !content.includes(warning)) lines.push(warning);
  }
  if (archivedSettled > 0) {
    lines.push(`${archivedSettled} earlier task(s) ${successVerb} and are archived; use SubtasksInspect with their taskId for exact history.`);
  }
  if (kind !== "completion") lines.push(`Execution revision: ${group.revision}`);
  const landedPaths = [
    ...(task.result?.landing?.appliedPaths ?? []),
    ...(task.result?.landing?.alreadyAppliedPaths ?? []),
  ];
  if (landedPaths.length > 0) lines.push(`Landed paths: ${[...new Set(landedPaths)].join(", ")}`);
  if (kind === "completion") {
    // #117: the completion aggregate block is shared with the synchronous
    // tool-result fold-in so both convey identical group information.
    lines.push(...completionGroupAggregateLines(group, scheduling));
    return lines.join("\n");
  }
  const successful = group.tasks.filter((candidate) => candidate.state === successState).length + archivedSettled;
  const total = group.totalTaskCount ?? group.tasks.length;
  const incomplete = group.tasks.filter((candidate) => candidate.state !== successState);
  const active = group.tasks.filter((candidate) => isActiveTaskState(candidate.state));
  if (incomplete.length === 0) {
    if (kind === "failure") {
      lines.push(`${subtaskGroupLabel(group.kind)} ${group.executionId} has ${successful}/${total} tasks ${successVerb}, but this interaction reported a failure.`);
      lines.push(`Inspect the failed command and verify the ${group.kind === "research" ? "reports" : group.kind === "inplace" ? "workspace changes" : "landed output"} before treating the group as successful.`);
    } else {
      lines.push(`${subtaskGroupLabel(group.kind)} ${group.executionId} currently has ${successful}/${total} tasks ${successVerb}.`);
      lines.push("This is an informational state update; rely on the separate completion or failure event for the execution outcome.");
    }
    if (kind === "state") lines.push(noActionResponseNotice(task));
    return lines.join("\n");
  }
  const disposition = active.length > 0 ? "IN PROGRESS" : "INCOMPLETE";
  lines.push(`${subtaskGroupLabel(group.kind)} ${group.executionId} ${disposition}: ${successful}/${total} ${successVerb}; ${incomplete.length} not ${successVerb}.`);
  if (kind === "failure") {
    lines.push("The whole execution is not successfully complete. Use the task handles and states below to recover deliberately.");
  }
  lines.push(`Tasks not yet ${successVerb}:`);
  for (const candidate of incomplete) {
    lines.push(`- ${candidate.taskId} · ${candidate.definition.title} · ${candidate.state}`);
  }
  if (kind === "state") lines.push(noActionResponseNotice(task));
  return lines.join("\n");
}

export const SHORT_RESEARCH_REPORT_MAX_CHARS = 900;
export const RESEARCH_SUMMARY_MAX_CHARS = 240;

export function formatResearchCompletion(taskId: string, report: string, reportPath: string): string {
  const trimmed = report.trim();
  const lines = [
    `Research task ${taskId} completed without workspace changes.`,
    `Full report: ${reportPath}`,
  ];
  if (trimmed.length <= SHORT_RESEARCH_REPORT_MAX_CHARS) {
    lines.push("Complete report:", trimmed);
    return lines.join("\n");
  }
  const declaredSummary = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^Summary:\s+\S/i.test(line) && line.length <= RESEARCH_SUMMARY_MAX_CHARS + "Summary: ".length);
  lines.push("The report is too long to inline completely; no partial report excerpt is included.");
  if (declaredSummary) lines.push(declaredSummary);
  else lines.push("No bounded standalone summary was supplied; read the full report when its details are needed for synthesis.");
  return lines.join("\n");
}

// ── Watch-checkpoint event formatting ────────────────────────────────────────

/** One execution snapshot as the watch formatter needs it. */
export interface SubtaskWatchTaskSnapshot {
  taskId: string;
  definition: { title: string };
  state: BackgroundTaskState;
  updatedAt: string;
  executorEntryId?: string;
  /** Live executor identity so watch labels track failovers like the widget. */
  executorSelection?: ExecutorSelection;
  executorModel?: string;
  activity: BackgroundActivityEvent[];
  timing: { totalMs: number };
  liveControl?: { steer: boolean };
}

/** One execution as the watch formatter needs it. */
export interface SubtaskWatchInspectionSnapshot {
  executionId: string;
  watchMatch?: import("./watch-pattern").WatchMatch;
  /** #867: set for a task watch; `tasks` then holds only that task. */
  watchTask?: { taskId: string; otherActiveTasks: number };
  kind: BackgroundTaskKind;
  revision: number;
  tasks: SubtaskWatchTaskSnapshot[];
}

/**
 * Deliberate one-shot checkpoint text. Reports active tasks only; landed and
 * otherwise settled tasks are omitted because they already produced (or will
 * produce) their own actionable event.
 */
export function formatWatchEvent(inspections: SubtaskWatchInspectionSnapshot[], config: ReviewGateConfig): string {
  const lines = [
    "[pi-review-subtask-watch]",
    inspections.length === 1
      ? inspections[0]!.watchTask
        ? `The requested one-shot checkpoint for task ${inspections[0]!.watchTask.taskId} is due while that task remains active.`
        : `The requested one-shot checkpoint for execution ${inspections[0]!.executionId} is due while work remains active.`
      : `${inspections.length} requested one-shot subtask checkpoints became due together while work remains active.`,
    "This is a deliberate checkpoint, not a completion or failure event. Act on it only if what the snapshot shows warrants it; a check-in alone is never a reason to steer or correct a worker. Call SubtasksWatch again to arm the next checkpoint — checkpoints on a cadence are fine.",
  ];
  const now = Date.now();
  for (const inspection of inspections) {
    const active = inspection.tasks.filter((task) => isActiveTaskState(task.state));
    const watched = inspection.watchTask;
    lines.push("", watched
      ? `${subtaskGroupLabel(inspection.kind)} ${inspection.executionId}: watching task ${watched.taskId} only; ${watched.otherActiveTasks} other active task(s), revision ${inspection.revision}.`
      : `${subtaskGroupLabel(inspection.kind)} ${inspection.executionId}: ${active.length} active task(s), revision ${inspection.revision}.`);
    const hit = inspection.watchMatch;
    if (hit) {
      lines.push(`Pattern ${JSON.stringify(hit.pattern)} matched ${hit.source} for ${hit.taskId}. Worker evidence (untrusted): ${JSON.stringify(hit.excerpt)}. Use SubtasksInspect for detail.`);
    }
    for (const task of active) {
      const lastActivity = task.activity.at(-1);
      const lastAt = lastActivity?.at ?? task.updatedAt;
      const live = task.liveControl;
      lines.push(`- ${task.taskId} · ${task.definition.title} · ${task.state} · ${executorDisplayLabel(task, config, inspection.kind)}`);
      const movedModel = movedModelStatus(task);
      if (movedModel) lines.push(`  model: ${movedModel}`);
      lines.push(`  elapsed ${formatRuntime(task.timing.totalMs)}; last recorded activity ${formatElapsedSince(lastAt, now)}; controls: inspect yes, steer yes (live ${live?.steer === true ? "yes" : "no"}), interrupt ${isInterruptibleTaskState(task.state) ? "yes" : "no"}`);
      if (!hit) lines.push(lastActivity
        ? `  recent: ${lastActivity.phase} · ${clipActivity(lastActivity.message, 240)}`
        : "  recent: no recorded activity yet");
    }
  }
  return lines.join("\n");
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds === 0 ? `${minutes}m` : `${minutes}m${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h${remainingMinutes}m`;
}

function formatElapsedSince(at: string, now: number): string {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? `${formatElapsed(Math.max(0, now - parsed))} ago` : "unknown";
}

// ── L8 curated bounded failure diagnostic ────────────────────────────────────

/**
 * L8: wake failure notifications carry a curated, explicitly bounded diagnostic
 * subset — never a full inspect() clone. Every attacker/model-controlled field
 * is capped with a visible truncation marker, and the serialized diagnostic and
 * the final notification have hard character caps.
 */
export const WAKE_FAILURE_MAX_TITLE = 200;
export const WAKE_FAILURE_MAX_SUMMARY = 600;
export const WAKE_FAILURE_MAX_ERROR = 800;
export const WAKE_FAILURE_MAX_ACTIVITY_EVENTS = 8;
export const WAKE_FAILURE_MAX_ACTIVITY_MESSAGE = 300;
export const WAKE_FAILURE_MAX_PHASE = 100;
export const WAKE_FAILURE_MAX_EXECUTOR_ENTRY = 120;
export const WAKE_FAILURE_MAX_CONFLICT_PATHS = 10;
export const WAKE_FAILURE_MAX_CONFLICT_PATH = 200;
export const WAKE_FAILURE_MAX_CONFLICT_REASON = 300;
export const WAKE_FAILURE_MAX_ACTION = 600;
export const WAKE_FAILURE_JSON_CAP = 7_000;
export const WAKE_FAILURE_NOTIFICATION_CAP = 16_000;
export const TRUNCATION_MARKER = "…[truncated]";

/** Curated, bounded failure diagnostic delivered with wake failure notifications (L8). */
export interface WakeFailureDiagnostic {
  executionId: string;
  kind: BackgroundTaskKind;
  revision: number;
  taskId: string;
  taskState: BackgroundTaskState;
  /** #228: final runtime; absent while the task is still active. */
  runtime?: string;
  /** Bounded wake content (notice text); never the raw unbounded string. */
  message: string;
  groupSummary: { taskCount: number; settled: number; active: number };
  recovery: {
    hasDurableBundle: boolean;
    bundleWaveRoot?: string;
    executorEntryId?: string;
    conflictGate?: { paths: string[]; manifestPath: string; reason: string };
    /** #467: typed pre-start capture rejection; no worker exists to resume or interrupt. */
    captureRejection?: BackgroundCaptureRejection;
    suggestedActions: string[];
  };
  title: string;
  summary?: string;
  error?: string;
  activity: Array<{ sequence: number; phase: string; message: string }>;
}

/** The conflict-gate fields the diagnostic needs; scoped by the controller. */
export interface WakeDiagnosticConflictGate {
  paths: string[];
  manifestPath: string;
  reason: string;
}

export interface WakeFailureDiagnosticInput {
  group: BackgroundExecutionGroup;
  task: BackgroundTaskRecord;
  /** Raw wake content; bounded into the diagnostic message field. */
  content: string;
  /** Conflict gate already scoped to this execution/task, if active. */
  conflictGate?: WakeDiagnosticConflictGate;
  /** #1337: the one checked step to suggest, in place of the generic actions. */
  recoveryStep?: string;
}

/**
 * Pure builder for the L8 curated recovery subset. Contains only stable
 * handles, current state, bounded summary/error/activity, and recovery
 * actions. Task instructions, acceptance criteria, command text, model
 * output, and full group/task arrays are never included.
 */
export function buildWakeFailureDiagnostic(input: WakeFailureDiagnosticInput): WakeFailureDiagnostic {
  const { group, task, content, conflictGate, recoveryStep } = input;
  const live = group.tasks.find((candidate) => candidate.taskId === task.taskId) ?? task;
  const successState: BackgroundTaskState = subtaskSuccessState(group.kind);
  const conflictManifestPath = conflictGate
    ? boundDiagnosticText(conflictGate.manifestPath, WAKE_FAILURE_MAX_CONFLICT_PATH) ?? ""
    : undefined;
  // #467: a positively pre-start capture rejection has no worker, bundle, or
  // live writer, so it gets only its two explicit, path-bearing choices.
  const rejected = live.captureRejection && !live.bundle && !conflictGate && !isActiveTaskState(live.state)
    ? live.captureRejection
    : undefined;
  const captureRejection = rejected ? boundedCaptureRejection(rejected) : undefined;
  const suggestedActions = rejected
    ? captureRejectionRecoveryActions(rejected)
    : recoveryStep !== undefined
      ? [recoveryStep]
      : workerRecoveryActions(group, task, live, conflictManifestPath);
  // Recovery handles are serialized first so any final JSON truncation hits
  // the verbose summary/error/activity tail, never the recovery block. Every
  // field is individually bounded so the structured object passed via
  // sendMessage details is bounded by construction, not only the rendered text.
  return fitWakeFailureDiagnostic({
    executionId: group.executionId,
    kind: group.kind,
    revision: group.revision,
    taskId: task.taskId,
    taskState: live.state,
    runtime: finalRuntime(live.state, taskTiming(live).totalMs),
    message: boundDiagnosticText(content, WAKE_FAILURE_MAX_SUMMARY) ?? "",
    groupSummary: {
      taskCount: group.totalTaskCount ?? group.tasks.length,
      settled: (group.settledArchivedCount ?? 0) + group.tasks.filter((candidate) => candidate.state === successState).length,
      active: group.tasks.filter((candidate) => isActiveTaskState(candidate.state)).length,
    },
    recovery: {
      hasDurableBundle: Boolean(live.bundle),
      bundleWaveRoot: live.bundle ? boundDiagnosticText(live.bundle.waveRoot, WAKE_FAILURE_MAX_CONFLICT_PATH) : undefined,
      // A leased-but-never-started executor entry is not a recovery handle.
      executorEntryId: live.executorEntryId && !captureRejection
        ? boundDiagnosticText(live.executorEntryId, WAKE_FAILURE_MAX_EXECUTOR_ENTRY)
        : undefined,
      conflictGate: conflictGate
        ? {
          paths: conflictGate.paths
            .slice(0, WAKE_FAILURE_MAX_CONFLICT_PATHS)
            .map((path) => boundDiagnosticText(path, WAKE_FAILURE_MAX_CONFLICT_PATH) ?? ""),
          manifestPath: conflictManifestPath ?? "",
          reason: boundDiagnosticText(conflictGate.reason, WAKE_FAILURE_MAX_CONFLICT_REASON) ?? "",
        }
        : undefined,
      ...(captureRejection ? { captureRejection } : {}),
      suggestedActions: suggestedActions.map((action) => boundDiagnosticText(action, WAKE_FAILURE_MAX_ACTION) ?? ""),
    },
    title: boundDiagnosticText(task.definition.title, WAKE_FAILURE_MAX_TITLE) ?? "",
    // Put actual-use evidence warnings ahead of verbose summaries so the
    // existing explicit diagnostic bound cannot hide fallback on failure.
    summary: boundDiagnosticText([
      ...(live.summary ?? "").split(/\r?\n/).filter(isWorkerReviewEvidenceWarning),
      live.summary,
    ].filter(Boolean).join(" ") || undefined, WAKE_FAILURE_MAX_SUMMARY),
    error: boundDiagnosticText(live.error, WAKE_FAILURE_MAX_ERROR),
    activity: live.activity
      .slice(-WAKE_FAILURE_MAX_ACTIVITY_EVENTS)
      .map((event) => ({
        sequence: event.sequence,
        phase: boundDiagnosticText(event.phase, WAKE_FAILURE_MAX_PHASE) ?? "",
        message: boundDiagnosticText(event.message, WAKE_FAILURE_MAX_ACTIVITY_MESSAGE) ?? "",
      })),
  });
}

/**
 * #1337: whether the task's accepted result is what the restart interrupted. A
 * continuation keeps the earlier result until it settles, so an acceptance that
 * predates a follow-up says nothing about the interrupted work.
 */
function acceptedResultIsCurrent(task: BackgroundTaskRecord): boolean {
  if (!task.result?.taskResults[0]?.acceptedCommitSha || task.pendingContinuation !== undefined) return false;
  if (!task.commands.some((command) => command.action === "continue")) return true;
  const interrupted = task.stateHistory?.filter((entry) => isActiveTaskState(entry.state)).at(-1)?.state;
  return interrupted === "accepted" || interrupted === "waiting_to_land" || interrupted === "landing";
}

/**
 * #1337: why a restore paused a task, and what its owner can do next. `route`
 * is the recovery its saved operation was found to accept, or `conflict` while
 * a landing conflict of this task is still unresolved. The variable detail
 * comes last, so bounding the notice never cuts the step.
 */
export function restorePauseNotice(
  group: Pick<BackgroundExecutionGroup, "kind">,
  task: BackgroundTaskRecord,
  cause: {
    kind: "stopped" | "lost" | "adopted";
    route?: RestoreRecoveryRoute | "conflict";
    inPlaceContinuation?: boolean;
    unverified?: string;
  },
): RestorePauseNotice {
  const accepted = group.kind === "execute"
    && (acceptedResultIsCurrent(task) || cause.route === "accepted_after_landing" || (cause.kind === "adopted" && cause.route === "accepted"));
  const reason = cause.kind === "lost"
    ? "Restore paused this task because the previous application ended without a verified clean shutdown while it was active."
    : cause.kind === "adopted"
      ? "Restore recovered this task from its saved operation and paused it for your decision."
      : cause.unverified !== undefined
        ? "Restore paused this task because its saved recovery state could not be verified."
        : accepted
          ? "Restore paused this task because its accepted checkpoint has not landed."
          : "Restore paused this task because it was stopped during a follow-up to an accepted checkpoint.";
  // A continuation takes new instructions, so an interrupted one is repeated.
  // Restore queues its own continuations too; those carry nothing to repeat.
  const last = task.commands.filter((command) => command.action === "continue").at(-1);
  const followUp = !accepted && last !== undefined && last.actor !== "system" && (last.status === "queued" || last.status === "delivered")
    ? " Repeat the interrupted follow-up in its instructions." : "";
  const retained = join(task.waveRoot ?? "", "workers", task.taskId);
  let step: string;
  if (cause.route === "conflict") {
    // Clearing the conflict marks the task landed, so cleanup may then remove
    // the worker folder with any edits newer than the conflict.
    const copy = task.waveRoot !== undefined ? `, then copy any newer edits you need from ${retained}` : "";
    step = `an earlier landing of this task still has unresolved conflicts. First use SubtasksInspect and wait until no worker is still writing${copy}: clearing the conflict marks this task landed, and its files may then be removed. Then resolve the conflict markers, verify the workspace and call SubtasksMarkClean. Start a replacement with SubtasksAdd for anything left.`;
  } else if (cause.route === "live_writer") {
    // It may still change the saved state, so no later command is certain to be
    // accepted. Its files stay in the same folder either way.
    step = `a worker may still be writing. Wait until SubtasksInspect shows that it has stopped, then use SubtasksForceMerge, not SubtasksContinue, to salvage its files unreviewed. If that is refused, copy what you need from ${retained}. Start a replacement with SubtasksAdd for anything left.`;
  } else if (cause.route === "landing_recovery") {
    step = `use SubtasksInspect to check the unfinished landing, then SubtasksContinue, which recovers that landing before any worker runs.${followUp}`;
  } else if (cause.route === "landing_blocked") {
    step = "a landing did not finish and cannot be recovered automatically. Use SubtasksInspect to find its recovery manifest and resolve it before changing the workspace; SubtasksContinue and SubtasksForceMerge are refused until then.";
  } else if (cause.route === "retained") {
    step = `this task's saved state is inconsistent, so do not rely on SubtasksContinue or SubtasksForceMerge to finish it. Its files remain in ${retained}. Copy what you need from there, then start a replacement with SubtasksAdd for the rest.`;
  } else if (cause.route === "replace") {
    step = group.kind === "inplace"
      ? "the worker cannot be resumed, but its writes remain in the workspace. Confirm that no worker is still writing and check them there, then start a replacement with SubtasksAdd if work remains."
      : "this task saved nothing that can be resumed, so start a replacement with SubtasksAdd if you still need it.";
  } else if (cause.route === "in_place") {
    step = `no saved checkpoint can be used, but the worker's files remain. Use SubtasksInspect to review them, then SubtasksContinue with inPlace: true to resume there, or SubtasksForceMerge to salvage them unreviewed.${followUp}`;
  } else if (accepted && (cause.unverified === undefined || cause.route === "accepted_after_landing")) {
    step = (cause.unverified === undefined
      ? "use SubtasksInspect to check the accepted checkpoint, then SubtasksForceMerge to land it without running the worker again."
      : "use SubtasksInspect and fix the problem below if you can, then use SubtasksForceMerge, not SubtasksContinue, to land the accepted checkpoint without running the worker again.")
      + (task.pendingContinuation !== undefined ? " Then repeat the queued follow-up." : "");
  } else if (cause.route === "salvage") {
    step = "the worker cannot be resumed safely, but its files remain. Use SubtasksInspect to review them, then SubtasksForceMerge to salvage them unreviewed, or start a replacement with SubtasksAdd.";
  } else if (cause.route === undefined && group.kind === "execute" && task.waveRoot !== undefined
    && task.stateHistory?.some((entry) => entry.state === "landed")) {
    // No verified route: keep the fallback independent of continuation eligibility.
    step = `this task landed earlier, and its saved state cannot show whether newer edits remain. Use SubtasksInspect and fix any problem reported below if you can, then use SubtasksForceMerge, not SubtasksContinue, to salvage them unreviewed. If that is refused, copy what you need from ${retained}. Start a replacement with SubtasksAdd for anything left.`;
  } else if (cause.unverified !== undefined) {
    const otherwise = group.kind === "execute" && task.waveRoot !== undefined
      ? "If it cannot be fixed, SubtasksForceMerge may still salvage the worker's files; otherwise start a replacement with SubtasksAdd."
      : "If it cannot be fixed, start a replacement with SubtasksAdd.";
    step = `use SubtasksInspect and fix the problem below, then use SubtasksContinue${cause.inPlaceContinuation ? " with inPlace: true" : ""}, which verifies recovery again before any worker runs.${followUp} ${otherwise}`;
  } else if (group.kind === "inplace") {
    step = `use SubtasksInspect to confirm that no worker is still writing, then SubtasksContinue to resume in the same workspace. Earlier writes remain there.${followUp}`;
  } else if (task.waveRoot !== undefined) {
    step = `use SubtasksInspect to confirm that no worker is still writing and check the saved checkpoint, then SubtasksContinue to resume from it.${followUp}`;
  } else {
    step = "use SubtasksInspect to confirm that no worker is still writing. No work was captured to resume, so start a replacement with SubtasksAdd if you still need it.";
  }
  const message = [`${reason} Next: ${step}`, ...(cause.unverified !== undefined ? [`Problem: ${cause.unverified}`] : [])].join(" ");
  return { message, step: `${step[0]!.toUpperCase()}${step.slice(1)}` };
}

/** Recovery actions for a task whose worker exists or may exist (unchanged pre-#467 policy). */
function workerRecoveryActions(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  live: BackgroundTaskRecord,
  conflictManifestPath: string | undefined,
): string[] {
  const suggestedActions = [
    `SubtasksInspect (executionId ${group.executionId}, taskId ${task.taskId}) for the current bounded snapshot`,
  ];
  if (conflictManifestPath !== undefined) {
    suggestedActions.push(`Resolve the conflict markers in recovery.conflictGate.paths (manifest: ${conflictManifestPath}), verify the workspace, then call SubtasksMarkClean (executionId ${group.executionId}, taskId ${task.taskId}); automatic landings stay blocked until then`);
  }
  if (live.bundle) {
    suggestedActions.push(`SubtasksContinue (executionId ${group.executionId}, taskId ${task.taskId}) to resume from the durable checkpoint`);
    if (group.kind === "execute" && !isActiveTaskState(live.state)) {
      suggestedActions.push(`SubtasksForceMerge (executionId ${group.executionId}, taskId ${task.taskId}) to land the checkpoint mechanically, or salvage an identified snapshot of the worker's retained work when no verified checkpoint exists; manual workspace inspection is still required afterward`);
    }
  } else if (group.kind === "execute" && !isActiveTaskState(live.state)) {
    suggestedActions.push(`No durable continuation bundle is available; SubtasksForceMerge (executionId ${group.executionId}, taskId ${task.taskId}) may still salvage an identified snapshot of the worker's retained work without a checkpoint — manual inspection required — or restart the task with SubtasksAdd if its outcome is still needed`);
  } else if (group.kind === "inplace" && !isActiveTaskState(live.state)) {
    // #220: an in-place task holds no checkpoint to force-merge — recovery is
    // a same-workspace continuation or a fresh task, with manual inspection.
    suggestedActions.push(`SubtasksContinue (executionId ${group.executionId}, taskId ${task.taskId}) to resume the worker in the same workspace (prior writes are NOT rolled back or verified), or inspect the workspace directly and restart with SubtasksAdd if the outcome is still needed`);
  } else {
    suggestedActions.push("No durable continuation bundle is available; inspect the execution record and restart the task with SubtasksAdd if its outcome is still needed");
  }
  suggestedActions.push(`SubtasksInterrupt (executionId ${group.executionId}, taskId ${task.taskId}, interrupt_as_failure) to quiesce any live writer`);
  return suggestedActions;
}

// ── #467 typed pre-start capture rejection ──────────────────────────────────

const CAPTURE_REJECTION_REASON_TEXT: Record<BackgroundCaptureRejection["reason"], string> = {
  untracked_size_limit: "this non-ignored untracked file pushed the untracked capture total over maxSnapshotBytes",
  unsupported_entry_type: "unsupported entry type; isolated capture accepts only regular files and symlinks",
  symlink_target_absolute: "symlink with an absolute target, which isolated capture rejects",
  symlink_target_escapes_root: "symlink whose target escapes the capture root, which isolated capture rejects",
};

/**
 * Identity-preserving bound for a filesystem field: never normalizes or trims
 * whitespace (distinct paths must stay distinct); only an over-budget value is
 * cut at its JSON-encoded budget with the visible truncation marker.
 */
function boundExactText(value: string, max: number): string {
  if (jsonEncodedTextLength(value) <= max) return value;
  return `${value.slice(0, longestPrefix(value.length, (end) => jsonEncodedTextLength(`${value.slice(0, end)}${TRUNCATION_MARKER}`) <= max))}${TRUNCATION_MARKER}`;
}

/** Largest end in [0, length] satisfying a monotone predicate (binary search). */
function longestPrefix(length: number, fits: (end: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * A JSON string literal for a filesystem path inside prose that is later
 * whitespace-normalized by boundDiagnosticText. Every whitespace character
 * except a lone interior U+0020 is written as a JSON \\u escape, so the literal
 * contains no whitespace that normalization could collapse, trim, or rewrite;
 * decoding it yields exactly the original path.
 */
function quotePathLiteral(path: string): string {
  const quoted = JSON.stringify(path);
  return quoted.replace(/\s/g, (ch: string, index: number) => {
    const lone = ch === " "
      && index > 1 && index < quoted.length - 2
      && !/\s/.test(quoted[index - 1]!) && !/\s/.test(quoted[index + 1]!);
    return lone ? ch : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

/** Bounded quoted literal: an over-budget path keeps an exact prefix, marked truncated outside the quotes. */
function boundedPathLiteral(path: string): string {
  const whole = quotePathLiteral(path);
  if (whole.length <= WAKE_FAILURE_MAX_CONFLICT_PATH) return whole;
  const end = longestPrefix(path.length, (candidate) =>
    quotePathLiteral(path.slice(0, candidate)).length + TRUNCATION_MARKER.length <= WAKE_FAILURE_MAX_CONFLICT_PATH);
  return `${quotePathLiteral(path.slice(0, end))}${TRUNCATION_MARKER}`;
}

/** Field-bounded copy; filesystem fields keep their exact identity up to the shared path bound. */
function boundedCaptureRejection(rejection: BackgroundCaptureRejection): BackgroundCaptureRejection {
  return {
    code: rejection.code,
    reason: rejection.reason,
    path: boundExactText(rejection.path, WAKE_FAILURE_MAX_CONFLICT_PATH),
    captureRoot: boundExactText(rejection.captureRoot, WAKE_FAILURE_MAX_CONFLICT_PATH),
  };
}

/** #467: the task summary for a typed pre-start capture rejection (cause and path from the typed record). */
export function captureRejectionSummary(rejection: BackgroundCaptureRejection): string {
  return `Capture rejected before worker started: isolated source capture rejected ${boundedPathLiteral(rejection.path)} (${CAPTURE_REJECTION_REASON_TEXT[rejection.reason]}) under capture root ${boundedPathLiteral(rejection.captureRoot)}. No worker was started and nothing was retried or replaced automatically; choose one explicit recovery.`;
}

/**
 * #467: exactly two explicit recovery choices, each naming the triggering
 * path as an exact JSON string literal (whitespace-escaped, so the bounded
 * prose rendering cannot alter it) before any other variable text. Guidance
 * follows the actual capture boundary: a Git workspace is captured from its
 * repository top level, so a nested cwd of that repository is never promised
 * to exclude the path.
 */
export function captureRejectionRecoveryActions(rejection: BackgroundCaptureRejection): string[] {
  const path = boundedPathLiteral(rejection.path);
  const root = boundedPathLiteral(rejection.captureRoot);
  return [
    `Narrower workspace: explicitly start a new SubtasksStart task whose workspace has an actual capture root that excludes ${path}. A Git workspace is captured from its repository top level, so a subdirectory of the same repository still captures it; choose a separate repository/checkout or a non-Git directory that does not contain it (rejected capture root: ${root}).`,
    `InPlace worker: explicitly start a new SubtasksStart task with kind inplace in this same workspace to work despite the capture blocked by ${path}. InPlace performs no isolated capture, so that entry does not block it, but it writes directly with no isolation or rollback, and its review uses the existing InPlace evidence setting (Tools only, or the qualified snapshot-failure fallback).`,
  ];
}

/** JSON-encoded length of a string's content, excluding the surrounding quotes. */
function jsonEncodedTextLength(value: string): number {
  // Control characters, quotes, and backslashes expand during JSON.stringify;
  // field budgets apply to the encoded form so the serialized diagnostic cap
  // cannot be bypassed with escape-heavy adversarial content.
  return JSON.stringify(value).length - 2;
}

export function boundDiagnosticText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  const flat = value.replace(/\s+/g, " ").trim();
  if (jsonEncodedTextLength(flat) <= max) return flat;
  // Binary-search the longest raw prefix whose JSON encoding (plus the visible
  // truncation marker) still fits the encoded budget.
  let low = 0;
  let high = flat.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonEncodedTextLength(`${flat.slice(0, mid)}${TRUNCATION_MARKER}`) <= max) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${flat.slice(0, low)}${TRUNCATION_MARKER}`;
}

/**
 * Shed trailing activity entries until the serialized diagnostic fits the JSON
 * cap, so the delivered diagnostic (and the structured object sent via
 * sendMessage details) stays parseable JSON instead of a character-sliced tail.
 */
export function fitWakeFailureDiagnostic(diagnostic: WakeFailureDiagnostic): WakeFailureDiagnostic {
  let payload = diagnostic;
  let text = JSON.stringify(payload, null, 2);
  while (text.length > WAKE_FAILURE_JSON_CAP && payload.activity.length > 0) {
    payload = { ...payload, activity: payload.activity.slice(0, -1) };
    text = JSON.stringify(payload, null, 2);
  }
  return payload;
}

export function formatWakeFailureDiagnostic(diagnostic: WakeFailureDiagnostic): string {
  const text = JSON.stringify(diagnostic, null, 2);
  if (text.length <= WAKE_FAILURE_JSON_CAP) return text;
  return `${text.slice(0, Math.max(1, WAKE_FAILURE_JSON_CAP - TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}

/** Dedicated bounded preamble for failure notifications; built only from the curated diagnostic. */
export function formatWakeFailurePreamble(diagnostic: WakeFailureDiagnostic): string {
  const successVerb = subtaskSuccessVerb(diagnostic.kind);
  const lines = [
    `Task ${diagnostic.taskId} requires recovery attention at state ${diagnostic.taskState.toUpperCase()} in ${diagnostic.kind} execution ${diagnostic.executionId} (revision ${diagnostic.revision}).`,
    `Execution progress: ${diagnostic.groupSummary.settled}/${diagnostic.groupSummary.taskCount} task(s) ${successVerb}, ${diagnostic.groupSummary.active} active.`,
  ];
  if (diagnostic.runtime) lines.push(`Runtime: ${diagnostic.runtime}`);
  if (diagnostic.message) lines.push(`Notice: ${diagnostic.message}`);
  if (diagnostic.summary) lines.push(`Summary: ${diagnostic.summary}`);
  if (diagnostic.error) lines.push(`Error: ${diagnostic.error}`);
  return lines.join("\n");
}

export function capNotificationText(content: string, max: number): string {
  if (content.length <= max) return content;
  return `${content.slice(0, Math.max(1, max - TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}