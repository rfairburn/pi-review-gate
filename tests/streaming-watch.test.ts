import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { WakeDelivery, type ManagedNativeEvent, type WakeDeliveryEnv } from "../src/execution/wake-delivery";
import { compileWatch } from "../src/execution/watch-pattern";
import { currentWatchObserver, withWatchObserver } from "../src/execution/watch-events";
import { MIN_WAKE_INTERVAL_MS } from "../src/background-shell/jobs";
import { renderSubtaskWatchCollapsed } from "../src/message-expansion";

function fixture() {
  const events: ManagedNativeEvent[] = [];
  let inspections = 0;
  const wakes = new WakeDelivery({
    config: () => ({}),
    inspect: (executionId: string) => {
      inspections++;
      return { executionId, activeCount: 1, revision: 1, kind: "execute", tasks: [] };
    },
    nativeEventSink: () => (event: ManagedNativeEvent) => { events.push(event); },
  } as unknown as WakeDeliveryEnv);
  return { wakes, events, inspections: () => inspections };
}

test("overlapping worker turns bind their own event observer even when callbacks arrive later", async () => {
  const seen: string[] = [];
  const bind = (id: string) => withWatchObserver((source, payload) => seen.push(`${id}:${source}:${payload}`), async () => {
    await Promise.resolve();
    return currentWatchObserver()!;
  });
  const [a, b] = await Promise.all([bind("a"), bind("b")]);
  assert.equal(currentWatchObserver(), undefined);
  b("message", "second");
  a("tool_result", "first");
  assert.deepEqual(seen, ["b:message:second", "a:tool_result:first"]);
});

test("live watch ignores prior events, unrelated sources and groups; full result wins once over the timer", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events, inspections } = fixture();
  const payload = { content: [{ text: "old\n".repeat(2000) + "a".repeat(8190) + "ENOSPC password=private\u001b[31m" }] };
  wakes.observeWatch("group", "worker", "tool_result", payload);
  wakes.armWatch("group", 1000, { match: ["EBUSY", "ENOSPC"], sources: ["tool_result"] });
  wakes.observeWatch("group", "worker", "tool_call", { toolName: "bash", input: { command: "ENOSPC" } });
  wakes.observeWatch("group", "worker", "message", "ENOSPC");
  wakes.observeWatch("elsewhere", "worker", "tool_result", payload);
  assert.equal(inspections(), 0);
  for (let n = 0; n < 3; n++) wakes.observeWatch("group", "worker", "tool_result", payload);
  t.mock.timers.tick(1100);
  assert.equal(inspections(), 1);
  assert.equal(events.length, 1);
  assert.match(events[0]!.content, /ENOSPC.*tool_result.*worker.*ENOSPC.*REDACTED.*SubtasksInspect/);
  assert.doesNotMatch(JSON.stringify(events), /private|old/);
  wakes.armWatch("group", undefined, { match: ["ENOSPC"] });
  t.mock.timers.tick(30000);
  assert.equal(inspections(), 1);
  wakes.clearWatches();
});

test("replacement, cancellation, deadline and rate-limited matches share one subscription", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events } = fixture();
  const arm = () => wakes.armWatch("g", 1000, { match: ["build"] });
  const emit = () => wakes.observeWatch("g", "w", "message", "build");
  arm();
  emit();
  t.mock.timers.tick(25);
  assert.equal(events.length, 1);
  arm();
  emit();
  t.mock.timers.tick(1100);
  assert.equal(events.length, 1);
  assert.equal(arm().replaced, true);
  emit();
  wakes.cancelWatch("g", "superseded");
  t.mock.timers.tick(MIN_WAKE_INTERVAL_MS + 100);
  assert.equal(events.length, 1);
  arm();
  t.mock.timers.tick(1000);
  emit();
  t.mock.timers.tick(25);
  assert.doesNotMatch(events[1]!.content, /Pattern/);
  arm();
  emit();
  t.mock.timers.tick(25);
  arm();
  emit();
  t.mock.timers.tick(MIN_WAKE_INTERVAL_MS - 1);
  assert.equal(events.length, 3);
  t.mock.timers.tick(1);
  t.mock.timers.tick(25);
  assert.match(events[3]!.content, /build.*message/);
  wakes.clearWatches();
});

