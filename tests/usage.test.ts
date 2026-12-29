import assert from "node:assert/strict";
import test from "node:test";
import {
  combineTokenUsage,
  extractPiUsageFromMessages,
  extractCodexSessionId,
  extractReviewTextFromCodexJsonl,
  extractReviewTextFromClaudeJson,
  extractReviewTextFromPiJsonl,
  formatTokenUsage,
  parseClaudeUsage,
  parseCodexUsageFromJsonl,
} from "../src/usage";

test("parseCodexUsageFromJsonl reads token_count events", () => {
  const usage = parseCodexUsageFromJsonl([
    JSON.stringify({ type: "event", payload: { type: "started" } }),
    JSON.stringify({
      type: "event",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 1200,
            cached_input_tokens: 100,
            output_tokens: 250,
            reasoning_output_tokens: 75,
            total_tokens: 1450,
          },
        },
      },
    }),
  ].join("\n"));

  assert.equal(usage?.inputTokens, 1200);
  assert.equal(usage?.totalInputTokens, 1200);
  assert.equal(usage?.uncachedInputTokens, 1100);
  assert.equal(usage?.cachedInputTokens, 100);
  assert.equal(usage?.outputTokens, 250);
  assert.equal(usage?.reasoningOutputTokens, 75);
  assert.equal(usage?.totalTokens, 1450);
});

test("parseCodexUsageFromJsonl reads turn.completed usage events", () => {
  const usage = parseCodexUsageFromJsonl([
    JSON.stringify({ type: "thread.started", thread_id: "abc" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 19030,
        cached_input_tokens: 4992,
        output_tokens: 556,
        reasoning_output_tokens: 516,
      },
    }),
  ].join("\n"));

  assert.equal(usage?.inputTokens, 19030);
  assert.equal(usage?.totalInputTokens, 19030);
  assert.equal(usage?.uncachedInputTokens, 14038);
  assert.equal(usage?.cachedInputTokens, 4992);
  assert.equal(usage?.outputTokens, 556);
  assert.equal(usage?.reasoningOutputTokens, 516);
  assert.equal(usage?.totalTokens, 19586);
});

test("extractReviewTextFromCodexJsonl reads completed agent message text", () => {
  const reviewerJson = JSON.stringify({
    verdict: "needs_changes",
    summary: "missing command",
    findings: [
      {
        severity: "blocking",
        file: null,
        line: null,
        issue: "required command was not run",
        recommendation: "run npm test",
      },
    ],
  });
  const output = [
    JSON.stringify({ type: "thread.started", thread_id: "abc" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_0",
        type: "agent_message",
        text: reviewerJson,
      },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 40488,
        cached_input_tokens: 9600,
        output_tokens: 689,
        reasoning_output_tokens: 516,
      },
    }),
  ].join("\n");

  assert.equal(extractReviewTextFromCodexJsonl(output), reviewerJson);
  assert.equal(extractCodexSessionId(output), "abc");
});

test("parseClaudeUsage reads json output usage and review text", () => {
  const output = {
    result: "{\"verdict\":\"pass\",\"summary\":\"ok\",\"findings\":[]}",
    usage: {
      input_tokens: 900,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 50,
      output_tokens: 150,
    },
    total_cost_usd: 0.0123,
  };

  const usage = parseClaudeUsage(output);

  assert.equal(extractReviewTextFromClaudeJson(output), output.result);
  assert.equal(usage?.inputTokens, 900);
  assert.equal(usage?.totalInputTokens, 1350);
  assert.equal(usage?.uncachedInputTokens, 900);
  assert.equal(usage?.cachedInputTokens, 400);
  assert.equal(usage?.cacheWriteTokens, 50);
  assert.equal(usage?.outputTokens, 150);
  assert.equal(usage?.totalTokens, 1500);
  assert.equal(usage?.costTotal, 0.0123);
});

test("parseClaudeUsage ignores zero usage on Claude error envelopes", () => {
  const usage = parseClaudeUsage({
    type: "result",
    is_error: true,
    api_error_status: 401,
    result: "Failed to authenticate.",
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    },
  });

  assert.equal(usage, undefined);
});

