/**
 * #1064 — stable fixed rows and aligned task/shell indentation.
 *
 * Covers the three guarantees the issue asks for:
 * 1. Fixed subtask rows (expanded and compact) use one deterministic order —
 *    createdAt ascending, tie-break taskId ascending — that no progress,
 *    command-receipt, or phase update can disturb; surviving rows keep their
 *    relative order when membership changes; the 16-row limit keeps the
 *    omitted-row line, and the CRITICAL conflict line stays put.
 * 2. Subtask and background shell lines render at the same column under Pi's
 *    real widget padding. Pi's interactive mode wraps a `string[]` widget in
 *    `new Text(line, 1, 0)` (one padding column) while a component factory
 *    renders raw lines (zero padding) — see interactive-mode.js
 *    setExtensionWidget and pi-tui Text.render. Both widgets therefore mount
 *    as components and indent with literal spaces, so equivalent lines share
 *    a column. The padding rule is checked against the real `Text` component
 *    from the pinned `pi-session-host-tui` dependency (the same package pi
 *    uses for the wrapping).
 * 3. Pi's setExtensionWidget removes and re-inserts the widget key in the
 *    below-editor Map on every call, so a re-set moves that widget to the end
 *    of the stack. Both widgets now mount once and update in place, so
 *    alternating subtask/shell updates no longer swap their positions. The
 *    fake host below implements exactly those Map remove+insert semantics.
 *
 * #1064 follow-up: the mount-once/in-place behavior above is TUI-only. Pi's
 * RPC-mode setWidget forwards only string arrays (or undefined) and drops
 * component factories, so non-TUI contexts (mode not "tui", or absent) keep
 * the pre-#1064 delivery — section 5. TUI-mode scenarios pass `mode: "tui"`
 * on the fake contexts.
 */
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { EventEmitter } from "node:events";
import { Text } from "pi-session-host-tui";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import {
  createSubtaskLiveView,
  renderSubtaskWidget,
  type SubtaskWidgetTaskSnapshot,
} from "../src/execution/subtask-widget";
import { SubtaskIndicator } from "../src/execution/subtask-indicator";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { BackgroundTaskRecord } from "../src/execution/task-state";
import { __test as backgroundShellTest, reapAll } from "../src/background-shell";
import { visibleWidth } from "../src/background-shell/width";
import { LineBuffer, PendingLineBuffer, compileMatchers } from "../src/background-shell/jobs";

const config: ReviewGateConfig = normalizeConfig({
  enabled: true,
  review: { activeReviewers: [] },
});

const SUBTASK_KEY = "review-gate-subtasks";
const SHELL_KEY = "bg-shell";

function widgetTask(overrides: Partial<SubtaskWidgetTaskSnapshot> = {}): SubtaskWidgetTaskSnapshot {
  return {
    kind: "execute",
    taskId: "task-1",
    title: "Task one",
    state: "running",
    updatedAt: "2024-01-01T00:00:00.000Z",
    createdAt: "2024-01-01T00:00:00.000Z",
    runtimeMs: 5_000,
    queuedExecutorAssigned: false,
    ...overrides,
  };
}

function expandedLines(snapshot: Parameters<typeof renderSubtaskWidget>[0]): string[] {
  return createSubtaskLiveView(renderSubtaskWidget(snapshot, config).lines).render(400);
}

/** `  <runtime> · <state> · execute · <title> · …` */
function isTaskRow(line: string): boolean {
  return /^  \S+ · \S+ · execute · /.test(line);
}

function taskRowTitles(lines: string[]): string[] {
  return lines
    .filter(isTaskRow)
    .map((line) => line.split(" · ")[3]!);
}

/** Visible leading indent with ANSI escapes stripped (the shell line is
 *  colored, so raw-string offsets would lie about the rendered column). */
function visibleIndent(line: string): number {
  const stripped = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  return stripped.length - stripped.trimStart().length;
}

const at = (seconds: number) => new Date(Date.parse("2024-01-01T00:00:00.000Z") + seconds * 1000).toISOString();

