/**
 * #228 — elapsed runtime on the expanded live row and in completion
 * notifications. One total serves both: it starts when the task first appears,
 * runs through every worker turn and review, and stops when the task leaves
 * the live view.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { finishInPlaceTask } from "../src/execution/inplace-task-lifecycle";
import { SubtaskIndicator } from "../src/execution/subtask-indicator";
import { formatExecutionEvent, formatResearchCompletion } from "../src/execution/subtask-notifications";
import { renderSubtaskWidget, type SubtaskWidgetTaskSnapshot } from "../src/execution/subtask-widget";
import {
  isActiveTaskState,
  newTask,
  normalizeTaskHistory,
  taskRuntimeMs,
  transitionTaskState,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
  type BackgroundTaskState,
} from "../src/execution/task-state";
import { transitionEventSnapshot } from "../src/execution/task-lifecycle-helpers";
import { renderSubtaskEventCollapsed } from "../src/message-expansion";

const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
const START = Date.parse("2024-01-01T00:00:00.000Z");
const at = (seconds: number): string => new Date(START + seconds * 1000).toISOString();
const seconds = (value: number): number => START + value * 1000;

function taskAt(title: string, transitions: Array<[BackgroundTaskState, number]> = []): BackgroundTaskRecord {
  const task = newTask({ title, instructions: "i", acceptanceCriteria: ["a"] });
  task.createdAt = task.updatedAt = at(0);
  task.stateHistory = [{ sequence: 1, state: "queued", at: at(0), generation: 0 }];
  task.timingAccumulator = undefined;
  for (const [state, when] of transitions) transitionTaskState(task, state, at(when));
  return task;
}

function groupOf(kind: BackgroundTaskKind, ...tasks: BackgroundTaskRecord[]): BackgroundExecutionGroup {
  return { executionId: "exec-1", kind, revision: 1, cwd: "workspace", createdAt: at(0), updatedAt: at(0), tasks } as unknown as BackgroundExecutionGroup;
}

function row(overrides: Partial<SubtaskWidgetTaskSnapshot>, now: number): string[] {
  return renderSubtaskWidget({
    expanded: true,
    tasks: [{
      kind: "execute",
      taskId: "task-1",
      title: "Diagnose hang",
      state: "running",
      createdAt: at(0),
      updatedAt: at(0),
      executorModel: "provider/model",
      queuedExecutorAssigned: false,
      ...overrides,
    }],
    recent: [{ taskId: "task-1", title: "Diagnose hang", event: { sequence: 1, at: at(1), phase: "working", message: "model turn completed" } }],
  }, config, now).lines;
}

// ── The shared total ─────────────────────────────────────────────────────────

test("runtime counts from first appearance through every worker turn and review", () => {
  const task = taskAt("Turns");
  assert.equal(taskRuntimeMs(task, seconds(5)), 5_000, "queued time counts: the row is already visible");
  let when = 10;
  for (const state of ["capturing", "running", "reviewing", "running", "reviewing", "accepted", "waiting_to_land", "landing"] as const) {
    transitionTaskState(task, state, at(when));
    assert.equal(taskRuntimeMs(task, seconds(when + 3)), (when + 3) * 1000, state);
    when += 10;
  }
  transitionTaskState(task, "landed", at(when));
  assert.equal(taskRuntimeMs(task, seconds(when + 9_999)), when * 1000, "the total is final once the row is gone");
});

test("runtime stops when the row disappears, not when a conflict is cleared later", () => {
  const task = taskAt("Conflict", [["running", 10], ["landing", 50], ["conflicted", 60]]);
  assert.equal(taskRuntimeMs(task, seconds(500)), 60_000);
  transitionTaskState(task, "landed", at(1_000));
  assert.equal(taskRuntimeMs(task, seconds(2_000)), 60_000);
});

test("runtime falls back to recorded end times and never renders an invalid duration", () => {
  const legacy = { createdAt: at(0), updatedAt: at(42), state: "landed" as const };
  assert.equal(taskRuntimeMs(legacy, seconds(900)), 42_000);
  assert.equal(taskRuntimeMs({ ...legacy, createdAt: "not a date" }, seconds(900)), 0);
  assert.equal(taskRuntimeMs({ ...legacy, state: "running" }, seconds(-5)), 0, "a clock step backwards");
});

test("a restored record without state history keeps its recorded end time", () => {
  const task = taskAt("Restored", [["landed", 42]]);
  task.stateHistory = undefined;
  task.timingAccumulator = undefined;
  normalizeTaskHistory(task);
  assert.equal(taskRuntimeMs(task, seconds(900)), 42_000);
  // A recorded settlement time wins over a later bookkeeping update.
  task.timingAccumulator!.terminalAt = at(30);
  assert.equal(taskRuntimeMs(task, seconds(900)), 30_000);
});

// ── Expanded live row ────────────────────────────────────────────────────────

test("expanded row adds runtime after the model and leaves every other field and activity line alone", () => {
  const lines = row({
    state: "reviewing",
    reviewStatus: { phase: "reviewing", reviewers: ["reviewer-a"] },
    latestCommand: { action: "steer", status: "queued" },
  }, seconds(754));
  assert.deepEqual(lines, [
    "⟳ 1 active background subtask — expanded live view (/subtasks-view to collapse)",
    "  execute · Diagnose hang [reviewing] · provider/model · runtime 12m34s · reviewers reviewer-a (reviewing) · steer queued",
    "  Recent activity (10 newest events across all tasks):",
    "    Diagnose hang · working · model turn completed",
  ]);
});

test("expanded row uses the ShellStart duration format for every worker kind", () => {
  for (const kind of ["execute", "research", "inplace"] as const) {
    for (const [elapsed, text] of [[0, "0s"], [59, "59s"], [60, "1m00s"], [3_725, "1h02m"]] as const) {
      assert.equal(row({ kind }, seconds(elapsed))[1], `  ${kind} · Diagnose hang [running] · provider/model · runtime ${text}`);
    }
  }
});

test("compact line carries no runtime", () => {
  const { lines } = renderSubtaskWidget({
    expanded: false,
    tasks: [{ kind: "execute", taskId: "task-1", title: "One", state: "running", createdAt: at(0), updatedAt: at(0), queuedExecutorAssigned: false }],
    recent: [],
  }, config, seconds(754));
  assert.deepEqual(lines, ["⟳ 1 background subtask — One (running)"]);
});

// ── Repainting without task events ───────────────────────────────────────────

/** A TUI host whose mounted component is read back after each tick. */
function liveView(t: TestContext, options: { expanded?: boolean; mode?: string } = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: START });
  const task = taskAt("Live", [["running", 0]]);
  const state = { mounts: 0, repaints: 0, reads: 0, stale: false };
  let view: { render(width: number): string[]; dispose(): void } | undefined;
  const ui = {
    setWidget(_key: string, content: unknown) {
      view?.dispose();
      view = undefined;
      state.mounts += 1;
      if (typeof content === "function") view = content({ requestRender: () => { state.repaints += 1; } });
    },
  };
  const indicator = new SubtaskIndicator({
    config: () => config,
    activeTaskEntries: () => {
      state.reads += 1;
      return isActiveTaskState(task.state) ? [{ group: groupOf("execute", task), task }] : [];
    },
    isRuntimeActive: () => true,
    conflictGatePaths: () => undefined,
    recentActivity: () => [],
  }, options.expanded ?? true);
  indicator.setContext({
    mode: options.mode ?? "tui",
    get ui() {
      if (state.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
      return ui;
    },
  });
  t.after(() => {
    state.stale = false;
    indicator.setContext(undefined);
  });
  return { task, state, indicator, dispose: () => view?.dispose(), row: () => view?.render(200)[1] };
}