test("extractReviewTextFromPiJsonl reads assistant text and pi usage", () => {
  const output = [
    JSON.stringify({ type: "status", message: "running" }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "{\"verdict\":\"pass\",\"summary\":\"ok\",\"findings\":[]}" }],
        usage: {
          input: 800,
          cacheRead: 200,
          cacheWrite: 25,
          output: 125,
          totalTokens: 1150,
          cost: { total: 0 },
        },
      },
    }),
  ].join("\n");

  const extracted = extractReviewTextFromPiJsonl(output);

  assert.match(extracted.text, /"verdict":"pass"/);
  assert.equal(extracted.usage?.inputTokens, 800);
  assert.equal(extracted.usage?.totalInputTokens, 1025);
  assert.equal(extracted.usage?.uncachedInputTokens, 800);
  assert.equal(extracted.usage?.cachedInputTokens, 200);
  assert.equal(extracted.usage?.cacheWriteTokens, 25);
  assert.equal(extracted.usage?.outputTokens, 125);
  assert.equal(extracted.usage?.totalTokens, 1150);
});

// Event shapes of Pi 1.12.0 `--mode json` and RPC: updates carry the open response's cumulative
// usage, `message_end` its final usage, and `turn_end` repeats the finished message.
const piUsage = (input: number, output: number, cacheRead = 0) => ({
  input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { total: (input + output) / 1000 },
});
type PiUsage = ReturnType<typeof piUsage>;
const piAssistant = (text: string, usage?: PiUsage, errorMessage?: string) => ({
  role: "assistant", content: text ? [{ type: "text", text }] : [], usage, errorMessage,
});
const piUpdate = (usage: PiUsage) => ({
  type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
});
const piStart = (usage = piUsage(0, 0)) => ({ type: "message_start", message: piAssistant("", usage) });
const piEnd = (text: string, usage?: PiUsage) => ({ type: "message_end", message: piAssistant(text, usage) });
const piTurnEnd = (text: string, usage: PiUsage) => ({ type: "turn_end", message: piAssistant(text, usage), toolResults: [] });
const piTurn = (text: string, usage: PiUsage, ...afterMessage: object[]) => [
  { type: "turn_start" },
  piStart(),
  piUpdate({ ...usage, output: 1 }),
  piUpdate(usage),
  piEnd(text, usage),
  ...afterMessage,
  piTurnEnd(text, usage),
];
const replayedPiMessage = {
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  usage: { input: 100, output: 10, totalTokens: 110, cacheRead: 0, cacheWrite: 0 },
};
const replayedPiEnd = { type: "message_end", message: replayedPiMessage };
const replayedPiTurnEnd = { type: "turn_end", message: replayedPiMessage, toolResults: [] };
const extractPi = (events: object[]) => extractReviewTextFromPiJsonl(events.map((event) => JSON.stringify(event)).join("\n"));

test("Pi extraction totals a reviewer that reads a file and then answers, once per response", () => {
  const read = piUsage(1000, 50);
  const answer = piUsage(200, 150, 1000);
  const toolResult = { role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "file" }] };
  const { usage, text } = extractPi([
    { type: "agent_start" },
    ...piTurn("reading", read,
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "read", args: {} },
      { type: "message_start", message: toolResult },
      { type: "message_end", message: toolResult }),
    ...piTurn("final answer", answer),
    { type: "agent_end", messages: [piAssistant("reading", read), toolResult, piAssistant("final answer", answer)] },
  ]);

  assert.equal(text, "final answer");
  assert.equal(usage?.inputTokens, 1200);
  assert.equal(usage?.cachedInputTokens, 1000);
  assert.equal(usage?.totalInputTokens, 2200);
  assert.equal(usage?.outputTokens, 200);
  assert.equal(usage?.totalTokens, 2400);
  assert.equal(
    formatTokenUsage(usage),
    "review tokens (this pass): input 2.2k (uncached 1.2k, cached 1.0k, cache-write 0), out 200, total 2.4k, cost $1.4000",
  );
});

test("Pi extraction keeps a single response's usage and raw record unchanged", () => {
  const only = piUsage(800, 125, 200);
  const { usage } = extractPi(piTurn("answer", only));
  assert.equal(usage?.totalTokens, 1125);
  assert.deepEqual(usage?.raw, only);
});

