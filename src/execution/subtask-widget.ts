/**
 * Subtask widget view-model rendering (finding 13). The controller supplies
 * plain snapshots (task/handle data, executor assignment, recent activity) and
 * this module owns every widget rendering detail: expanded live-view lines,
 * the compact indicator line, executor display labels, and the below-editor
 * live-view component. Watch/event message formatting and delivery policy stay
 * in the controller (finding 14). No controller state, scheduling, or delivery
 * policy lives here.
 */
import { resolvedExternalAgent, resolvedWorkerResource, resolvedWorkerRoute, type ExecutorSelection, type ReviewGateConfig } from "../config";
import { formatElapsed } from "../background-shell/jobs";
import {
  clipActivity,
  taskRuntimeMs,
  type BackgroundActivityEvent,
  type BackgroundTaskKind,
  type BackgroundTaskState,
} from "./task-state";

const SHORT_LINE_EXPANDED_LIMIT = 16;
const SHORT_LINE_COMPACT_LIMIT = 3;

/**
 * The one executor label every surface shares: reported model, then recorded
 * selection, then the legacy entry id. Without a `config` only recorded
 * identity is used, so a legacy entry id is returned as recorded instead of
 * being resolved to whatever model it names in current settings (#821).
 */
export function executorDisplayLabel(
  task: { executorEntryId?: string; executorSelection?: ExecutorSelection; executorModel?: string },
  config: ReviewGateConfig | undefined,
  kind: BackgroundTaskKind = "execute",
): string {
  // The model reported by the actual invocation is immutable identity: it
  // tracks failovers, shows execution-level model overrides exactly as
  // executed, and can never be relabeled by later catalog or settings changes.
  if (task.executorModel) return task.executorModel;
  // A recorded selection is authoritative identity for the task even before
  // (or without) a reported model: a pi selection carries its own model, and
  // an external selection keeps the recorded catalog handle — the handle was
  // what actually served the task, while a current-config lookup could
  // resolve the same entry id to a model that never did.
  const selection = task.executorSelection;
  if (selection) {
    if (selection.source === "pi") return selection.model;
    return selection.id || "unknown";
  }
  // Legacy fallback only (tasks recorded before selections were durable): an
  // entry id resolved against current configuration.
  if (!task.executorEntryId) return "executor pending";
  if (!config) return task.executorEntryId;
  const entry = resolvedWorkerRoute(config, kind).find((candidate) => candidate.entryId === task.executorEntryId)
    ?? resolvedWorkerResource(config, task.executorEntryId);
  if (!entry) return task.executorEntryId;
  if (entry.selection.source === "pi") return entry.selection.model;
  const externalId = entry.selection.id;
  const agent = resolvedExternalAgent(config, externalId);
  return agent && "model" in agent && typeof agent.model === "string" && agent.model
    ? agent.model
    : externalId;
}

/** One active task as the widget needs it; the controller fills runtime knowledge. */
export interface SubtaskWidgetTaskSnapshot {
  kind: BackgroundTaskKind;
  taskId: string;
  title: string;
  state: BackgroundTaskState;
  updatedAt: string;
  /** Immutable creation time, and the start of the row's elapsed runtime
   *  (#228). Fixed-row ordering keys on this, never on
   *  `updatedAt` (which every progress, command-receipt, and phase change
   *  bumps) — see the fixed-row ordering rule on `compareSubtaskRows`. */
  createdAt: string;
  executorEntryId?: string;
  /** Authoritative selection of the executor actually serving this task. */
  executorSelection?: ExecutorSelection;
  /** Model reported by the actual adapter invocation that last served it. */
  executorModel?: string;
  reviewStatus?: { phase: string; reviewers: string[]; generation?: number };
  /** #1063: the task's live generation, used to scope the review segment. */
  generation?: number;
  latestCommand?: { action: string; status: string };
  /** Queued task whose executor was already assigned and is starting up. */
  queuedExecutorAssigned: boolean;
}

export interface SubtaskWidgetSnapshot {
  expanded: boolean;
  conflictPaths?: string[];
  /** Active tasks across all groups; the widget sorts and bounds them. */
  tasks: SubtaskWidgetTaskSnapshot[];
  /**
   * Newest activity events across all tasks. Each entry carries the stable id
   * of the task the event belongs to, so the owning-task display prefix can be
   * recognized (#229) without ever guessing from message text.
   */
  recent: Array<{ taskId: string; title: string; event: BackgroundActivityEvent }>;
}