// ── 1. Deterministic fixed-row order ──────────────────────────────────────

test("expanded fixed rows keep createdAt order across repeated redraws whose updatedAt values alternate", () => {
  const base = [
    widgetTask({ taskId: "task-a", title: "Alpha", createdAt: at(10) }),
    widgetTask({ taskId: "task-b", title: "Bravo", createdAt: at(20) }),
    widgetTask({ taskId: "task-c", title: "Charlie", createdAt: at(30) }),
    widgetTask({ taskId: "task-d", title: "Delta", createdAt: at(40) }),
  ];
  let expected: string[] | undefined;
  for (let redraw = 0; redraw < 6; redraw += 1) {
    // Every redraw bumps updatedAt in a different direction (a progress,
    // command-receipt, or phase update) and re-shuffles the input order.
    const tasks = base
      .map((task, index) => ({
        ...task,
        updatedAt: at(((redraw + index) % base.length) * 100 + (redraw % 2 === 0 ? index : base.length - index)),
      }))
      .sort(() => (redraw % 2 === 0 ? 1 : -1));
    const titles = taskRowTitles(expandedLines({ expanded: true, tasks, recent: [] }));
    if (expected === undefined) expected = titles;
    assert.deepEqual(titles, ["Alpha", "Bravo", "Charlie", "Delta"], `redraw ${redraw}`);
    assert.deepEqual(titles, expected);
  }
});

test("tied createdAt values are resolved deterministically by taskId", () => {
  const tied = [
    widgetTask({ taskId: "task-zulu", title: "Zulu", createdAt: at(5) }),
    widgetTask({ taskId: "task-alpha", title: "Alpha", createdAt: at(5) }),
    widgetTask({ taskId: "task-mike", title: "Mike", createdAt: at(5) }),
  ];
  for (const tasks of [tied, [...tied].reverse(), [tied[1]!, tied[2]!, tied[0]!]]) {
    assert.deepEqual(taskRowTitles(expandedLines({ expanded: true, tasks, recent: [] })), ["Alpha", "Mike", "Zulu"]);
  }
});

test("rows entering and leaving keep the surviving rows' relative order", () => {
  const a = widgetTask({ taskId: "task-a", title: "Alpha", createdAt: at(10) });
  const b = widgetTask({ taskId: "task-b", title: "Bravo", createdAt: at(20) });
  const c = widgetTask({ taskId: "task-c", title: "Charlie", createdAt: at(30) });
  assert.deepEqual(taskRowTitles(expandedLines({ expanded: true, tasks: [a, b, c], recent: [] })), ["Alpha", "Bravo", "Charlie"]);
  // B leaves: A and C keep their relative order.
  assert.deepEqual(taskRowTitles(expandedLines({ expanded: true, tasks: [c, a], recent: [] })), ["Alpha", "Charlie"]);
  // D enters between B's and C's creation times: A and C still keep order.
  const d = widgetTask({ taskId: "task-d", title: "Delta", createdAt: at(25) });
  assert.deepEqual(taskRowTitles(expandedLines({ expanded: true, tasks: [c, d, a], recent: [] })), ["Alpha", "Delta", "Charlie"]);
});

test("more than 16 active rows keep createdAt order, the omitted-row count, and the conflict line", () => {
  const tasks = Array.from({ length: 20 }, (_, index) => widgetTask({
    taskId: `task-${String(index).padStart(2, "0")}`,
    title: `Task ${index}`,
    createdAt: at(index * 10),
    updatedAt: at((19 - index) * 10),
  }));
  const lines = expandedLines({ expanded: true, conflictPaths: ["src/a.ts"], tasks, recent: [] });
  assert.deepEqual(taskRowTitles(lines), Array.from({ length: 16 }, (_, index) => `Task ${index}`));
  assert.equal(lines[0], "⟳ 20 active background subtasks — expanded live view (/subtasks-view to collapse)");
  assert.equal(lines[1], "CRITICAL conflict: src/a.ts");
  const omitted = lines.filter((line) => line.includes("omitted"));
  assert.deepEqual(omitted, ["  … 4 additional active tasks omitted"]);
});