test("Pi extraction counts the latest snapshot of a response cut off mid-stream", () => {
  const open = [{ type: "turn_start" }, piStart(), piUpdate(piUsage(300, 1)), piUpdate(piUsage(300, 40))];
  const alone = extractPi(open);
  assert.equal(alone.usage?.totalTokens, 340);
  assert.deepEqual(alone.usage?.raw, piUsage(300, 40));
  assert.equal(extractPi([...piTurn("reading", piUsage(100, 10)), ...open]).usage?.totalTokens, 450);

  // Pi reports a mid-stream exception as a new zero-usage message; the open one never ends.
  const failed = piAssistant("", piUsage(0, 0), "socket closed");
  assert.equal(extractPi([
    ...open,
    { type: "message_start", message: failed },
    { type: "message_end", message: failed },
    { type: "turn_end", message: failed, toolResults: [] },
  ]).usage?.totalTokens, 340);
});

test("Pi extraction counts retried responses and usage a tool reports", () => {
  const nested = { role: "toolResult", toolCallId: "call_1", content: [], usage: piUsage(20, 5) };
  const { usage } = extractPi([
    ...piTurn("", piUsage(100, 0)),
    { type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "overloaded" },
    ...piTurn("reading", piUsage(100, 10), { type: "message_start", message: nested }, { type: "message_end", message: nested }),
    ...piTurn("answer", piUsage(200, 30)),
  ]);
  assert.equal(usage?.totalTokens, 100 + 110 + 25 + 230);
});

test("Pi extraction uses turn_end only for a response whose message_end never arrived", () => {
  const { usage } = extractPi([
    { type: "turn_start" }, piStart(), piUpdate(piUsage(100, 5)), piTurnEnd("reading", piUsage(100, 10)),
    ...piTurn("answer", piUsage(200, 30)),
  ]);
  assert.equal(usage?.totalTokens, 340);
});

test("Pi extraction counts replayed message_end finals once within a response", () => {
  const extracted = [
    extractPi([replayedPiEnd, replayedPiTurnEnd]),
    extractPi([replayedPiEnd, replayedPiEnd, replayedPiTurnEnd]),
  ];

  assert.deepEqual(extracted.map(({ usage }) => usage?.totalTokens), [110, 110]);
  assert.equal(extracted[1].text, "ok");
  assert.equal(extracted[1].usage?.inputTokens, 100);
  assert.equal(extracted[1].usage?.outputTokens, 10);
});

test("Pi extraction counts replayed fallback turn_end finals once", () => {
  const totals = [
    extractPi([replayedPiEnd, replayedPiTurnEnd, replayedPiTurnEnd]).usage?.totalTokens,
    extractPi([replayedPiTurnEnd, replayedPiTurnEnd]).usage?.totalTokens,
  ];

  assert.deepEqual(totals, [110, 110]);
});

test("Pi extraction preserves identical responses at new response and turn starts", () => {
  const start = { type: "message_start", message: replayedPiMessage };
  const turnStart = { type: "turn_start" };
  const newResponse = extractPi([
    turnStart, start, replayedPiEnd, start, replayedPiEnd, replayedPiTurnEnd,
  ]);
  const newTurn = extractPi([
    turnStart, start, replayedPiEnd, replayedPiTurnEnd,
    turnStart, start, replayedPiEnd, replayedPiTurnEnd,
  ]);

  assert.deepEqual([newResponse.usage?.totalTokens, newTurn.usage?.totalTokens], [220, 220]);
});

test("Pi extraction does not add up usage records it cannot tie to a response", () => {
  const record = (usage: PiUsage) => ({ type: "message", message: piAssistant("answer", usage) });
  assert.equal(extractPi([record(piUsage(100, 10)), record(piUsage(200, 30))]).usage?.totalTokens, 230);
  assert.equal(extractPi([...piTurn("answer", piUsage(200, 30)), record(piUsage(200, 30))]).usage?.totalTokens, 230);
});

test("extractReviewTextFromPiJsonl preserves a terminal provider error after retries", () => {
  const output = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "provider overloaded" } }),
    JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "provider overloaded" }),
    JSON.stringify({ type: "auto_retry_end", success: false, attempt: 3, finalError: "Codex error: servers currently overloaded" }),
  ].join("\n");

  const extracted = extractReviewTextFromPiJsonl(output);

  assert.equal(extracted.text, "");
  assert.equal(extracted.terminalError, "Codex error: servers currently overloaded");
});