export type SubtaskWidgetMode = "expanded" | "compact";

export interface SubtaskWidgetRender {
  /** Which fixed view this snapshot produces. `undefined` means the widget
   *  should be cleared (compact mode with nothing active and no conflict
   *  gate). A mode change is a genuine re-mount; same-mode updates are
   *  applied to the mounted component in place. */
  mode?: SubtaskWidgetMode;
  /** The fixed-view lines for the current mode (empty when clearing). */
  lines: string[];
}

/** The mounted live-view component the indicator updates in place. */
export interface SubtaskLiveView {
  render(width: number): string[];
  invalidate(): void;
  /** Replace the rendered lines without re-mounting the widget. */
  setLines(lines: readonly string[]): void;
  /** Called by the host when the widget is replaced or removed. */
  dispose(): void;
}

/**
 * Create the below-editor live-view component. `onDispose` lets the owning
 * indicator notice a host-side removal (Pi disposes the component whenever
 * its key is replaced or cleared) and re-mount on the next render.
 */
export function createSubtaskLiveView(
  lines: readonly string[],
  onDispose?: () => void,
): SubtaskLiveView {
  let current = [...lines];
  const view: SubtaskLiveView = {
    render: (width) => current.map((line) => clipWidgetLine(line, Math.max(1, width))),
    invalidate() {},
    setLines(next) {
      current = [...next];
    },
    dispose() {
      onDispose?.();
    },
  };
  return view;
}

/**
 * Render the below-editor subtask widget from a snapshot. Expanded mode always
 * produces lines (even with zero active tasks); compact mode produces a single
 * line, or no mode when nothing is active and no conflict gate exists. Both
 * modes mount as one live component that later renders update in place, so
 * neither the expanded rows nor the compact line re-enters Pi's below-editor
 * widget stack on every progress update. `now` is the instant the expanded
 * rows' elapsed runtimes are measured at (#228).
 */
export function renderSubtaskWidget(
  snapshot: SubtaskWidgetSnapshot,
  config: ReviewGateConfig,
  now = Date.now(),
): SubtaskWidgetRender {
  if (snapshot.expanded) {
    return { mode: "expanded", lines: buildExpandedWidgetLines(snapshot, config, now) };
  }
  if (snapshot.tasks.length === 0 && !snapshot.conflictPaths) {
    return { lines: [] };
  }
  return { mode: "compact", lines: [buildCompactWidgetLine(snapshot)] };
}

/**
 * The fixed-row ordering rule (#1064): active subtask rows are ordered by
 * ascending `createdAt` (oldest first), tie-broken by ascending `taskId`.
 * Neither key changes during a task's life — progress updates, command
 * receipts, and phase changes bump `updatedAt` only — so a redraw never
 * reorders surviving rows, and rows entering or leaving keep the relative
 * order of everything else. This ordering covers the fixed rows only; the
 * scrolling "Recent activity" feed below keeps its newest-first event order.
 */
function compareSubtaskRows(left: SubtaskWidgetTaskSnapshot, right: SubtaskWidgetTaskSnapshot): number {
  const byCreatedAt = left.createdAt.localeCompare(right.createdAt);
  return byCreatedAt !== 0 ? byCreatedAt : left.taskId.localeCompare(right.taskId);
}

function buildExpandedWidgetLines(snapshot: SubtaskWidgetSnapshot, config: ReviewGateConfig, now: number): string[] {
  const liveCount = snapshot.tasks.length;
  const activeTasks = [...snapshot.tasks].sort(compareSubtaskRows);
  const shown = activeTasks.slice(0, SHORT_LINE_EXPANDED_LIMIT);
  const lines = [
    `⟳ ${liveCount} active background subtask${liveCount === 1 ? "" : "s"} — expanded live view (/subtasks-view to collapse)`,
  ];
  if (snapshot.conflictPaths) lines.push(`CRITICAL conflict: ${snapshot.conflictPaths.join(", ")}`);
  if (shown.length === 0) lines.push("  No active background subtasks.");
  for (const task of shown) {
    const reviewers = reviewSegment(task);
    const latestCommand = task.latestCommand ? ` · ${task.latestCommand.action} ${task.latestCommand.status}` : "";
    lines.push(`  ${task.kind} · ${task.title} [${task.state}] · ${executorDisplayLabel(task, config, task.kind)} · runtime ${formatElapsed(taskRuntimeMs(task, now))}${reviewers}${latestCommand}`);
  }
  if (activeTasks.length > shown.length) lines.push(`  … ${activeTasks.length - shown.length} additional active task${activeTasks.length - shown.length === 1 ? "" : "s"} omitted`);
  const recent = snapshot.recent;
  lines.push("  Recent activity (10 newest events across all tasks):");
  if (recent.length === 0) lines.push("    no activity recorded yet");
  // #229 presentation only: the generated `<taskId>: ` activity prefix repeats
  // the task the line already names by title. The preference hides just that
  // leading prefix for the event's own task; the durable event text, the title,
  // the phase, and every other surface stay exactly as recorded.
  const showTaskIds = config.ui?.showSubtaskTaskIds === true;
  for (const { taskId, title, event } of recent) {
    const message = showTaskIds ? event.message : withoutOwningTaskIdPrefix(event.message, taskId);
    lines.push(`    ${title} · ${event.phase} · ${clipActivity(message)}`);
  }
  return lines;
}