test("compact line lists tasks in createdAt order and stays stable across progress updates", () => {
  const tasks = [
    widgetTask({ taskId: "task-c", title: "Charlie", createdAt: at(30) }),
    widgetTask({ taskId: "task-a", title: "Alpha", createdAt: at(10) }),
    widgetTask({ taskId: "task-b", title: "Bravo", createdAt: at(10) }),
  ];
  const first = renderSubtaskWidget({ expanded: false, tasks, recent: [] }, config);
  assert.equal(first.mode, "compact");
  assert.deepEqual(first.lines, ["⟳ 3 background subtasks — Alpha (running, 5s), Bravo (running, 5s), Charlie (running, 5s)"]);
  // A progress update (updatedAt bump) and an input re-shuffle change nothing.
  const updated = tasks.map((task) => ({ ...task, updatedAt: at(999) })).reverse();
  assert.deepEqual(renderSubtaskWidget({ expanded: false, tasks: updated, recent: [] }, config).lines, first.lines);
});

// ── 2. Widget host with Pi's real semantics ───────────────────────────────

interface MountedWidget {
  render(width: number): readonly string[];
  invalidate(): void;
  dispose?(): void;
}

/**
 * A below-editor widget host that reproduces Pi's interactive-mode
 * setExtensionWidget semantics exactly: remove the key from the Map (and
 * dispose the old component), then insert the new component at the END of the
 * Map — so every re-set moves the widget's row below the others. Component
 * factories are called with a TUI handle (like real Pi); `string[]` content
 * renders with the one-column Text padding Pi's `new Text(line, 1, 0)` adds.
 */
class FakePiWidgetHost {
  private readonly map = new Map<string, MountedWidget>();
  readonly calls: Array<{ key: string; cleared: boolean }> = [];
  readonly contents: Array<{ key: string; content: unknown }> = [];
  renders = 0;
  readonly tui = { requestRender: () => { this.renders += 1; } };

  setWidget(key: string, content: unknown, _options?: { placement?: string }): void {
    this.map.get(key)?.dispose?.();
    this.map.delete(key);
    this.calls.push({ key, cleared: content === undefined });
    this.contents.push({ key, content });
    if (content === undefined) return;
    if (typeof content === "function") {
      this.map.set(key, (content as (tui: unknown, theme: unknown) => MountedWidget)(this.tui, {}));
    } else {
      const lines = content as string[];
      this.map.set(key, { render: () => lines.map((line) => ` ${line}`), invalidate() {} });
    }
  }

  /** The raw content of the most recent setWidget call for a key. */
  lastContent(key: string): unknown {
    for (let index = this.contents.length - 1; index >= 0; index -= 1) {
      const entry = this.contents[index]!;
      if (entry.key === key) return entry.content;
    }
    return undefined;
  }

  order(): string[] {
    return [...this.map.keys()];
  }

  render(key: string, width = 200): string[] {
    const component = this.map.get(key);
    assert.ok(component, `widget ${key} is not mounted`);
    return [...component.render(width)];
  }

  setWidgetCalls(key: string): number {
    return this.calls.filter((call) => call.key === key).length;
  }
}

function taskRecord(taskId: string, createdAt: string): BackgroundTaskRecord {
  return {
    taskId,
    definition: { title: `Title ${taskId}`, instructions: "i", acceptanceCriteria: ["a"] },
    state: "running",
    createdAt,
    updatedAt: createdAt,
    generation: 1,
    commands: [],
    // Entered in the future, so the rendered runtime is a fixed 0s.
    timingAccumulator: { queueMs: 0, captureMs: 0, executionMs: 0, reviewMs: 0, landingMs: 0, stateEnteredAt: "2999-01-01T00:00:00.000Z" },
  } as unknown as BackgroundTaskRecord;
}

const group = { kind: "execute" } as BackgroundExecutionGroup;