test("Pi extraction treats an abort followed by compaction as a provisional lifecycle event", () => {
  const output = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted" } }),
    JSON.stringify({ type: "compaction_start", reason: "manual" }),
    JSON.stringify({ type: "compaction_end", reason: "manual", result: { summary: "kept work" }, aborted: false }),
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "continued" }] } }),
    JSON.stringify({ type: "turn_end" }),
  ].join("\n");

  const extracted = extractReviewTextFromPiJsonl(output);
  assert.equal(extracted.text, "continued");
  assert.equal(extracted.terminalError, undefined);
  assert.equal(extracted.lifecycle.provisionalAbortResolved, true);
  assert.equal(extracted.lifecycle.compaction.status, "completed");
  assert.equal(extracted.lifecycle.compaction.resumeObserved, true);
});

test("Pi extraction reports an interrupted in-progress compaction structurally", () => {
  const output = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted" } }),
    JSON.stringify({ type: "compaction_start", reason: "manual" }),
  ].join("\n");

  const extracted = extractReviewTextFromPiJsonl(output);
  assert.equal(extracted.terminalError, undefined);
  assert.equal(extracted.lifecycle.compaction.status, "in_progress");
  assert.equal(extracted.lifecycle.provisionalAbortResolved, true);
});

test("extractPiUsageFromMessages sums acting model usage from agent_end args", () => {
  const usage = extractPiUsageFromMessages([
    {
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", usage: { input: 100, cacheRead: 20, output: 30, totalTokens: 150, cost: { total: 0.001 } } },
        { role: "assistant", usage: { input: 200, cacheWrite: 40, output: 60, totalTokens: 300, cost: { total: 0.002 } } },
      ],
    },
  ]);

  assert.equal(usage?.inputTokens, 300);
  assert.equal(usage?.totalInputTokens, 360);
  assert.equal(usage?.uncachedInputTokens, 300);
  assert.equal(usage?.cachedInputTokens, 20);
  assert.equal(usage?.cacheWriteTokens, 40);
  assert.equal(usage?.outputTokens, 90);
  assert.equal(usage?.totalTokens, 450);
  assert.equal(usage?.costTotal, 0.003);
});

test("combineTokenUsage accumulates automatic retry usage", () => {
  const usage = combineTokenUsage(
    {
      scope: "invocation",
      inputTokens: 100,
      totalInputTokens: 120,
      cachedInputTokens: 20,
      outputTokens: 30,
      totalTokens: 150,
      costTotal: 0.001,
    },
    {
      scope: "invocation",
      inputTokens: 200,
      totalInputTokens: 240,
      cacheWriteTokens: 40,
      outputTokens: 60,
      reasoningOutputTokens: 10,
      totalTokens: 300,
      costTotal: 0.002,
    },
  );

  assert.deepEqual(usage, {
    scope: "invocation",
    inputTokens: 300,
    totalInputTokens: 360,
    uncachedInputTokens: undefined,
    cachedInputTokens: 20,
    outputTokens: 90,
    reasoningOutputTokens: 10,
    cacheWriteTokens: 40,
    totalTokens: 450,
    costTotal: 0.003,
  });
  assert.equal(combineTokenUsage(undefined, usage), usage);
  assert.equal(combineTokenUsage(usage, undefined), usage);
});

test("formatTokenUsage returns compact user-facing summary", () => {
  assert.equal(
    formatTokenUsage({ inputTokens: 1200, outputTokens: 345, totalTokens: 1545 }),
    "review tokens (this pass): input 1.2k, out 345, total 1.5k",
  );
  assert.equal(
    formatTokenUsage({
      scope: "invocation",
      inputTokens: 1200,
      totalInputTokens: 1200,
      uncachedInputTokens: 1100,
      cachedInputTokens: 100,
      outputTokens: 345,
      totalTokens: 1545,
    }),
    "review tokens (this pass): input 1.2k (uncached 1.1k, cached 100), out 345, total 1.5k",
  );
  assert.equal(formatTokenUsage(undefined), "review tokens: unavailable");
  assert.equal(formatTokenUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), "review tokens: unavailable");
});