test("mounted expanded row advances with no task event and never re-mounts", (t) => {
  const { task, state, row: line } = liveView(t);
  assert.match(line()!, / · runtime 0s$/);
  t.mock.timers.tick(5_000);
  assert.match(line()!, / · runtime 5s$/);
  transitionTaskState(task, "reviewing");
  t.mock.timers.tick(60_000);
  assert.match(line()!, /\[reviewing\] .* · runtime 1m05s$/);
  assert.equal(state.mounts, 1);
  assert.equal(state.repaints, 13);
});

test("repainting stops when the last task leaves and resumes for the next one", (t) => {
  const { task, state, indicator, row: line } = liveView(t);
  transitionTaskState(task, "landed");
  indicator.render();
  const settled = state.reads;
  t.mock.timers.tick(60_000);
  assert.equal(state.reads, settled, "an idle panel does no periodic work");
  transitionTaskState(task, "queued");
  indicator.render();
  t.mock.timers.tick(5_000);
  assert.match(line()!, / · runtime 1m05s$/, "a continued task keeps counting from its first appearance");
});

test("collapsing the panel stops the repaint", (t) => {
  const { state, indicator } = liveView(t);
  indicator.setExpanded(false);
  const collapsed = state.reads;
  t.mock.timers.tick(60_000);
  assert.equal(state.reads, collapsed);
});

test("a view the host removed is not re-mounted by the repaint", (t) => {
  const { state, dispose } = liveView(t);
  dispose();
  t.mock.timers.tick(60_000);
  assert.equal(state.mounts, 1);
  assert.equal(state.reads, 1);
});

test("a replaced session's context cannot throw out of the repaint", (t) => {
  const { state } = liveView(t);
  state.stale = true;
  assert.doesNotThrow(() => t.mock.timers.tick(5_000));
  state.stale = false;
  t.mock.timers.tick(60_000);
  assert.equal(state.reads, 1, "the repaint stopped instead of retrying");
});

test("hosts without an in-place view are never re-set by the repaint", (t) => {
  const { state } = liveView(t, { mode: "rpc" });
  t.mock.timers.tick(60_000);
  assert.equal(state.mounts, 1);
});

