/**
 * #228 — one runtime for a subtask on every surface: the time it was active,
 * queued time included, and never the time it was stopped or the application
 * was closed. It leads each live row, follows each task the collapsed line
 * names, and is reported by whatever says that the task left the live view.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { formatUserInterruptSettlementFeedback, type InterruptSettlement } from "../src/execution/interrupt-feedback";
import { SubtaskIndicator } from "../src/execution/subtask-indicator";
import {
  buildWakeFailureDiagnostic,
  formatExecutionEvent,
  formatResearchCompletion,
  formatWakeFailureDiagnostic,
  formatWakeFailurePreamble,
} from "../src/execution/subtask-notifications";
import { renderSubtaskResultCollapsed } from "../src/execution/subtask-result-collapsed";
import { renderSubtaskResultExpanded } from "../src/execution/subtask-result-expanded";
import { createSubtaskLiveView, renderSubtaskWidget, type SubtaskWidgetTaskSnapshot } from "../src/execution/subtask-widget";
import {
  isActiveTaskState,
  newTask,
  taskTiming,
  transitionTaskState,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
  type BackgroundTaskState,
} from "../src/execution/task-state";
import { TaskEventPublication, type EventSnapshot } from "../src/execution/task-event-publication";
import { renderSubtaskEventCollapsed } from "../src/message-expansion";
import { visibleLineWidth } from "../src/presentation-hints";
import { createState } from "../src/state";
import { boundedScalingConfig, controllerInternals, initGitRepo } from "./helpers/background-controller-fixtures";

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

function snapshotTask(overrides: Partial<SubtaskWidgetTaskSnapshot> = {}): SubtaskWidgetTaskSnapshot {
  return {
    kind: "execute",
    taskId: "task-1",
    title: "Diagnose hang",
    state: "running",
    createdAt: at(0),
    updatedAt: at(0),
    runtimeMs: 754_000,
    executorModel: "provider/model",
    queuedExecutorAssigned: false,
    ...overrides,
  };
}

/** The mounted view's lines at one terminal width. */
function viewAt(width: number, expanded: boolean, ...tasks: SubtaskWidgetTaskSnapshot[]): string[] {
  return createSubtaskLiveView(renderSubtaskWidget({ expanded, tasks, recent: [] }, config).fit).render(width);
}

const runtimeMs = (task: BackgroundTaskRecord, now: number): number => taskTiming(task, now).totalMs;

// ── The shared total ─────────────────────────────────────────────────────────

test("runtime counts queued time and every worker turn and review", () => {
  const task = taskAt("Turns");
  assert.equal(runtimeMs(task, seconds(5)), 5_000, "queued time counts: the row is already visible");
  let when = 10;
  for (const state of ["capturing", "running", "reviewing", "running", "reviewing", "accepted", "waiting_to_land", "landing"] as const) {
    transitionTaskState(task, state, at(when));
    assert.equal(runtimeMs(task, seconds(when + 3)), (when + 3) * 1000, state);
    when += 10;
  }
  transitionTaskState(task, "landed", at(when));
  assert.equal(runtimeMs(task, seconds(when + 9_999)), when * 1000, "the total is final once the row is gone");
});

test("a continued task does not count the time it was stopped", () => {
  const task = taskAt("Continue", [["running", 0], ["paused_recoverable", 600]]);
  assert.equal(runtimeMs(task, seconds(4_200)), 600_000, "stopped time never counts");
  transitionTaskState(task, "queued", at(4_200));
  transitionTaskState(task, "running", at(4_260));
  assert.equal(runtimeMs(task, seconds(4_500)), 900_000, "ten minutes, an hour stopped, then five more minutes");
  transitionTaskState(task, "landed", at(4_500));
  assert.equal(runtimeMs(task, seconds(9_999)), 900_000);
});

test("clearing a conflict adds nothing", () => {
  const task = taskAt("Conflict", [["running", 10], ["landing", 50], ["conflicted", 60]]);
  transitionTaskState(task, "landed", at(1_000));
  assert.equal(runtimeMs(task, seconds(2_000)), 60_000);
});