/** Reach a deadline, then the delivery batching window it opens. */
function elapse(t: TestContext, ms: number): void {
  t.mock.timers.tick(ms);
  t.mock.timers.tick(25);
}

/** One group holding tasks `a` and `b`, with states the test can change. */
function siblings() {
  const events: Extract<ManagedNativeEvent, { customType: "pi-review-subtask-watch" }>[] = [];
  const states: Record<string, string> = { a: "running", b: "running" };
  const tasks = () => Object.entries(states).map(([taskId, state]) => ({
    taskId, state, definition: { title: `title-${taskId}` }, updatedAt: "2026-01-01T00:00:00.000Z",
    activity: [{ sequence: 1, at: "2026-01-01T00:00:00.000Z", phase: "work", message: `activity-${taskId}` }], timing: { totalMs: 0 },
  }));
  const group = () => ({ executionId: "g", kind: "execute", tasks: tasks() });
  const wakes = new WakeDelivery({
    config: () => ({}),
    groupOf: () => group(),
    inspect: () => ({ ...group(), revision: 1, historicalCount: 9, archivedCount: 7, peakConcurrency: 2, scheduling: { dispatchPending: 1 }, activeCount: Object.values(states).filter(state => state === "running").length, conflictGate: { taskId: "b", paths: ["gate-b"] } }),
    nativeEventSink: () => (event: ManagedNativeEvent) => { if (event.customType === "pi-review-subtask-watch") events.push(event); },
  } as unknown as WakeDeliveryEnv);
  const finish = (taskId: string) => {
    states[taskId] = "landed";
    wakes.retireWakeWatch({ taskId } as Parameters<WakeDelivery["retireWakeWatch"]>[0], "completion");
  };
  return { wakes, events, states, finish };
}

test("#867 a task watch matches and reports only its own task, once, without sibling details", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events } = siblings();
  wakes.armWatch("g", 1000, { match: ["build"] }, "a");
  assert.equal(wakes.watchesEvents("g", "a"), true);
  assert.equal(wakes.watchesEvents("g", "b"), false, "a sibling's events are not even extracted");
  wakes.observeWatch("g", "b", "message", "build");
  elapse(t, 100);
  assert.equal(events.length, 0);
  wakes.observeWatch("g", "a", "message", "build");
  wakes.observeWatch("g", "a", "message", "build");
  elapse(t, 2000);
  assert.equal(events.length, 1);
  assert.match(events[0]!.content, /checkpoint for task a is due/);
  assert.match(events[0]!.content, /watching task a only; 1 other active task\(s\)/);
  assert.match(events[0]!.content, /Pattern "build" matched message for a/);
  assert.deepEqual(events[0]!.executions[0]!.tasks.map(task => task.taskId), ["a"]);

  // The deadline form carries the task's activity, still with nothing of `b`.
  wakes.armWatch("g", 1000, undefined, "a");
  elapse(t, 1000);
  assert.equal(events.length, 2);
  assert.match(events[1]!.content, /activity-a/);
  assert.doesNotMatch(JSON.stringify(events), /title-b|activity-b|gate-b/);
  for (const total of ["historicalCount", "archivedCount", "peakConcurrency", "scheduling"]) {
    assert.equal(total in events[1]!.executions[0]!, false, `${total} describes the whole execution`);
  }
  const card = renderSubtaskWatchCollapsed({ details: { executions: events[1]!.executions } }, {}, {}).render(120).join("\n");
  assert.match(card, /g: task a only/);
});

test("#867 group and task watches are replaced, cancelled, and fired independently", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events, finish } = siblings();
  const arm = (taskId?: string) => wakes.armWatch("g", 1000, undefined, taskId).replaced;
  assert.deepEqual([arm(), arm("a"), arm("b")], [false, false, false]);
  assert.deepEqual([arm(), arm("a")], [true, true]);
  assert.equal(wakes.watches.size, 3);
  // A sibling's completion retires the group watch, as before, and its own.
  finish("b");
  assert.deepEqual([...wakes.watches.values()].map(({ subscription }) => subscription.taskId), ["a"]);
  elapse(t, 1000);
  assert.equal(events.length, 1);
  assert.match(events[0]!.content, /watching task a only; 0 other active/);
  // Both scopes due together share one message but stay separate checkpoints.
  arm();
  arm("a");
  elapse(t, 1000);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1]!.executions.map(item => (item as { watchTask?: { taskId: string } }).watchTask?.taskId), [undefined, "a"]);
  // The watched task's own terminal event cancels its watch, armed or queued.
  arm("a");
  finish("a");
  elapse(t, 2000);
  assert.equal(events.length, 2);
  assert.equal(wakes.watches.size, 0);
});