function indicatorFor(
  host: FakePiWidgetHost,
  entries: Array<{ taskId: string; createdAt: string }>,
  expanded = true,
  mode: string | null = "tui",
) {
  const records = new Map(entries.map(({ taskId, createdAt }) => [taskId, taskRecord(taskId, createdAt)]));
  const indicator = new SubtaskIndicator({
    config: () => config,
    activeTaskEntries: () => [...records.values()].map((task) => ({ group, task })),
    isRuntimeActive: () => false,
    conflictGatePaths: () => undefined,
    recentActivity: () => [],
  }, expanded);
  // `null` mode means the context carries no `mode` property at all.
  indicator.setContext(mode === null ? { ui: host } : { mode, ui: host });
  return { indicator, records };
}

/** A synthetic live job registered exactly as ShellStart registers one. */
const fakeJobs: Array<{ exited: boolean }> = [];

function registerLiveJob(id: string, label: string): void {
  const proc = Object.assign(new EventEmitter(), {
    pid: 2_000_000_100 + id.length,
    stdin: new EventEmitter(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  const job = {
    id,
    label,
    command: "fixture",
    proc,
    buffer: new LineBuffer(),
    matchers: compileMatchers([]),
    rules: { exit: true, match: [] },
    wake: { matchCount: 0, lastWakeAt: 0, stallNotified: false },
    startedAt: Date.now(),
    lastOutputAt: null,
    exited: false,
    pending: new PendingLineBuffer(),
  } as never as { exited: boolean };
  backgroundShellTest.registerJobForTests({ sendMessage: () => undefined } as never, job as never);
  fakeJobs.push(job);
}

/** Settle every synthetic job without signals or timers: the real
 *  running-jobs filter reads `exited`, and reapAll then clears the map. */
function settleFakeJobs(): void {
  for (const job of fakeJobs.splice(0)) job.exited = true;
  reapAll();
}

// Each test owns its own widget host; the shell indicator's mounted state is
// module-global, so every test ends with the jobs settled and the indicator
// unmounted from whatever host it saw.
afterEach(() => {
  settleFakeJobs();
  backgroundShellTest.setIndicatorForTests({ hasUI: true, ui: { setWidget() {} } });
});

const shellCtx = (host: FakePiWidgetHost) => ({ mode: "tui", hasUI: true, ui: host });

// ── 3. Alignment under Pi's real widget padding ───────────────────────────

test("Pi's real Text padding is one column for string[] widgets and zero for components", () => {
  // Cite the rule from the real component: Pi wraps each string[] widget line
  // in `new Text(line, 1, 0)`, which renders one left padding column.
  const wrapped = new Text("⟳ status line", 1, 0).render(80)[0]!;
  assert.equal(visibleIndent(wrapped), 1);
  // A component factory's lines are added to the container raw: zero padding.
  assert.equal(visibleIndent(createSubtaskLiveView(["⟳ status line"]).render(80)[0]!), 0);
});

test("subtask and shell status lines render at the same column through the mounted widgets", () => {
  const host = new FakePiWidgetHost();
  const { records, indicator } = indicatorFor(host, [
    { taskId: "task-a", createdAt: at(10) },
    { taskId: "task-b", createdAt: at(20) },
  ]);
  registerLiveJob("job-align", "alignjob");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));

  // Expanded mode: the subtask header and the shell line share column 0;
  // task rows are indented two columns.
  assert.deepEqual(host.order(), [SUBTASK_KEY, SHELL_KEY]);
  const expanded = host.render(SUBTASK_KEY);
  const shell = host.render(SHELL_KEY);
  assert.equal(visibleIndent(expanded[0]!), 0);
  assert.equal(visibleIndent(shell[0]!), 0);
  assert.equal(visibleIndent(expanded[1]!), 2);
  // Had either widget still been a string[] widget, Pi's Text padding would
  // have pushed it one column right of the other — now impossible.
  assert.equal(visibleIndent(new Text(shell[0]!, 1, 0).render(200)[0]!), 1);

  // Limited list (>16 rows): header and rows keep the same columns.
  for (let index = 0; index < 17; index += 1) {
    records.set(`task-x${index}`, taskRecord(`task-x${index}`, at(100 + index)));
  }
  indicator.render();
  const limited = host.render(SUBTASK_KEY);
  assert.equal(visibleIndent(limited[0]!), 0);
  assert.equal(visibleIndent(host.render(SHELL_KEY)[0]!), 0);
  assert.ok(limited.filter(isTaskRow).length === 16);

  // Compact mode: the compact line and the shell line share column 0.
  indicator.setExpanded(false);
  assert.equal(visibleIndent(host.render(SUBTASK_KEY)[0]!), 0);
  assert.equal(visibleIndent(host.render(SHELL_KEY)[0]!), 0);
});

// ── 4. Stable below-editor stacking ───────────────────────────────────────

test("alternating subtask and shell updates keep both widgets' stack positions", () => {
  const host = new FakePiWidgetHost();
  const { records, indicator } = indicatorFor(host, [
    { taskId: "task-a", createdAt: at(10) },
    { taskId: "task-b", createdAt: at(20) },
  ]);
  registerLiveJob("job-1", "jobone");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.deepEqual(host.order(), [SUBTASK_KEY, SHELL_KEY]);
  const setsAfterMounts = { subtask: host.setWidgetCalls(SUBTASK_KEY), shell: host.setWidgetCalls(SHELL_KEY) };
  assert.deepEqual([setsAfterMounts.subtask, setsAfterMounts.shell], [1, 1]);

  // Alternate subtask progress updates and shell ticks — the exact pattern
  // that used to swap the rows: each update used to re-insert its key.
  for (let round = 0; round < 4; round += 1) {
    for (const record of records.values()) {
      (record as { state: string }).state = round % 2 === 0 ? "reviewing" : "running";
    }
    indicator.render();
    backgroundShellTest.setIndicatorForTests(shellCtx(host));
  }
  assert.deepEqual(host.order(), [SUBTASK_KEY, SHELL_KEY]);
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), setsAfterMounts.subtask, "subtask updates must not re-set the widget");
  assert.equal(host.setWidgetCalls(SHELL_KEY), setsAfterMounts.shell, "shell ticks must not re-set the widget");

  // In-place updates are visible without re-setting: a new task renders.
  records.set("task-late", taskRecord("task-late", at(15)));
  indicator.render();
  const titles = host.render(SUBTASK_KEY).filter(isTaskRow);
  assert.equal(titles.length, 3);
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), setsAfterMounts.subtask);
  assert.ok(host.renders > 0, "in-place updates request a re-render through the TUI handle");

  // The shell unmounts when its last job exits; the subtask widget keeps its
  // position (a removal never moves the other widgets).
  settleFakeJobs();
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.deepEqual(host.order(), [SUBTASK_KEY]);
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), setsAfterMounts.subtask);

  // A genuine remount (new job) re-appends the shell line — expected for a
  // fresh mount — and alternating updates stay stable again.
  registerLiveJob("job-2", "jobtwo");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.deepEqual(host.order(), [SUBTASK_KEY, SHELL_KEY]);
  const setsAfterRemount = host.setWidgetCalls(SHELL_KEY);
  indicator.render();
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.deepEqual(host.order(), [SUBTASK_KEY, SHELL_KEY]);
  assert.equal(host.setWidgetCalls(SHELL_KEY), setsAfterRemount);

  // Compact toggling re-mounts the component (a genuine mode change). Pi
  // has no positional insert, so the re-mounted row re-appends; after that,
  // alternating updates are stable again at the new position.
  indicator.setExpanded(false);
  assert.deepEqual(host.order(), [SHELL_KEY, SUBTASK_KEY]);
  const setsBeforeToggle = host.setWidgetCalls(SUBTASK_KEY);
  indicator.setExpanded(true);
  assert.ok(host.setWidgetCalls(SUBTASK_KEY) > setsBeforeToggle, "a mode change is a genuine re-mount");
  assert.deepEqual(host.order(), [SHELL_KEY, SUBTASK_KEY]);
  const setsAfterToggle = host.setWidgetCalls(SUBTASK_KEY);
  indicator.render();
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.deepEqual(host.order(), [SHELL_KEY, SUBTASK_KEY]);
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), setsAfterToggle);
});

