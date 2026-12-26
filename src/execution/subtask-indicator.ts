/**
 * Subtask indicator presentation (finding 13/finding 15), extracted from the
 * background controller. The controller feeds live projections only; this
 * module owns the UI context, the expanded-view preference, and the exact
 * snapshot assembly → renderSubtaskWidget → setWidget sequencing with its
 * headless-safe error swallow. Reads of the controller-wide active-task
 * index, runtime assignment, conflict-gate paths, and recent activity happen
 * at render time — never captured.
 */
import type { ReviewGateConfig } from "../config";
import type { BackgroundExecutionGroup } from "./background-group-store";
import { isActiveTaskState, type BackgroundActivityEvent, type BackgroundTaskRecord, taskTiming } from "./task-state";
import {
  createSubtaskLiveView,
  renderSubtaskWidget,
  type SubtaskLiveView,
  type SubtaskWidgetMode,
} from "./subtask-widget";

const SUBTASK_WIDGET_KEY = "review-gate-subtasks";

/** How often the mounted view repaints its elapsed runtimes without any task
 *  event (#228); the same cadence as the background shell line. */
const RUNTIME_REPAINT_MS = 5_000;

/** The TUI handle Pi passes to the widget component factory. */
type WidgetTuiHandle = { requestRender?(force?: boolean): void };

/** Live read-only projections the renderer needs, read at each render. */
export interface SubtaskIndicatorSource {
  /** Live configuration (read at each render). */
  config(): ReviewGateConfig;
  /** The controller-wide active-task index (live entries, by reference). */
  activeTaskEntries(): Array<{ group: BackgroundExecutionGroup; task: BackgroundTaskRecord }>;
  /** Live runtime-assignment check for one task. */
  isRuntimeActive(taskId: string): boolean;
  /** Every active gate's paths flattened, or undefined when no gate is active. */
  conflictGatePaths(): string[] | undefined;
  /** Recent activity entries (bounded recency window, by reference). */
  recentActivity(): Array<{ taskId: string; title: string; event: BackgroundActivityEvent }>;
}

export class SubtaskIndicator {
  private uiContext: unknown;
  private expandedView: boolean;
  /**
   * The widget currently mounted under the subtask key, or undefined when it
   * is not mounted. Pi's setExtensionWidget removes and re-inserts the key
   * into the below-editor Map on every call, so re-setting the widget on
   * each update moves it to the end of the stack and swaps its vertical
   * position with the background shell widget as the two update alternately
   * (#1064). This mount-once state exists only in TUI mode: while mounted,
   * renders update the component's lines in place and request a re-render
   * through the TUI handle; setWidget is re-called only on a genuine
   * mount/unmount or mode change (expanded ↔ compact, or cleared when
   * nothing is active). Any non-TUI context drops this state and falls back
   * to the pre-#1064 per-render delivery below.
   */
  private mounted: { mode: SubtaskWidgetMode; view: SubtaskLiveView; tui: WidgetTuiHandle } | undefined;

  /** Runs only while a view is mounted with active tasks (#228). */
  private runtimeTimer: ReturnType<typeof setInterval> | undefined;

  constructor(source: SubtaskIndicatorSource, initialExpanded: boolean) {
    this.source = source;
    this.expandedView = initialExpanded;
  }

  private readonly source: SubtaskIndicatorSource;

  /** Current expanded-view preference. */
  get expanded(): boolean {
    return this.expandedView;
  }

  /** Adopt a UI context without rendering (toggle-expansion path). */
  useContext(ctx: unknown): void {
    this.uiContext = ctx;
  }

  /** Adopt a UI context and render immediately (setUiContext path). */
  setContext(ctx: unknown): void {
    this.uiContext = ctx;
    this.render();
  }

  /** Store a new expanded-view preference and render. */
  setExpanded(expanded: boolean): void {
    this.expandedView = expanded;
    this.render();
  }

  /**
   * Assemble the snapshot (active tasks, runtime assignment, conflict gate,
   * recent activity) and render it through the subtask-widget module.
   * Finding 15 (review pass 3): widget work reads the controller-wide
   * active-task index — bounded by the live population across all attached
   * groups — and never traverses settled history or detached groups.
   */
  render(): void {
    // Any path that does not leave live tasks mounted, including a throw, ends
    // with the runtime repaint stopped.
    let ticking = false;
    try {
      ticking = this.renderWidget() > 0 && this.mounted !== undefined;
    } finally {
      if (!ticking) this.stopRuntimeTimer();
      else if (!this.runtimeTimer) {
        this.runtimeTimer = setInterval(() => this.repaintRuntime(), RUNTIME_REPAINT_MS);
        this.runtimeTimer.unref?.();
      }
    }
  }

  private stopRuntimeTimer(): void {
    clearInterval(this.runtimeTimer);
    this.runtimeTimer = undefined;
  }

  /**
   * Repaint the mounted view. A view the host removed is left for the next
   * task event to re-mount, and a replaced session's context throws when read,
   * so neither may escape this timer callback.
   */
  private repaintRuntime(): void {
    if (!this.mounted) {
      this.stopRuntimeTimer();
      return;
    }
    try {
      this.render();
    } catch {
      // render() already stopped the timer.
    }
  }

