import assert from "node:assert/strict";
import test from "node:test";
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