test("compact mode with nothing active clears the subtask widget", () => {
  const host = new FakePiWidgetHost();
  const { indicator, records } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }]);
  indicator.setExpanded(false);
  assert.deepEqual(host.order(), [SUBTASK_KEY]);
  records.clear();
  indicator.render();
  assert.deepEqual(host.order(), []);
  // Repeated clears stay clear (a removal without re-insert is stack-neutral).
  indicator.render();
  assert.deepEqual(host.order(), []);
});

test("a host-side widget removal re-mounts on the next render", () => {
  const host = new FakePiWidgetHost();
  const { indicator } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }]);
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), 1);
  // Pi disposes and drops a widget on resetExtensionUI/clearExtensionWidgets:
  // the indicator must notice through dispose() and mount again.
  host.setWidget(SUBTASK_KEY, undefined);
  indicator.render();
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), 3, "mount + host removal + re-mount");
  assert.deepEqual(host.order(), [SUBTASK_KEY]);
});

// ── 5. Mode fallback: RPC / absent mode keep the pre-#1064 line widgets ───

test("rpc and absent-mode compact subtask lines are delivered as string[] on every render", () => {
  for (const mode of [null, "rpc"] as const) {
    const host = new FakePiWidgetHost();
    const { indicator, records } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }], false, mode);
    const compactLine = "⟳ 1 background subtask — Title task-a (running, 0s)";
    assert.deepEqual(host.lastContent(SUBTASK_KEY), [compactLine], `mode ${String(mode)}: compact line must be a string[]`);
    // Pre-#1064: a genuine setWidget on every render, never an in-place mount.
    const sets = host.setWidgetCalls(SUBTASK_KEY);
    indicator.render();
    assert.equal(host.setWidgetCalls(SUBTASK_KEY), sets + 1, `mode ${String(mode)}: each render re-sets the string[] line`);
    assert.deepEqual(host.lastContent(SUBTASK_KEY), [compactLine]);
    // Nothing active clears with undefined.
    records.clear();
    indicator.render();
    assert.equal(host.lastContent(SUBTASK_KEY), undefined, `mode ${String(mode)}: clear is an undefined setWidget`);
  }
});