test("#867 a due task checkpoint is dropped by its own terminal event but survives a sibling's", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events, states, finish } = siblings();
  wakes.armWatch("g", 1000, undefined, "a");
  wakes.armWatch("g", 1000, undefined, "b");
  t.mock.timers.tick(1000);
  assert.equal(wakes.pendingWatchInspections.length, 2);
  finish("b");
  t.mock.timers.tick(25);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.executions.flatMap(item => item.tasks.map(task => task.taskId)), ["a"]);
  // Settled inside the delivery window, before any save or wake could run.
  states.b = "running";
  wakes.armWatch("g", 1000, undefined, "b");
  t.mock.timers.tick(1000);
  states.b = "landed";
  t.mock.timers.tick(25);
  assert.equal(events.length, 1);
  // Inactive at the deadline without a wake: silent even while a sibling runs.
  states.b = "running";
  states.a = "failed";
  wakes.armWatch("g", 1000, undefined, "a");
  elapse(t, 1000);
  assert.equal(events.length, 1);
  // Session teardown clears every scope.
  wakes.armWatch("g", 1000, undefined, "b");
  wakes.armWatch("g", 1000);
  wakes.clearWatches();
  elapse(t, 2000);
  assert.equal(wakes.watches.size, 0);
  assert.equal(events.length, 1);
});

test("#867 one scope's pattern cooldown never delays another scope", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { wakes, events } = siblings();
  const hit = (watched: string | undefined, source: string) => {
    wakes.armWatch("g", undefined, { match: ["build"] }, watched);
    wakes.observeWatch("g", source, "message", "build");
    t.mock.timers.tick(25);
  };
  hit("a", "a");
  hit("b", "b");
  hit(undefined, "a");
  assert.equal(events.length, 3);
  hit("a", "a");
  assert.equal(events.length, 3, "the same scope is still rate limited");
  elapse(t, MIN_WAKE_INTERVAL_MS);
  assert.equal(events.length, 4);
});

test("default sources include tool names, arguments, results and worker messages; redact before matching", () => {
  const match = compileWatch({ match: ["bash", "npm run test:run", "warning [0-9]+", "private", "["] });
  const call = (toolName: string, input: unknown) => match("t", "tool_call", { toolName, input });
  assert.equal(call("Bash", {})?.pattern, "bash");
  assert.equal(call("exec", { command: "npm run test:run" })?.pattern, "npm run test:run");
  const warning = match("t", "tool_result", { output: "🌟".repeat(2500) + "warning 123" });
  assert.equal(warning?.pattern, "warning [0-9]+");
  assert.match(warning!.excerpt, /warning 123/);
  assert.equal(match("t", "message", "unfinished [")?.pattern, "[");
  const sensitive = compileWatch({ match: ["private"] });
  assert.equal(sensitive("t", "message", "token=private"), undefined);
  assert.equal(sensitive("t", "tool_call", { toolName: "BrowserFill", input: { value: "private" } }), undefined);
  assert.equal(sensitive("t", "tool_result", { password: "private" }), undefined);
});

test("literal fallback centers the excerpt using original offsets after expanding Unicode lowercase mappings", () => {
  const match = compileWatch({ match: ["İ["] });
  const hit = match("t", "message", "İ".repeat(1200) + " marker İ[ end");
  assert.equal(hit?.pattern, "İ[");
  assert.match(hit!.excerpt, /marker İ\[ end/);
});

test("collapsed Pi watch cards display the rule and encode terminal controls in evidence", () => {
  const watchMatch = { taskId: "worker", source: "message", pattern: "found", excerpt: "found \u001b[31m" };
  const card = renderSubtaskWatchCollapsed({ details: { executions: [{ executionId: "group", tasks: [], watchMatch }] } }, {}, {});
  const text = card.render(120).join("\n");
  assert.match(text, /worker.*message.*found/);
  assert.doesNotMatch(text, /\u001b/);
});