/**
 * #1063: the live task states whose meaning matches each review phase. A
 * phase only describes the state it is produced in: `reviewing` state pairs
 * with the `reviewing`/`confirming` phases, `running` with `correcting` (the
 * reviewer's change request being worked on) or `confirming`, and the
 * post-review landing states with `accepted`. Any other pairing is stale
 * evidence — for example a retained `(reviewing)` phase while the executor
 * works again — and renders no reviewer segment.
 */
const REVIEW_SEGMENT_CONSISTENT_STATES: Record<string, readonly BackgroundTaskState[]> = {
  reviewing: ["reviewing"],
  correcting: ["running"],
  confirming: ["reviewing", "running"],
  accepted: ["accepted", "waiting_to_land", "landing"],
};

/**
 * The one reviewer-segment display rule (#1063), applied to every kind and
 * row. The segment shows only when the review record belongs to the task's
 * current generation — an earlier cycle's reviewers are never republished as
 * current, and a renewed review that emitted no labels honestly renders
 * `none` instead of invented names — and its phase is consistent with the
 * live task state. Records persisted before cycle scoping existed carry no
 * generation and skip only the generation check (the indicator already
 * applies their legacy fallback); the consistency check still guards them.
 * The command-receipt segment is separate and never evidence of who works.
 */
function reviewSegment(task: SubtaskWidgetTaskSnapshot): string {
  const status = task.reviewStatus;
  if (!status) return "";
  if (status.generation !== undefined && status.generation !== task.generation) return "";
  const consistent = REVIEW_SEGMENT_CONSISTENT_STATES[status.phase];
  if (!consistent || !consistent.includes(task.state)) return "";
  return ` · reviewers ${status.reviewers.join(", ") || "none"} (${status.phase})`;
}

/**
 * Drop only the generated owning-task activity prefix — the event's own task id
 * followed by `": "` at the very start of the message — for display. The match
 * is anchored to that exact id, so task-looking text elsewhere in real activity
 * content, including another task's id, is never stripped, and a message that
 * is nothing but the prefix keeps its text rather than rendering empty.
 */
function withoutOwningTaskIdPrefix(message: string, taskId: string): string {
  if (!taskId) return message;
  const prefix = `${taskId}: `;
  if (!message.startsWith(prefix)) return message;
  const rest = message.slice(prefix.length);
  return rest.trim() ? rest : message;
}

function buildCompactWidgetLine(snapshot: SubtaskWidgetSnapshot): string {
  const liveCount = snapshot.tasks.length;
  const ordered = [...snapshot.tasks].sort(compareSubtaskRows);
  const detail = snapshot.conflictPaths
    ? `CRITICAL conflict: ${snapshot.conflictPaths.join(", ")}`
    : [
        ...ordered.slice(0, SHORT_LINE_COMPACT_LIMIT).map((task) => `${task.title} (${task.state === "queued"
          ? task.queuedExecutorAssigned ? "queued: executor assigned/startup" : "queued: executor capacity wait"
          : task.state})`),
        ...(snapshot.tasks.length > SHORT_LINE_COMPACT_LIMIT ? [`+${snapshot.tasks.length - SHORT_LINE_COMPACT_LIMIT} more`] : []),
      ].join(", ");
  return `⟳ ${liveCount} background subtask${liveCount === 1 ? "" : "s"} — ${detail}`;
}

function clipWidgetLine(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, Math.max(1, width - 1))}…`;
}