test("rpc and absent-mode expanded views keep the pre-#1064 per-render component factory", () => {
  for (const mode of [null, "rpc"] as const) {
    const host = new FakePiWidgetHost();
    const { indicator } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }], true, mode);
    assert.equal(typeof host.lastContent(SUBTASK_KEY), "function", `mode ${String(mode)}: expanded view stays a factory`);
    const sets = host.setWidgetCalls(SUBTASK_KEY);
    indicator.render();
    assert.equal(host.setWidgetCalls(SUBTASK_KEY), sets + 1, `mode ${String(mode)}: expanded view re-sets every render`);
    assert.equal(typeof host.lastContent(SUBTASK_KEY), "function");
  }
});

test("rpc and absent-mode shell lines are string[] truncated to the terminal columns", () => {
  const savedColumns = (process.stdout as any).columns;
  // terminalColumns() leaves a 2-column safety margin: 40 → 38.
  (process.stdout as any).columns = 40;
  try {
    for (const mode of [undefined, "rpc"] as const) {
      const host = new FakePiWidgetHost();
      const ctx = mode === undefined ? { hasUI: true, ui: host } : { mode, hasUI: true, ui: host };
      registerLiveJob("job-rpc-trunc", "a".repeat(120));
      backgroundShellTest.setIndicatorForTests(ctx);
      const content = host.lastContent(SHELL_KEY);
      assert.ok(Array.isArray(content), `mode ${String(mode)}: shell line must be a string[] widget`);
      const line = (content as string[])[0]!;
      assert.ok(line.endsWith("…\x1b[0m"), `mode ${String(mode)}: line must carry the truncation marker: ${line}`);
      assert.ok(visibleWidth(line) <= 38, `mode ${String(mode)}: line must fit terminalColumns(): ${visibleWidth(line)}`);
      // Pre-#1064: a genuine setWidget on every elapsed-time tick.
      const sets = host.setWidgetCalls(SHELL_KEY);
      backgroundShellTest.setIndicatorForTests(ctx);
      assert.equal(host.setWidgetCalls(SHELL_KEY), sets + 1, `mode ${String(mode)}: each tick re-sets the string[] line`);
      // Nothing running clears with undefined.
      settleFakeJobs();
      backgroundShellTest.setIndicatorForTests(ctx);
      assert.equal(host.lastContent(SHELL_KEY), undefined, `mode ${String(mode)}: clear is an undefined setWidget`);
    }
  } finally {
    (process.stdout as any).columns = savedColumns;
  }
});