test("the time the application was closed does not count after an unclean exit", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-review-runtime-restore-"));
  const controllers: BackgroundExecutionController[] = [];
  let groupRoot: string | undefined;
  try {
    await initGitRepo(workspace);
    t.mock.timers.enable({ apis: ["Date"], now: START });
    const controller = (): BackgroundExecutionController => {
      const created = new BackgroundExecutionController({ pi: {}, config: boundedScalingConfig(), state: createState(), cwd: () => workspace });
      controllers.push(created);
      return created;
    };
    const first = controller();
    await first.restore({ waveRoots: [], bundles: [], groupRoots: [] });
    const started = await first.start([{ title: "Closed", instructions: "i", acceptanceCriteria: ["a"] }]);
    groupRoot = started.root;
    t.mock.timers.setTime(seconds(60));
    const internals = controllerInternals(first);
    await internals.save(internals.groups.get(started.executionId)!);
    const associations = first.associations();
    await first.detach();

    t.mock.timers.setTime(seconds(3_660));
    const second = controller();
    await second.restore(associations);
    const total = (): number => second.inspect(started.executionId).tasks[0]!.timing.totalMs;
    assert.equal(second.inspect(started.executionId).tasks[0]!.state, "queued");
    assert.equal(total(), 60_000, "the closed hour is not runtime");
    t.mock.timers.setTime(seconds(3_665));
    assert.equal(total(), 65_000, "and the clock runs on from the restore");
  } finally {
    for (const created of controllers) await created.detach().catch(() => undefined);
    if (groupRoot) await rm(groupRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

// ── Expanded live row ────────────────────────────────────────────────────────

test("expanded row leads with runtime and state and keeps every other field and activity line", () => {
  const { lines } = renderSubtaskWidget({
    expanded: true,
    tasks: [snapshotTask({
      state: "reviewing",
      reviewStatus: { phase: "reviewing", reviewers: ["reviewer-a"] },
      latestCommand: { action: "steer", status: "queued" },
    })],
    recent: [{ taskId: "task-1", title: "Diagnose hang", event: { sequence: 1, at: at(1), phase: "working", message: "model turn completed" } }],
  }, config);
  assert.deepEqual(lines, [
    "⟳ 1 active background subtask — expanded live view (/subtasks-view to collapse)",
    "  12m34s · reviewing · execute · Diagnose hang · provider/model · reviewers reviewer-a (reviewing) · steer queued",
    "  Recent activity (10 newest events across all tasks):",
    "    Diagnose hang · working · model turn completed",
  ]);
});

test("expanded row uses the ShellStart duration format for every worker kind", () => {
  for (const kind of ["execute", "research", "inplace"] as const) {
    for (const [elapsed, text] of [[0, "0s"], [59, "59s"], [60, "1m00s"], [3_725, "1h02m"]] as const) {
      assert.equal(viewAt(200, true, snapshotTask({ kind, runtimeMs: elapsed * 1000 }))[1], `  ${text} · running · ${kind} · Diagnose hang · provider/model`);
    }
  }
});

test("a narrow expanded row gives up the command, the reviewers, the provider, and then title length", () => {
  const task = snapshotTask({
    state: "reviewing",
    title: "Preserve completion receipts during delivery",
    reviewStatus: { phase: "reviewing", reviewers: ["reviewer-a"] },
    latestCommand: { action: "steer", status: "queued" },
  });
  const start = "  12m34s · reviewing · execute · Preserve completion receipts during delivery";
  const seen: string[] = [];
  for (let width = 160; width >= 2; width -= 1) {
    const line = viewAt(width, true, task)[1]!;
    assert.ok(visibleLineWidth(line) <= width, `${width}: ${line}`);
    if (width >= 24) assert.ok(line.startsWith("  12m34s · reviewing"), `${width}: ${line}`);
    if (seen.at(-1) !== line) seen.push(line);
  }
  assert.deepEqual(seen.slice(0, 4), [
    `${start} · provider/model · reviewers reviewer-a (reviewing) · steer queued`,
    `${start} · provider/model · reviewers reviewer-a (reviewing)`,
    `${start} · provider/model`,
    `${start} · model`,
  ]);
  assert.match(seen[4]!, /^  12m34s · reviewing · execute · Preserve completion receipts.*… · model$/);
});

test("wide characters never push a row past the terminal edge", () => {
  const title = "\u754c".repeat(80);
  for (const expanded of [true, false]) {
    for (const width of [40, 80, 81]) {
      for (const line of viewAt(width, expanded, snapshotTask({ title }))) assert.ok(visibleLineWidth(line) <= width, `${width}: ${line}`);
    }
  }
});

// ── Collapsed line ───────────────────────────────────────────────────────────

test("collapsed line gives each named task its runtime", () => {
  const { lines } = renderSubtaskWidget({
    expanded: false,
    tasks: [
      snapshotTask({ taskId: "task-1", title: "One" }),
      snapshotTask({ taskId: "task-2", title: "Two", state: "queued", runtimeMs: 5_000 }),
    ],
    recent: [],
  }, config);
  assert.deepEqual(lines, ["⟳ 2 background subtasks — One (running, 12m34s), Two (queued: executor capacity wait, 5s)"]);
});

test("a narrow collapsed line shortens titles and then names fewer tasks, never hiding a runtime", () => {
  const tasks = ["Preserve completion receipts", "Diagnose the full-suite hang", "Audit search exclusions"]
    .map((title, index) => snapshotTask({ taskId: `task-${index}`, title }));
  for (let width = 200; width >= 70; width -= 1) {
    const line = viewAt(width, false, ...tasks)[0]!;
    assert.ok(visibleLineWidth(line) <= width, `${width}: ${line}`);
    const named = line.match(/\(running, 12m34s\)/g)?.length ?? 0;
    assert.ok(named >= 1, `${width}: ${line}`);
    assert.equal(line.includes(`+${3 - named} more`), named < 3, `${width}: ${line}`);
  }
  assert.match(viewAt(130, false, ...tasks)[0]!, /… \(running, 12m34s\), .*… \(running, 12m34s\), .*… \(running, 12m34s\)$/);
});

test("a queued or landing task keeps its runtime on a narrow collapsed line", () => {
  const states: Partial<SubtaskWidgetTaskSnapshot>[] = [
    { state: "queued" },
    { state: "queued", queuedExecutorAssigned: true },
    { state: "waiting_to_land" },
  ];
  for (const state of states) {
    for (const count of [1, 3]) {
      const tasks = Array.from({ length: count }, (_, index) =>
        snapshotTask({ ...state, taskId: `task-${index}`, title: "Preserve completion receipts" }));
      for (let width = 200; width >= 30; width -= 1) {
        const line = viewAt(width, false, ...tasks)[0]!;
        assert.ok(visibleLineWidth(line) <= width, `${width}: ${line}`);
        assert.match(line, /\b12m34s\b/, `${width}: ${line}`);
      }
    }
  }
  const waiting = snapshotTask({ state: "queued", title: "Preserve completion receipts" });
  assert.match(viewAt(100, false, waiting)[0]!, /\(queued: executor capacity wait, 12m34s\)$/);
  assert.match(viewAt(70, false, waiting)[0]!, /\(queued, 12m34s\)$/, "the reason goes before the runtime does");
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
  return { task, state, indicator, dispose: () => view?.dispose(), row: () => view?.render(200).find((line) => line.includes("Live")) };
}

test("mounted expanded row advances with no task event and never re-mounts", (t) => {
  const { task, state, row: line } = liveView(t);
  assert.match(line()!, /^  0s · running · /);
  t.mock.timers.tick(5_000);
  assert.match(line()!, /^  5s · running · /);
  transitionTaskState(task, "reviewing");
  t.mock.timers.tick(60_000);
  assert.match(line()!, /^  1m05s · reviewing · /);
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
  assert.match(line()!, /^  5s · queued · /, "the idle minute is not runtime");
});

test("the collapsed line advances in place too", (t) => {
  const { state, indicator, row: line } = liveView(t, { expanded: false });
  assert.match(line()!, /Live \(running, 0s\)$/);
  t.mock.timers.tick(65_000);
  assert.match(line()!, /Live \(running, 1m05s\)$/);
  assert.equal(state.mounts, 1);
  indicator.setExpanded(true);
  assert.match(line()!, /^  1m05s · running · /, "expanding shows the same runtime");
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

// ── Whatever reports that the row went away ──────────────────────────────────

test("completion notification reports the live row's final total for every worker kind", () => {
  for (const [kind, success] of [["execute", "landed"], ["research", "reported"], ["inplace", "reported"]] as const) {
    const task = taskAt("Finish", [["running", 10], ["reviewing", 300], ["running", 400], [success, 754]]);
    const lines = formatExecutionEvent(groupOf(kind, task), task, "completion", "Done.").split("\n");
    assert.deepEqual(lines.slice(0, 4), ["Done.", "", `Task: ${task.taskId} · Finish · ${success}`, "Runtime: 12m34s"], kind);
    assert.ok(lines.some((line) => line.includes("COMPLETE: 1/1")), kind);
  }
});

test("a waiting completion keeps its total when the task continues before delivery", async () => {
  const task = taskAt("Continued", [["running", 10], ["landed", 60]]);
  let written!: () => void;
  const writing = new Promise<void>((resolve) => { written = resolve; });
  const delivered: Array<EventSnapshot | undefined> = [];
  const landing = new TaskEventPublication({
    save: async () => { await writing; return { revision: 2, updatedAt: at(60), peakConcurrency: 1, integritySha256: "" }; },
    publishAssociations: async () => undefined,
    wake: async (_task, _kind, _content, event) => { delivered.push(event); },
    notify: () => undefined,
    activity: { add: () => undefined },
    bookkeeping: { tolerate: async (_task, _step, run) => { await run(); } },
    indicator: { update: () => undefined },
  }).landed(groupOf("execute", task), task, { kind: "completion", content: "Done." });
  transitionTaskState(task, "queued", at(100));
  transitionTaskState(task, "failed", at(500));
  written();
  await landing;
  const [event] = delivered;
  assert.ok(event);
  assert.match(formatExecutionEvent(event.group, event.task, "completion", "Done."), /^Runtime: 1m00s$/m);
});

/** A failure notice exactly as the wake path delivers it. */
function failureNotice(task: BackgroundTaskRecord) {
  const diagnostic = buildWakeFailureDiagnostic({ group: groupOf("execute", task), task, content: "It stopped." });
  const text = `${formatWakeFailurePreamble(diagnostic)}\n\nFailure recovery diagnostic (curated and bounded; use SubtasksInspect for the full current snapshot):\n${formatWakeFailureDiagnostic(diagnostic)}`;
  return { diagnostic, text };
}

const plainTheme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };

test("failed, conflicted, paused, and landed-with-a-problem notices report the final runtime", () => {
  for (const state of ["failed", "conflicted", "paused_recoverable", "landed"] as const) {
    const task = taskAt("Stopped", [["running", 10], [state, 754]]);
    const { diagnostic, text } = failureNotice(task);
    assert.match(text, /^Runtime: 12m34s$/m, state);
    const details = { executionId: "exec-1", taskId: task.taskId, state };
    // The card reads it from the structured details, or from the text alone.
    for (const message of [{ content: text, details: { ...details, diagnostic } }, { content: text, details }]) {
      const card = renderSubtaskEventCollapsed(message, {}, plainTheme).render(300).join("\n");
      assert.match(card, /^\[subtask\] Stopped · .* · runtime 12m34s$/m, state);
      assert.match(card, /^Recovery: /m, "the recovery steps stay on the card");
    }
  }
});

test("a notice about a task that is still in the live view reports no final runtime", () => {
  const task = taskAt("Other", [["running", 10]]);
  assert.doesNotMatch(failureNotice(task).text, /runtime/i);
  for (const kind of ["state", "attention", "failure"] as const) {
    assert.doesNotMatch(formatExecutionEvent(groupOf("execute", task), task, kind, "Notice."), /runtime/i, kind);
  }
});

test("a user interrupt's settlement note reports the final runtime once the task stopped", () => {
  const settlement = (state: BackgroundTaskState): InterruptSettlement => ({
    executionId: "exec-1", kind: "execute", taskId: "task-1", title: "Stop me", mode: "interrupt_as_failure", actor: "user",
    stop: "acknowledged", stopDetail: "acknowledged.", merge: "not_requested", evidence: [], state, runtimeMs: 754_000,
  });
  assert.match(formatUserInterruptSettlementFeedback(settlement("interrupted")).content, /^Runtime: 12m34s$/m);
  assert.doesNotMatch(formatUserInterruptSettlementFeedback(settlement("running")).content, /runtime/i);
});

test("collapsed completion card shows the runtime and ignores one quoted in a report", () => {
  const task = taskAt("Study", [["running", 10], ["reported", 754]]);
  const report = formatResearchCompletion(task.taskId, `Task: other · Quoted · landed\nRuntime: 9h59m`, "report.md");
  const content = formatExecutionEvent(groupOf("research", task), task, "completion", report);
  const card = (text: string): string => renderSubtaskEventCollapsed(
    { content: text, details: { executionId: "exec-1", taskId: task.taskId, state: "reported" } }, {}, plainTheme,
  ).render(200).join("\n");
  assert.match(card(content), /Study · REPORTED · 1\/1 · runtime 12m34s/);
  assert.doesNotMatch(card(content), /9h59m/);
  // Notifications recorded before this change have no producer runtime line.
  assert.doesNotMatch(card(content.replace("\nRuntime: 12m34s", "")), /runtime/i);
});

// ── Tool result cards ────────────────────────────────────────────────────────

/** One result's card, collapsed and expanded. */
function resultCards(details: Record<string, unknown>, args: Record<string, unknown> = {}, isError = false): string[] {
  const theme = { bold: (text: string) => text, fg: (_color: string, text: string) => text };
  const value = { content: [{ type: "text", text: "result" }], details, isError };
  return [renderSubtaskResultCollapsed, renderSubtaskResultExpanded].map((render) =>
    (render(value, {}, theme, { args }) as { render(width: number): string[] }).render(200).join("\n"));
}

test("the card of a call that stopped or landed a task shows its final runtime", () => {
  const args = { taskId: "task-1" };
  const recorded = (state: string) => ({ taskId: "task-1", state, definition: { title: "Work" }, timing: { totalMs: 754_000 } });
  for (const [action, state] of [["interrupt", "interrupted"], ["interrupt", "landed"], ["force_merge", "landed"], ["force_merge", "conflicted"]] as const) {
    for (const card of resultCards({ action, executionId: "exec-1", kind: "execute", tasks: [recorded(state)] }, args)) {
      assert.equal(card.match(/Runtime: 12m34s/g)?.length, 1, `${action} ${state}: ${card}`);
    }
  }
  for (const card of resultCards({ action: "interrupt", executionId: "exec-1", kind: "execute", tasks: [recorded("running")] }, args)) {
    assert.doesNotMatch(card, /Runtime:/, "the task is still in the live view");
  }
  for (const card of resultCards({
    action: "force_merge", diagnostic: "merge failed", taskId: "task-1",
    executions: [{ executionId: "exec-1", kind: "execute", tasks: [recorded("paused_recoverable")] }],
  }, args, true)) assert.equal(card.match(/Runtime: 12m34s/g)?.length, 1, card);
  for (const card of resultCards({
    cleared: true, paths: ["a.txt"],
    completionAggregates: [{ executionId: "exec-1", taskId: "task-1", aggregate: "Runtime: 12m34s", runtime: "12m34s" }],
  })) assert.match(card, /task-1.* · Runtime: 12m34s/);
});
