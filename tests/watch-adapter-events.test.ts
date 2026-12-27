import assert from "node:assert/strict";
import test from "node:test";
import { observeClaudeWatchEvent } from "../src/execution/adapters/claude-cli";
import { observeCodexWatchEvent } from "../src/execution/adapters/codex-cli";
import { observePiWatchLine } from "../src/execution/adapters/pi-model";
import type { WatchObserver, WatchSource } from "../src/execution/watch-events";
import { compileWatch, type WatchMatch } from "../src/execution/watch-pattern";

interface RecordedEvent {
  source: WatchSource;
  payload: unknown;
}

function recordingObserver(events: RecordedEvent[], armed: () => boolean = () => true): WatchObserver {
  return Object.assign(
    (source: WatchSource, payload: unknown) => { events.push({ source, payload }); },
    { armed },
  );
}

test("Pi watch events preserve raw tool payloads and only completed assistant messages", () => {
  const events: RecordedEvent[] = [];
  const observe = recordingObserver(events);
  const result = { content: [{ type: "text", text: "ENOSPC near the end of the full log" }], exitCode: 1 };
  observePiWatchLine(JSON.stringify({
    type: "tool_execution_start",
    toolName: "bash",
    args: "npm run test:run",
  }), observe);
  observePiWatchLine(JSON.stringify({
    type: "tool_execution_end",
    toolName: "bash",
    result,
  }), observe);
  observePiWatchLine(JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_end", content: "partial text" },
  }), observe);
  observePiWatchLine(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "completed message" }] },
  }), observe);

  assert.deepEqual(events, [
    { source: "tool_call", payload: { toolName: "bash", input: "npm run test:run" } },
    { source: "tool_result", payload: result },
    { source: "message", payload: "completed message" },
  ]);
});

test("Pi watch extraction and redaction are gated at each receipt", () => {
  const events: RecordedEvent[] = [];
  let armed = false;
  let redactions = 0;
  const observe = recordingObserver(events, () => armed);
  const raw = JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "test" } });
  const redact = (line: string): string => { redactions += 1; return line; };

  observePiWatchLine(raw, observe, redact);
  assert.equal(redactions, 0);
  assert.deepEqual(events, []);

  armed = true;
  observePiWatchLine(raw, observe, redact);
  assert.equal(redactions, 1);
  assert.equal(events.length, 1);

  armed = false;
  observePiWatchLine(raw, observe, redact);
  assert.equal(redactions, 1);
  assert.equal(events.length, 1);
});

test("Claude watch events preserve assistant block order and raw results", () => {
  const events: RecordedEvent[] = [];
  const observe = recordingObserver(events);
  const message = {
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "before" },
        { type: "tool_use", id: "call-1", name: "Bash", input: { command: "npm test" } },
        { type: "text", text: "after" },
      ],
    },
  } as unknown as Parameters<typeof observeClaudeWatchEvent>[0];
  observeClaudeWatchEvent(message, observe);
  observeClaudeWatchEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: { output: "full result" } }] },
  } as unknown as Parameters<typeof observeClaudeWatchEvent>[0], observe);

  assert.deepEqual(events, [
    { source: "message", payload: "before" },
    { source: "tool_call", payload: { toolName: "Bash", input: { command: "npm test" } } },
    { source: "message", payload: "after" },
    { source: "tool_result", payload: { output: "full result" } },
  ]);
});

test("Codex watch events use actual web and dynamic tool outcomes without call wrappers", () => {
  const events: RecordedEvent[] = [];
  const observe = recordingObserver(events);
  observeCodexWatchEvent("item/started", { item: {
    type: "webSearch",
    query: "sentinel query",
    arguments: { query: "sentinel query" },
  } }, observe);
  observeCodexWatchEvent("item/completed", { item: {
    type: "webSearch",
    query: "sentinel query",
    action: { type: "search", query: "sentinel query", queries: ["sentinel query"] },
    results: [{ title: "result" }],
    status: "completed",
  } }, observe);
  observeCodexWatchEvent("item/completed", { item: {
    type: "webSearch",
    id: "web-search-without-result",
    query: "sentinel query",
    action: { type: "search", query: "sentinel query", queries: ["sentinel query"] },
  } }, observe);
  observeCodexWatchEvent("item/started", { item: {
    type: "dynamicToolCall",
    tool: "customTool",
    arguments: { value: "sentinel input" },
  } }, observe);
  observeCodexWatchEvent("item/completed", { item: {
    type: "dynamicToolCall",
    tool: "customTool",
    arguments: { value: "sentinel input" },
    contentItems: [{ type: "text", text: "actual outcome" }],
    success: true,
    status: "completed",
  } }, observe);
  observeCodexWatchEvent("item/completed", { item: { type: "agentMessage", text: "worker update" } }, observe);
  observeCodexWatchEvent("item/completed", { item: { type: "reasoning", text: "private reasoning" } }, observe);

  assert.deepEqual(events, [
    { source: "tool_call", payload: { toolName: "web_search", input: { query: "sentinel query" } } },
    { source: "tool_result", payload: {
      results: [{ title: "result" }],
      status: "completed",
    } },
    { source: "tool_call", payload: { toolName: "customTool", input: { value: "sentinel input" } } },
    { source: "tool_result", payload: {
      contentItems: [{ type: "text", text: "actual outcome" }],
      success: true,
      status: "completed",
    } },
    { source: "message", payload: "worker update" },
  ]);
  for (const event of events.filter((event) => event.source === "tool_result")) {
    assert.equal(JSON.stringify(event.payload).includes("sentinel query"), false);
  }
});

test("Codex result keys do not consume a watch before a real error arrives", () => {
  const match = compileWatch({ match: ["error", "exit"] });
  let hit: WatchMatch | undefined;
  const observe: WatchObserver = Object.assign(
    (source: WatchSource, payload: unknown) => { hit ??= match("worker", source, payload); },
    { armed: () => !hit },
  );
  const complete = (item: unknown) => observeCodexWatchEvent("item/completed", { item }, observe);
  complete({ type: "mcpToolCall", tool: "lookup", status: "completed",
    result: { content: [{ type: "text", text: "ok" }] }, error: null });
  complete({ type: "commandExecution", aggregatedOutput: "ok", exitCode: 0 });
  assert.equal(hit, undefined);
  complete({ type: "mcpToolCall", tool: "lookup", status: "failed", error: { message: "error: denied" } });
  assert.deepEqual(hit, { taskId: "worker", source: "tool_result", pattern: "error", excerpt: "error: denied" });
  assert.equal(match("worker", "tool_call", { toolName: "lookup", input: { errorMode: "strict" } })?.pattern, "error");
});

test("all adapter watch helpers do no extraction while unarmed", () => {
  const events: RecordedEvent[] = [];
  let redactions = 0;
  const observe = recordingObserver(events, () => false);
  observePiWatchLine(JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: {} }), observe, (line) => {
    redactions += 1;
    return line;
  });
  observeClaudeWatchEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Bash", input: {} }] },
  } as unknown as Parameters<typeof observeClaudeWatchEvent>[0], observe);
  observeCodexWatchEvent("item/started", { item: { type: "commandExecution", command: "test" } }, observe);
  assert.deepEqual(events, []);
  assert.equal(redactions, 0);
});