test("TUI mode still mounts the compact line once and updates in place without re-calling setWidget", () => {
  const host = new FakePiWidgetHost();
  const { indicator, records } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }], false);
  assert.equal(typeof host.lastContent(SUBTASK_KEY), "function", "TUI compact mode mounts a component");
  const subtaskSets = host.setWidgetCalls(SUBTASK_KEY);
  registerLiveJob("job-tui", "tuimount");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  const shellSets = host.setWidgetCalls(SHELL_KEY);
  for (let round = 0; round < 3; round += 1) {
    records.set(`task-r${round}`, taskRecord(`task-r${round}`, at(20 + round)));
    indicator.render();
    backgroundShellTest.setIndicatorForTests(shellCtx(host));
  }
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), subtaskSets, "compact updates must not re-set the widget");
  assert.equal(host.setWidgetCalls(SHELL_KEY), shellSets, "shell ticks must not re-set the widget");
  // The in-place updates are visible through the mounted component.
  assert.match(host.render(SUBTASK_KEY)[0]!, /Title task-r0/);
  assert.ok(host.renders > 0, "in-place updates request a re-render through the TUI handle");
});

test("switching a mounted TUI context to RPC falls back to line widgets and back", () => {
  const host = new FakePiWidgetHost();
  const { indicator } = indicatorFor(host, [{ taskId: "task-a", createdAt: at(10) }], false);
  registerLiveJob("job-switch", "switchjob");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.equal(typeof host.lastContent(SUBTASK_KEY), "function");
  assert.equal(typeof host.lastContent(SHELL_KEY), "function");

  // Same host, now non-TUI: both widgets fall back to per-render string[].
  indicator.setContext({ mode: "rpc", ui: host });
  assert.ok(Array.isArray(host.lastContent(SUBTASK_KEY)), "subtask compact line falls back to string[]");
  const subtaskSets = host.setWidgetCalls(SUBTASK_KEY);
  indicator.render();
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), subtaskSets + 1, "fallback re-sets the string[] line every render");
  backgroundShellTest.setIndicatorForTests({ mode: "rpc", hasUI: true, ui: host });
  assert.ok(Array.isArray(host.lastContent(SHELL_KEY)), "shell line falls back to string[]");
  const shellSets = host.setWidgetCalls(SHELL_KEY);
  backgroundShellTest.setIndicatorForTests({ mode: "rpc", hasUI: true, ui: host });
  assert.equal(host.setWidgetCalls(SHELL_KEY), shellSets + 1, "fallback re-sets the shell line every tick");

  // Back to TUI: the dropped mounted state means both widgets re-mount once.
  indicator.setContext({ mode: "tui", ui: host });
  assert.equal(typeof host.lastContent(SUBTASK_KEY), "function");
  const subtaskRemount = host.setWidgetCalls(SUBTASK_KEY);
  indicator.render();
  assert.equal(host.setWidgetCalls(SUBTASK_KEY), subtaskRemount, "TUI re-mounts once and updates in place again");
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.equal(typeof host.lastContent(SHELL_KEY), "function");
  const shellRemount = host.setWidgetCalls(SHELL_KEY);
  backgroundShellTest.setIndicatorForTests(shellCtx(host));
  assert.equal(host.setWidgetCalls(SHELL_KEY), shellRemount, "shell re-mounts once and updates in place again");
});