// ── Completion notification ──────────────────────────────────────────────────

test("completion notification reports the live row's final total for every worker kind", () => {
  for (const [kind, success] of [["execute", "landed"], ["research", "reported"], ["inplace", "reported"]] as const) {
    const task = taskAt("Finish", [["running", 10], ["reviewing", 300], ["running", 400], [success, 754]]);
    const lines = formatExecutionEvent(groupOf(kind, task), task, "completion", "Done.").split("\n");
    assert.deepEqual(lines.slice(0, 4), ["Done.", "", `Task: ${task.taskId} · Finish · ${success}`, "Runtime: 12m34s"], kind);
    assert.ok(lines.some((line) => line.includes("COMPLETE: 1/1")), kind);
  }
});

test("a completion total is fixed when the task settles, even if the task continues before delivery", () => {
  const task = taskAt("Continued", [["running", 10], ["landed", 60]]);
  const snapshot = transitionEventSnapshot(groupOf("execute", task), task);
  transitionTaskState(task, "queued", at(100));
  transitionTaskState(task, "failed", at(500));
  assert.match(formatExecutionEvent(snapshot.group, snapshot.task, "completion", "Done."), /^Runtime: 1m00s$/m);
});

test("a completion formatted from a task already continued reports the settled total", () => {
  const task = taskAt("Cleared", [["running", 10], ["conflicted", 60], ["landed", 200], ["queued", 240]]);
  assert.match(formatExecutionEvent(groupOf("execute", task), task, "completion", "Done."), /^Runtime: 1m00s$/m);
});

test("in-place completion delivers the state captured when it settled, and a failure still reads the live task", async () => {
  for (const undelivered of [[], ["steer-1"]]) {
    const task = taskAt("In place", [["running", 10]]);
    const group = groupOf("inplace", task);
    const wakes: string[] = [];
    let settledRuntime = -1;
    const deps = {
      persistence: {
        // The task moves on while its completion is still being saved.
        save: async () => {
          settledRuntime = taskRuntimeMs(task);
          transitionTaskState(task, "queued", new Date(Date.now() + 60_000).toISOString());
          transitionTaskState(task, "failed", new Date(Date.now() + 3_600_000).toISOString());
          return { revision: 2, updatedAt: at(1), peakConcurrency: 1, integritySha256: "" };
        },
        publishAssociations: async () => {},
      },
      steering: { failUndelivered: () => undelivered },
      live: { runtime: () => undefined },
      indicator: { update: () => {} },
      wake: {
        wake: async (_task: unknown, kind: string, content: string, snapshot?: ReturnType<typeof transitionEventSnapshot>) => {
          if (undelivered.length > 0) {
            assert.equal(kind, "failure");
            assert.equal(snapshot, undefined);
            return;
          }
          assert.equal(kind, "completion");
          assert.ok(snapshot, "delivery must not depend on the live task");
          assert.equal(taskRuntimeMs(snapshot.task), settledRuntime);
          wakes.push(formatExecutionEvent(snapshot.group, snapshot.task, "completion", content));
        },
      },
    } as unknown as Parameters<typeof finishInPlaceTask>[4];
    const result = {
      status: "no_changes", taskId: task.taskId, workspaceRoot: "workspace", summary: "Nothing to do.",
      changedSinceLaunch: [], reviewCycles: [], incidents: [], attempts: 1,
    } as unknown as Parameters<typeof finishInPlaceTask>[2];
    await finishInPlaceTask(group, task, result, "artifacts", deps);
    assert.equal(wakes.length, undelivered.length > 0 ? 0 : 1);
    if (undelivered.length > 0) continue;
    assert.match(wakes[0]!, /\nTask: \S+ · In place · reported\nRuntime: \S+\n/);
  }
});

test("only the completion notification carries runtime", () => {
  const task = taskAt("Other", [["running", 10]]);
  for (const kind of ["state", "attention", "failure"] as const) {
    assert.doesNotMatch(formatExecutionEvent(groupOf("execute", task), task, kind, "Notice."), /runtime/i, kind);
  }
});

test("collapsed completion card shows the runtime and ignores one quoted in a report", () => {
  const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };
  const task = taskAt("Study", [["running", 10], ["reported", 754]]);
  const report = formatResearchCompletion(task.taskId, `Task: other · Quoted · landed\nRuntime: 9h59m`, "report.md");
  const content = formatExecutionEvent(groupOf("research", task), task, "completion", report);
  const card = (text: string): string => renderSubtaskEventCollapsed(
    { content: text, details: { executionId: "exec-1", taskId: task.taskId, state: "reported" } }, {}, theme,
  ).render(200).join("\n");
  assert.match(card(content), /Study · REPORTED · 1\/1 · runtime 12m34s/);
  assert.doesNotMatch(card(content), /9h59m/);
  // Notifications recorded before this change have no producer runtime line.
  assert.doesNotMatch(card(content.replace("\nRuntime: 12m34s", "")), /runtime/i);
});