  /** Render once; returns how many active tasks the snapshot held. */
  private renderWidget(): number {
    const ctx = this.uiContext;
    if (!isRecord(ctx) || !isRecord(ctx.ui) || typeof ctx.ui.setWidget !== "function") return 0;
    // Component mounting with in-place updates is TUI-only (#1064
    // follow-up): Pi's RPC-mode setWidget forwards only string arrays (or
    // undefined) and silently drops component factories, so a component-
    // mounted compact line vanishes from RPC clients. Every non-TUI context
    // (mode present and not "tui", or absent) therefore keeps the exact
    // pre-#1064 delivery: a string[] compact line re-set on every render,
    // cleared with undefined, and the expanded view re-set as a fresh
    // component factory on every render.
    const tuiMode = ctx.mode === "tui";
    if (!tuiMode && this.mounted) this.mounted = undefined;
    const tasks = this.source.activeTaskEntries()
      .filter(({ task }) => isActiveTaskState(task.state))
      .map(({ group, task }) => ({
        kind: group.kind,
        taskId: task.taskId,
        title: task.definition.title,
        state: task.state,
        updatedAt: task.updatedAt,
        createdAt: task.createdAt,
        runtimeMs: taskTiming(task).totalMs,
        executorEntryId: task.executorEntryId,
        executorSelection: task.executorSelection,
        executorModel: task.executorModel,
        // #1063: pass the durable review record through with its cycle-
        // scoping fields and the task's live generation; the widget owns the
        // one reviewer-segment display rule (current cycle + phase/state
        // consistency). Legacy records written before cycle scoping existed
        // carry no generation: the old #826 delivered-continue suppression
        // stays only as their fallback.
        reviewStatus: task.reviewStatus && (task.reviewStatus.generation !== undefined
          || !(group.kind === "execute"
            && task.commands.some(({ action, deliveredAt }) => action === "continue" && deliveredAt !== undefined)))
          ? { phase: task.reviewStatus.phase, reviewers: [...task.reviewStatus.reviewers], generation: task.reviewStatus.generation }
          : undefined,
        generation: task.generation,
        latestCommand: task.commands.at(-1)
          ? { action: task.commands.at(-1)!.action, status: task.commands.at(-1)!.status }
          : undefined,
        queuedExecutorAssigned: this.source.isRuntimeActive(task.taskId),
      }));
    try {
      const rendered = renderSubtaskWidget({
        expanded: this.expandedView,
        // #25 multi-target: the indicator flattens every active gate's paths;
        // per-target ownership stays in inspect and the persisted snapshot.
        conflictPaths: this.source.conflictGatePaths(),
        tasks,
        recent: this.source.recentActivity().map((entry) => ({ taskId: entry.taskId, title: entry.title, event: entry.event })),
      }, this.source.config());
      if (!tuiMode) {
        if (!rendered.mode) {
          ctx.ui.setWidget(SUBTASK_WIDGET_KEY, undefined, { placement: "belowEditor" });
        } else if (rendered.mode === "compact") {
          ctx.ui.setWidget(SUBTASK_WIDGET_KEY, rendered.lines, { placement: "belowEditor" });
        } else {
          ctx.ui.setWidget(SUBTASK_WIDGET_KEY, () => createSubtaskLiveView(rendered.fit), { placement: "belowEditor" });
        }
        return tasks.length;
      }
      if (this.mounted && this.mounted.mode === rendered.mode) {
        // Same mode: repaint the mounted component in place. The widget key
        // stays where it is in the below-editor stack.
        this.mounted.view.setLines(rendered.fit);
        this.mounted.tui.requestRender?.();
        return tasks.length;
      }
      if (!rendered.mode) {
        // Cleared: unmount (a remove without re-insert never moves the other
        // widgets, so clearing repeatedly is stack-neutral).
        ctx.ui.setWidget(SUBTASK_WIDGET_KEY, undefined, { placement: "belowEditor" });
        this.mounted = undefined;
        return tasks.length;
      }
      const mode = rendered.mode;
      let created: SubtaskLiveView | undefined;
      ctx.ui.setWidget(SUBTASK_WIDGET_KEY, (tui?: WidgetTuiHandle) => {
        created = createSubtaskLiveView(rendered.fit, () => {
          // The host replaced or removed the component: forget the mount so
          // the next render re-mounts. During our own re-mount the old
          // component is disposed before this factory runs, so the identity
          // check below never clears the fresh mount.
          if (this.mounted && this.mounted.view === created) this.mounted = undefined;
        });
        // The in-place path needs the TUI handle real Pi passes to the
        // factory to request re-renders. A headless/test host that invokes
        // the factory with no arguments keeps the previous behavior of
        // re-setting the widget on every render.
        // Only TUI contexts reach this factory: non-TUI hosts took the
        // string[]/per-render-factory fallback above, because Pi's RPC-mode
        // setWidget drops component factories (#1064 follow-up).
        this.mounted = tui ? { mode, view: created, tui } : undefined;
        return created;
      }, { placement: "belowEditor" });
      if (!created) this.mounted = undefined;
    } catch {
      // UI surfaces are optional in print/headless harnesses.
    }
    return tasks.length;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
