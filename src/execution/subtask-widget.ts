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
import { visibleLineWidth } from "../presentation-hints";
import {
  clipActivity,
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
  /** Immutable creation time. Fixed-row ordering keys on this, never on
   *  `updatedAt` (which every progress, command-receipt, and phase change
   *  bumps) — see the fixed-row ordering rule on `compareSubtaskRows`. */
  createdAt: string;
  /** Total runtime when the snapshot was taken (#228). */
  runtimeMs: number;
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
  /** The complete fixed-view lines for the current mode (empty when clearing),
   *  for hosts that take plain text and do their own clipping. */
  lines: string[];
  /** The same lines arranged for a terminal width: runtime and state are kept
   *  and the other segments are shortened or dropped to make room (#228). */
  fit(width: number): string[];
}

/** One line, or one that arranges itself for a width. */
type WidgetLine = string | ((width: number) => string);

/** Fixed lines, or lines arranged for each render width. */
export type SubtaskLiveViewLines = readonly string[] | ((width: number) => string[]);

/** The mounted live-view component the indicator updates in place. */
export interface SubtaskLiveView {
  render(width: number): string[];
  invalidate(): void;
  /** Replace the rendered lines without re-mounting the widget. */
  setLines(lines: SubtaskLiveViewLines): void;
  /** Called by the host when the widget is replaced or removed. */
  dispose(): void;
}

/**
 * Create the below-editor live-view component. `onDispose` lets the owning
 * indicator notice a host-side removal (Pi disposes the component whenever
 * its key is replaced or cleared) and re-mount on the next render.
 */
export function createSubtaskLiveView(
  lines: SubtaskLiveViewLines,
  onDispose?: () => void,
): SubtaskLiveView {
  let current = lines;
  const view: SubtaskLiveView = {
    render: (width) => {
      const room = Math.max(1, width);
      return (typeof current === "function" ? current(room) : current).map((line) => clipToWidth(line, room));
    },
    invalidate() {},
    setLines(next) {
      current = next;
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
 * widget stack on every progress update.
 */
export function renderSubtaskWidget(snapshot: SubtaskWidgetSnapshot, config: ReviewGateConfig): SubtaskWidgetRender {
  if (snapshot.expanded) return widgetRender("expanded", buildExpandedWidgetLines(snapshot, config));
  if (snapshot.tasks.length === 0 && !snapshot.conflictPaths) return widgetRender(undefined, []);
  return widgetRender("compact", [buildCompactWidgetLine(snapshot)]);
}

function widgetRender(mode: SubtaskWidgetMode | undefined, lines: WidgetLine[]): SubtaskWidgetRender {
  const fit = (width: number): string[] => lines.map((line) => typeof line === "string" ? line : line(width));
  return { ...(mode ? { mode } : {}), lines: fit(Infinity), fit };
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

function buildExpandedWidgetLines(snapshot: SubtaskWidgetSnapshot, config: ReviewGateConfig): WidgetLine[] {
  const liveCount = snapshot.tasks.length;
  const activeTasks = [...snapshot.tasks].sort(compareSubtaskRows);
  const shown = activeTasks.slice(0, SHORT_LINE_EXPANDED_LIMIT);
  const lines: WidgetLine[] = [
    `⟳ ${liveCount} active background subtask${liveCount === 1 ? "" : "s"} — expanded live view (/subtasks-view to collapse)`,
  ];
  if (snapshot.conflictPaths) lines.push(`CRITICAL conflict: ${snapshot.conflictPaths.join(", ")}`);
  if (shown.length === 0) lines.push("  No active background subtasks.");
  for (const task of shown) lines.push((width) => expandedRow(task, config, width));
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

/** Shortest title a crowded line keeps before something else has to give. */
const MIN_TITLE_WIDTH = 12;

/**
 * One expanded row (#228). Runtime and state lead, so the right edge can never
 * hide them. When the rest does not fit, the command receipt goes first, then
 * the reviewers, then the model's provider prefix, and then the title shortens.
 */
function expandedRow(task: SubtaskWidgetTaskSnapshot, config: ReviewGateConfig, width: number): string {
  const head = `  ${formatElapsed(task.runtimeMs)} · ${task.state} · ${task.kind} · `;
  const model = executorDisplayLabel(task, config, task.kind);
  const shortModel = ` · ${model.slice(model.lastIndexOf("/") + 1) || model}`;
  const reviewers = reviewSegment(task);
  const latestCommand = task.latestCommand ? ` · ${task.latestCommand.action} ${task.latestCommand.status}` : "";
  for (const tail of [` · ${model}${reviewers}${latestCommand}`, ` · ${model}${reviewers}`, ` · ${model}`, shortModel]) {
    const row = `${head}${task.title}${tail}`;
    if (visibleLineWidth(row) <= width) return row;
  }
  const titleRoom = width - visibleLineWidth(head) - visibleLineWidth(shortModel);
  return clipToWidth(`${head}${clipToWidth(task.title, Math.max(MIN_TITLE_WIDTH, titleRoom))}${shortModel}`, width);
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

function buildCompactWidgetLine(snapshot: SubtaskWidgetSnapshot): WidgetLine {
  const liveCount = snapshot.tasks.length;
  const head = `⟳ ${liveCount} background subtask${liveCount === 1 ? "" : "s"} — `;
  if (snapshot.conflictPaths) return `${head}CRITICAL conflict: ${snapshot.conflictPaths.join(", ")}`;
  const named = [...snapshot.tasks].sort(compareSubtaskRows).slice(0, SHORT_LINE_COMPACT_LIMIT);
  const stateLabel = (task: SubtaskWidgetTaskSnapshot, brief: boolean): string => task.state !== "queued" || brief
    ? task.state
    : task.queuedExecutorAssigned ? "queued: executor assigned/startup" : "queued: executor capacity wait";
  const line = (count: number, titleWidth: number, brief = false): string => head + [
    ...named.slice(0, count).map((task) =>
      `${clipToWidth(task.title, titleWidth)} (${stateLabel(task, brief)}, ${formatElapsed(task.runtimeMs)})`),
    ...(liveCount > count ? [`+${liveCount - count} more`] : []),
  ].join(", ");
  // #228: every task the line names keeps its state and runtime. Long titles
  // shorten first, then fewer tasks are named, then the reason a task is
  // queued goes. A terminal too narrow even for that gets the runtime first,
  // so the cut never reaches it.
  return (width) => {
    const complete = line(named.length, Infinity);
    if (visibleLineWidth(complete) <= width) return complete;
    for (const brief of [false, true]) {
      for (let count = named.length; count > 0; count -= 1) {
        if (visibleLineWidth(line(count, MIN_TITLE_WIDTH, brief)) > width) continue;
        return line(count, largestFitting(width, (candidate) => visibleLineWidth(line(count, candidate, brief)) <= width), brief);
      }
    }
    const first = named[0];
    return clipToWidth(first ? `⟳ ${liveCount} · ${formatElapsed(first.runtimeMs)} · ${first.state} · ${first.title}` : head, width);
  };
}

/** Cut a line to a number of terminal cells, marking the cut. */
function clipToWidth(value: string, width: number): string {
  if (visibleLineWidth(value) <= width) return value;
  const characters = [...value];
  const cut = (length: number): string => `${characters.slice(0, length).join("")}…`;
  return cut(largestFitting(characters.length, (length) => visibleLineWidth(cut(length)) <= width));
}

/** Largest value in [0, max] that satisfies a predicate true up to some point. */
function largestFitting(max: number, fits: (value: number) => boolean): number {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}
