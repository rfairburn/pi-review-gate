/**
 * #1309 native managed callback outcomes: focused, cross-platform coverage of
 * the operational application events emitted by the native managed host lane's
 * Claude and Codex callback sinks, their Watch checkpoints, and the callback
 * delivery health transitions.
 *
 * EVIDENCE SCOPE: the real `createNativeManagedHostLane` composition, its real
 * sink serialization, real callback outcome handling, real #822 health tracker,
 * and real Claude/Codex result types. Only the host facts around it are
 * synthetic: a minimal owner that exposes the lane's captured sink, and
 * in-memory senders (a real borrowed Claude capability seam and a typed Codex
 * sender fake). No provider binary, socket, pipe, relay, or model turn runs.
 * Every event is captured through the public `observeApplicationEvents` API and
 * checked for hashed identifiers and operational metadata only.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applicationId,
  observeApplicationEvents,
  type ObservedEvent,
} from "../src/session-host/application-events";
import type { ManagedNativeEvent, ManagedNativeEventSink } from "../src/execution/wake-delivery";
import type {
  NativeClaudeInboxSender,
  NativeCodexCallbackSender,
  NativeMcpLaneContext,
  NativeMcpLaneOwner,
  NativeMcpLaneRunScope,
} from "../src/session-host/instances";
import {
  createClaudeWindowsBorrowedInboxSendCapability,
  setClaudeInboxPlatformForTests,
  type ClaudeWindowsBorrowedInboxOutcome,
} from "../src/session-host/native-claude-inbox-delivery";
import type { NativeCodexManagedDeliveryResult } from "../src/session-host/native-codex-managed-delivery";
import type { NativeManagedConversationOwnerOptions } from "../src/session-host/native-managed-conversation-owner";
import {
  createNativeManagedHostLane,
  type NativeManagedHostLaneInput,
} from "../src/session-host/native-managed-host-lane";
import type { NativeMcpServerName } from "../src/session-host/native-mcp-server-name";
import { sessionHostStateDir } from "../src/session-host/roster-store";

const CONVERSATION = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const THREAD = "019a0000-0000-7000-8000-00000000c682";
const ROW_CLAUDE = "row-app-callback-claude";
const ROW_CODEX = "row-app-callback-codex";
const SLOT_CLAUDE = "slot-app-callback-claude";
const SLOT_CODEX = "slot-app-callback-codex";
const EXECUTION_CLAUDE = "exec-app-claude-1";
const TASK_CLAUDE = "task-app-claude-1";
const EXECUTION_CODEX = "exec-app-codex-1";
const TASK_CODEX = "task-app-codex-1";
const EXECUTION_WATCH = "exec-app-watch-1";
const SECRET_CLAUDE = "SECRET-CLAUDE-PROMPT-CONTENT-never-logged";
const SECRET_CODEX = "SECRET-CODEX-PROMPT-CONTENT-never-logged";
const SECRET_WATCH = "SECRET-WATCH-CONTENT-never-logged";

const SERVER_NAME = "pi_review_gate_00000000000000000000000000000000" as NativeMcpServerName;

const PI_WORKER_SETTINGS = Object.freeze({
  enabled: true,
  executorTimeoutMs: 120_000,
  review: { activeReviewers: [] },
  execution: {
    workerResources: { default: { selection: { source: "pi", model: "provider/model-a" }, maxConcurrent: 1 } },
    routes: { execute: [{ resourceId: "default" }], research: [] },
  },
});

const ALLOWED_EVENT_KEYS = new Set([
  "event", "level", "backend", "previous", "current", "outcome", "reason", "kind",
  "sessionId", "conversationId", "previousId", "correlationId", "parentId", "peerId", "ownerId",
  "relayId", "hostRunId", "executionId", "taskId",
  "durationMs", "waitMs", "count", "bytes", "limitBytes", "entries", "limitEntries", "omitted",
  "revision", "exitCode", "attempt", "missed", "observedAt",
]);

interface Scratch {
  readonly root: string;
  readonly agentDir: string;
  readonly workspace: string;
  defer(dispose: () => unknown): void;
}

function ownedScratch(t: { after(fn: () => void | Promise<void>): void }): Scratch {
  const created: string[] = [];
  const disposers: Array<() => unknown> = [];
  t.after(async () => {
    try {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          await dispose();
        } catch {
          // Every later disposer and the owned root removal still run.
        }
      }
    } finally {
      for (const dir of created) rmSync(dir, { recursive: true, force: true });
      assert.equal(created.some((dir) => existsSync(dir)), false, "the owned scratch is removed");
    }
  });
  const raw = mkdtempSync(join(tmpdir(), "prg-app-callback-"));
  created.push(raw);
  const root = realpathSync(raw);
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  mkdirSync(sessionHostStateDir(agentDir), { mode: 0o700 });
  writeFileSync(join(agentDir, "review-gate.json"), JSON.stringify(PI_WORKER_SETTINGS), "utf8");
  return {
    root, agentDir, workspace,
    defer: (dispose) => { disposers.push(dispose); },
  };
}

function makeRun(): { run: NativeMcpLaneRunScope; revoke(): void } {
  const controller = new AbortController();
  let current = true;
  const run: NativeMcpLaneRunScope = Object.freeze({
    signal: controller.signal,
    isCurrent: () => current && !controller.signal.aborted,
  });
  return { run, revoke: () => { current = false; controller.abort(); } };
}

function laneContext(
  identity: { rowId: string; backend: "claude" | "codex"; workspace: string; conversationId: string },
  run: NativeMcpLaneRunScope,
): NativeMcpLaneContext {
  const signal = AbortSignal.any([new AbortController().signal, run.signal]);
  return Object.freeze({ ...identity, signal, isCurrent: () => !signal.aborted && run.isCurrent(), run });
}

function laneBroker() {
  return {
    register() { throw new Error("unused"); },
    registerNativeHookSource() { throw new Error("unused"); },
    registerNativeMcpSource() { throw new Error("unused"); },
    async dispose() {},
  };
}

function fixedOwner(created: NativeManagedConversationOwnerOptions[]) {
  return (options: NativeManagedConversationOwnerOptions) => {
    created.push(options);
    return Object.freeze({
      delegate: Object.freeze({
        listTools: async () => [],
        callTool: async () => undefined,
      }),
      prepare: async () => ({ status: "unavailable" as const, reason: "invalid-state-root" as const }),
    });
  };
}

function armLane(
  scratch: Scratch,
  slots: Readonly<Record<string, string>>,
  overrides: Partial<NativeManagedHostLaneInput> = {},
): { lane: NativeMcpLaneOwner; created: NativeManagedConversationOwnerOptions[] } {
  const created: NativeManagedConversationOwnerOptions[] = [];
  const armed = createNativeManagedHostLane({
    platform: process.platform,
    broker: laneBroker(),
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => slots[rowId],
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: "pi", version: "9.9.9", launchArgs: ["--offline"] },
    testHooks: {
      readOrCreateServerName: () => ({ status: "loaded", serverName: SERVER_NAME }),
      createOwner: fixedOwner(created),
    },
    ...overrides,
  });
  assert.equal(armed.status, "armed");
  if (armed.status !== "armed") throw new Error("the native managed lane did not arm");
  scratch.defer(() => armed.host.drain());
  return { lane: armed.host.lane, created };
}

async function sinkFor(
  lane: { readonly delegate: { listTools(context: NativeMcpLaneContext): Promise<readonly unknown[]> } },
  created: NativeManagedConversationOwnerOptions[],
  identity: { rowId: string; backend: "claude" | "codex"; workspace: string; conversationId: string },
  run: NativeMcpLaneRunScope,
): Promise<ManagedNativeEventSink> {
  await lane.delegate.listTools(laneContext(identity, run));
  const sink = created.at(-1)?.nativeEventSink;
  assert.equal(typeof sink, "function", "the hold received its run-bound sink");
  return sink!;
}

function captureEvents(t: { after(fn: () => void | Promise<void>): void }): ObservedEvent[] {
  const events: ObservedEvent[] = [];
  const unsubscribe = observeApplicationEvents((event) => { events.push(event); });
  t.after(() => unsubscribe());
  return events;
}

function taskEvent(content: string, executionId: string, taskId: string): ManagedNativeEvent {
  return Object.freeze({
    customType: "pi-review-subtask-event",
    kind: "completion",
    executionId,
    taskId,
    state: "landed",
    content,
    diagnostic: undefined,
    delivery: { deliverAs: "steer" as const, triggerTurn: true },
  });
}

function watchEvent(executionId: string, taskId?: string): ManagedNativeEvent {
  return Object.freeze({
    customType: "pi-review-subtask-watch",
    content: SECRET_WATCH,
    executions: Object.freeze([Object.freeze({ executionId, ...(taskId ? { watchTask: { taskId, otherActiveTasks: 1 } } : {}) })]),
    delivery: { deliverAs: "steer" as const, triggerTurn: true },
  }) as unknown as ManagedNativeEvent;
}

function assertMetadataOnly(events: readonly ObservedEvent[], secrets: readonly string[]): void {
  for (const event of events) {
    for (const key of Object.keys(event)) {
      assert.ok(ALLOWED_EVENT_KEYS.has(key), `unexpected event field ${key}`);
    }
    assert.equal(Number.isSafeInteger(event.observedAt), true);
  }
  const text = JSON.stringify(events);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `operational metadata leaked ${JSON.stringify(secret)}`);
  }
}

function terminalFor(events: readonly ObservedEvent[], correlationId: string | undefined): ObservedEvent {
  assert.equal(typeof correlationId, "string");
  const matching = events.filter((event) => event.correlationId === correlationId);
  assert.equal(matching.length, 2, "one attempt and one terminal record for this callback event");
  assert.equal(matching[0]?.event, "callback.attempt");
  assert.equal(matching[0]?.outcome, "started");
  assert.equal(matching[0]?.level, "info");
  assert.equal(matching[0]?.durationMs, undefined, "the attempt record carries no fabricated duration");
  const terminal = matching[1]!;
  assert.ok(terminal.event === "callback.delivery" || terminal.event === "callback.missed", terminal.event);
  assert.equal(Number.isSafeInteger(terminal.durationMs), true);
  assert.ok(Number(terminal.durationMs) >= 0);
  return terminal;
}

function lastAttempt(events: readonly ObservedEvent[], backend: "claude" | "codex"): ObservedEvent {
  const attempts = events.filter((event) => event.event === "callback.attempt" && event.backend === backend);
  const attempt = attempts.at(-1);
  assert.ok(attempt, "the callback attempt was recorded");
  return attempt;
}

function assertIdentifiers(
  event: ObservedEvent,
  expected: { backend: "claude" | "codex"; rowId: string; conversationId: string; executionId?: string; taskId?: string },
): void {
  assert.equal(event.backend, expected.backend);
  assert.equal(event.sessionId, applicationId(expected.rowId));
  assert.equal(event.conversationId, applicationId(expected.conversationId));
  if (expected.executionId !== undefined) assert.equal(event.executionId, applicationId(expected.executionId));
  if (expected.taskId !== undefined) assert.equal(event.taskId, applicationId(expected.taskId));
  assert.match(event.correlationId ?? "", /^[a-f0-9]{24}$/);
}

function claudeSender(
  conversationId: string,
  mode: "sent" | "refused" | "unknown",
): { sender: NativeClaudeInboxSender; revoke(): void } {
  let current = true;
  const minted = createClaudeWindowsBorrowedInboxSendCapability({
    launchId: `launch-${randomUUID()}`,
    sessionId: conversationId,
    claudeVersion: "2.1.337",
    isCurrent: () => current,
    send: async (): Promise<ClaudeWindowsBorrowedInboxOutcome> => {
      if (mode === "sent") return { disposition: "sent_unconfirmed", bytesWritten: 42 };
      if (mode === "refused") return { disposition: "refused", reason: "endpoint_unavailable" };
      return { disposition: "unknown", reason: "disconnected" };
    },
  });
  assert.equal(minted.ok, true);
  if (!minted.ok) throw new Error("the test Claude capability was refused");
  return {
    sender: Object.freeze({ conversationId, capability: minted.capability, isCurrent: () => current }),
    revoke: () => { current = false; },
  };
}

function codexSentResult(): NativeCodexManagedDeliveryResult {
  return Object.freeze({
    route: "composed",
    outcome: Object.freeze({
      route: "busy-steer",
      delivery: "sent-unconfirmed",
      steer: Object.freeze({
        status: "accepted",
        sent: true,
        acceptance: Object.freeze({ threadId: THREAD, turnId: "turn-1", clientUserMessageId: "pi-managed-test" }),
        placement: "unconfirmed",
      }),
    }),
    delivery: "sent-unconfirmed",
    socketClosed: Promise.resolve(),
  });
}

function codexUnknownResult(): NativeCodexManagedDeliveryResult {
  return Object.freeze({
    route: "composed",
    outcome: Object.freeze({ route: "fault", delivery: "unknown" }),
    delivery: "unknown",
    socketClosed: Promise.resolve(),
  });
}

function codexNotDeliveredResult(): NativeCodexManagedDeliveryResult {
  return Object.freeze({
    route: "composed",
    outcome: Object.freeze({ route: "declined", reason: "facts-unknown", delivery: "not-delivered" }),
    delivery: "not-delivered",
    socketClosed: Promise.resolve(),
  });
}

function codexSender(
  conversationId: string,
  outcome: () => NativeCodexManagedDeliveryResult,
): { sender: NativeCodexCallbackSender; revoke(): void } {
  let current = true;
  return {
    sender: Object.freeze({
      conversationId,
      leaseId: "lease-app-callback",
      generation: 1,
      version: "0.171.0",
      isCurrent: () => current,
      deliver: async () => outcome(),
    }),
    revoke: () => { current = false; },
  };
}

test("Claude managed callback events record attempts, sent-unconfirmed, unknown, misses, Watch, degradation and recovery without payload", async (t) => {
  const scratch = ownedScratch(t);
  const events = captureEvents(t);
  const previousPlatform = process.platform;
  setClaudeInboxPlatformForTests("win32");
  t.after(() => setClaudeInboxPlatformForTests(previousPlatform === "win32" ? "win32" : undefined));
  const senders = new Map<string, NativeClaudeInboxSender>();
  const { lane, created } = armLane(scratch, { [ROW_CLAUDE]: SLOT_CLAUDE }, {
    claudeInbox: {
      senderFor: (rowId, conversationId) => rowId === ROW_CLAUDE && conversationId === CONVERSATION
        ? senders.get(rowId)
        : undefined,
      lossFor: (rowId) => rowId === ROW_CLAUDE ? { reason: "no-sender" } : undefined,
    },
  });
  const identity = { rowId: ROW_CLAUDE, backend: "claude" as const, workspace: scratch.workspace, conversationId: CONVERSATION };
  const first = makeRun();
  const sink = await sinkFor(lane, created, identity, first.run);
  const event = taskEvent(SECRET_CLAUDE, EXECUTION_CLAUDE, TASK_CLAUDE);

  // No sender: one positive miss, logged only (the channel had not worked yet).
  await assert.rejects(Promise.resolve(sink(event)), /no current inbox sender/);
  let missed = terminalFor(events, lastAttempt(events, "claude").correlationId);
  assert.equal(missed.event, "callback.missed");
  assert.equal(missed.outcome, "missed");
  assert.equal(missed.reason, "sender-unavailable");
  assert.equal(missed.level, "warn");
  assert.equal(missed.kind, "completion");
  assertIdentifiers(missed, { backend: "claude", rowId: ROW_CLAUDE, conversationId: CONVERSATION, executionId: EXECUTION_CLAUDE, taskId: TASK_CLAUDE });
  assert.equal(events.filter((item) => item.event === "callback.recovery").length, 0, "an unarmed channel opens no episode");

  // Sent but never claimed delivered: outcome `sent`, not `delivered`.
  senders.set(ROW_CLAUDE, claudeSender(CONVERSATION, "sent").sender);
  await sink(event);
  let sent = terminalFor(events, lastAttempt(events, "claude").correlationId);
  assert.equal(sent.event, "callback.delivery");
  assert.equal(sent.outcome, "sent-unconfirmed");
  assert.equal(sent.level, "info");
  assert.equal(sent.reason, undefined);
  assert.equal(sent.kind, "completion");
  assertIdentifiers(sent, { backend: "claude", rowId: ROW_CLAUDE, conversationId: CONVERSATION, executionId: EXECUTION_CLAUDE, taskId: TASK_CLAUDE });
  assert.equal("delivered" in sent, false);

  // Unknown: not a positive miss, and not counted as delivered.
  senders.set(ROW_CLAUDE, claudeSender(CONVERSATION, "unknown").sender);
  await assert.rejects(Promise.resolve(sink(event)), /outcome is unknown/);
  const unknown = terminalFor(events, lastAttempt(events, "claude").correlationId);
  assert.equal(unknown.event, "callback.delivery");
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.reason, "disconnected");
  assert.equal(unknown.level, "warn");
  assertIdentifiers(unknown, { backend: "claude", rowId: ROW_CLAUDE, conversationId: CONVERSATION, executionId: EXECUTION_CLAUDE, taskId: TASK_CLAUDE });

  // Refused by the current sender: positive miss with a fixed mapped reason,
  // and it opens the degraded episode (the channel had worked).
  senders.set(ROW_CLAUDE, claudeSender(CONVERSATION, "refused").sender);
  await assert.rejects(Promise.resolve(sink(event)), /refused the send/);
  const refused = terminalFor(events, lastAttempt(events, "claude").correlationId);
  assert.equal(refused.event, "callback.missed");
  assert.equal(refused.outcome, "failed");
  assert.equal(refused.reason, "unavailable");
  assert.equal(refused.level, "warn");
  const degraded = events.filter((item) => item.event === "callback.recovery" && item.outcome === "disconnected");
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0]!.backend, "claude");
  assert.equal(degraded[0]!.sessionId, applicationId(ROW_CLAUDE));
  assert.equal(degraded[0]!.conversationId, applicationId(CONVERSATION));
  assert.equal(degraded[0]!.reason, "unavailable");
  assert.equal(degraded[0]!.level, "warn");
  assert.equal(degraded[0]!.previous, "connected");
  assert.equal(degraded[0]!.current, "disconnected");

  // Watch checkpoint with no sender: same one-attempt path, metadata association,
  // and it counts in the already open episode without a second degraded record.
  senders.delete(ROW_CLAUDE);
  await assert.rejects(Promise.resolve(sink(watchEvent(EXECUTION_WATCH))), /no current inbox sender/);
  const watchAttempt = lastAttempt(events, "claude");
  assert.equal(watchAttempt.kind, "watch");
  assert.equal(watchAttempt.count, 1);
  assert.equal(watchAttempt.taskId, undefined);
  assert.equal(watchAttempt.executionId, applicationId(EXECUTION_WATCH));
  const watchMissed = terminalFor(events, watchAttempt.correlationId);
  assert.equal(watchMissed.event, "callback.missed");
  assert.equal(watchMissed.outcome, "missed");
  assert.equal(watchMissed.reason, "sender-unavailable");
  assert.equal(watchMissed.kind, "watch");
  assert.equal(watchMissed.executionId, applicationId(EXECUTION_WATCH));
  assert.equal(watchMissed.taskId, undefined);
  assert.equal(events.filter((item) => item.event === "callback.recovery" && item.outcome === "disconnected").length, 1);

  // A later successful send restores the episode once, with the real episode
  // duration and missed count, sharing the episode's correlation id.
  senders.set(ROW_CLAUDE, claudeSender(CONVERSATION, "sent").sender);
  await sink(watchEvent(EXECUTION_WATCH, TASK_CODEX));
  const restoredWatch = terminalFor(events, lastAttempt(events, "claude").correlationId);
  assert.equal(restoredWatch.event, "callback.delivery");
  assert.equal(restoredWatch.outcome, "sent-unconfirmed");
  assert.equal(restoredWatch.kind, "watch");
  assert.equal(restoredWatch.taskId, applicationId(TASK_CODEX), "#867: a task watch names its task");
  const restorations = events.filter((item) => item.event === "callback.recovery" && item.outcome === "recovered");
  assert.equal(restorations.length, 1);
  const restored = restorations[0]!;
  assert.equal(restored.backend, "claude");
  assert.equal(restored.reason, "recovery");
  assert.equal(restored.level, "info");
  assert.equal(restored.previous, "disconnected");
  assert.equal(restored.current, "connected");
  assert.equal(restored.missed, 2);
  assert.equal(restored.correlationId, degraded[0]!.correlationId);
  assert.equal(Number.isSafeInteger(restored.durationMs), true);
  assert.ok(Number(restored.durationMs) >= 0);

  assertMetadataOnly(events, [
    ROW_CLAUDE, SLOT_CLAUDE, CONVERSATION, EXECUTION_CLAUDE, TASK_CLAUDE, EXECUTION_WATCH,
    SECRET_CLAUDE, SECRET_WATCH, scratch.root, "endpoint_unavailable", "endpoint-unavailable",
    "inbox-refused", "no-sender", "no current inbox sender", "run-not-current",
  ]);
});

test("Codex managed callback events record attempts, sent-unconfirmed, unknown, failures, misses, replacement, Watch, degradation and recovery without payload", async (t) => {
  const scratch = ownedScratch(t);
  const events = captureEvents(t);
  const senders = new Map<string, NativeCodexCallbackSender>();
  let handoffAvailable = true;
  let outcome: () => NativeCodexManagedDeliveryResult = codexSentResult;
  const primary = codexSender(THREAD, () => outcome());
  const replacement = codexSender(THREAD, codexSentResult);
  const { lane, created } = armLane(scratch, { [ROW_CODEX]: SLOT_CODEX }, {
    codexCallback: {
      senderFor: (rowId) => rowId === ROW_CODEX ? senders.get(rowId) : undefined,
      lossFor: (rowId) => rowId === ROW_CODEX ? { reason: "no-sender" } : undefined,
      waitForSender: async (rowId, conversationId) => {
        assert.equal(rowId, ROW_CODEX);
        assert.equal(conversationId, THREAD);
        if (!handoffAvailable) return;
        handoffAvailable = false;
        senders.set(ROW_CODEX, primary.sender);
        await new Promise((resolve) => setTimeout(resolve, 25));
      },
    },
  });
  const identity = { rowId: ROW_CODEX, backend: "codex" as const, workspace: scratch.workspace, conversationId: THREAD };
  const first = makeRun();
  // Obtain the sink with no sender present: no health episode is armed yet.
  const sink = await sinkFor(lane, created, identity, first.run);
  const event = taskEvent(SECRET_CODEX, EXECUTION_CODEX, TASK_CODEX);

  // First event waits for the trusted handoff, then makes one attempt. The wait
  // is real and reported as waitMs only on the terminal record.
  await Promise.all([sink(event), sink(watchEvent(EXECUTION_WATCH))]);
  assert.deepEqual(events.filter(item => item.backend === "codex" && item.event !== "callback.recovery").map(item => item.event),
    ["callback.attempt", "callback.delivery", "callback.attempt", "callback.delivery"],
    "a second attempt starts only after the first one has settled");
  const sent = terminalFor(events, events.find(item => item.event === "callback.attempt")?.correlationId);
  assert.equal(sent.event, "callback.delivery");
  assert.equal(sent.outcome, "sent-unconfirmed");
  assert.equal(sent.level, "info");
  assert.equal(sent.kind, "completion");
  assert.equal(Number.isSafeInteger(sent.waitMs), true);
  assert.ok(Number(sent.waitMs) >= 10, "the trusted wait duration is real");
  assertIdentifiers(sent, { backend: "codex", rowId: ROW_CODEX, conversationId: THREAD, executionId: EXECUTION_CODEX, taskId: TASK_CODEX });
  const firstAttempt = events.find((item) => item.event === "callback.attempt" && item.correlationId === sent.correlationId);
  assert.equal(firstAttempt?.waitMs, undefined);

  // Watch checkpoint sends through the same pinned sender and carries Watch kind/count/execution metadata.
  const watchAttempt = lastAttempt(events, "codex");
  assert.equal(watchAttempt.kind, "watch");
  assert.equal(watchAttempt.count, 1);
  assert.equal(watchAttempt.executionId, applicationId(EXECUTION_WATCH));
  const watchSent = terminalFor(events, watchAttempt.correlationId);
  assert.equal(watchSent.event, "callback.delivery");
  assert.equal(watchSent.outcome, "sent-unconfirmed");
  assert.equal(watchSent.kind, "watch");
  assert.equal(watchSent.taskId, undefined);

  // Unknown: not delivered, not a miss, no degradation transition.
  outcome = codexUnknownResult;
  await assert.rejects(Promise.resolve(sink(event)), /outcome is unknown/);
  const unknown = terminalFor(events, lastAttempt(events, "codex").correlationId);
  assert.equal(unknown.event, "callback.delivery");
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.reason, "error");
  assert.equal(unknown.level, "warn");
  assertIdentifiers(unknown, { backend: "codex", rowId: ROW_CODEX, conversationId: THREAD, executionId: EXECUTION_CODEX, taskId: TASK_CODEX });

  // A positive not-delivered result: missed/failed with mapped reason, opening degradation.
  outcome = codexNotDeliveredResult;
  await assert.rejects(Promise.resolve(sink(event)), /was not delivered/);
  const notDelivered = terminalFor(events, lastAttempt(events, "codex").correlationId);
  assert.equal(notDelivered.event, "callback.missed");
  assert.equal(notDelivered.outcome, "failed");
  assert.equal(notDelivered.reason, "incomplete");
  assert.equal(notDelivered.level, "warn");
  let degraded = events.filter((item) => item.event === "callback.recovery" && item.outcome === "disconnected");
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0]!.backend, "codex");
  assert.equal(degraded[0]!.reason, "incomplete");
  assert.equal(degraded[0]!.sessionId, applicationId(ROW_CODEX));
  assert.equal(degraded[0]!.conversationId, applicationId(THREAD));

  // Missing sender: another positive miss inside the same episode, no second degraded record.
  senders.delete(ROW_CODEX);
  await assert.rejects(Promise.resolve(sink(event)), /no current verified callback sender/);
  const absent = terminalFor(events, lastAttempt(events, "codex").correlationId);
  assert.equal(absent.event, "callback.missed");
  assert.equal(absent.outcome, "missed");
  assert.equal(absent.reason, "sender-unavailable");
  assert.equal(events.filter((item) => item.event === "callback.recovery" && item.outcome === "disconnected").length, 1);

  // The same pinned sender returns: sent-unconfirmed restores the episode once.
  outcome = codexSentResult;
  senders.set(ROW_CODEX, primary.sender);
  await sink(event);
  const restoredSent = terminalFor(events, lastAttempt(events, "codex").correlationId);
  assert.equal(restoredSent.event, "callback.delivery");
  assert.equal(restoredSent.outcome, "sent-unconfirmed");
  let restorations = events.filter((item) => item.event === "callback.recovery" && item.outcome === "recovered");
  assert.equal(restorations.length, 1);
  assert.equal(restorations[0]!.reason, "recovery");
  assert.equal(restorations[0]!.missed, 2);
  assert.equal(restorations[0]!.correlationId, degraded[0]!.correlationId);
  assert.equal(Number.isSafeInteger(restorations[0]!.durationMs), true);

  // A different sender after pinning is never targeted: a positive miss with a
  // fixed `replaced` reason, opening a fresh episode.
  senders.set(ROW_CODEX, replacement.sender);
  await assert.rejects(Promise.resolve(sink(event)), /no current verified callback sender/);
  const replaced = terminalFor(events, lastAttempt(events, "codex").correlationId);
  assert.equal(replaced.event, "callback.missed");
  assert.equal(replaced.outcome, "missed");
  assert.equal(replaced.reason, "replaced");
  degraded = events.filter((item) => item.event === "callback.recovery" && item.outcome === "disconnected");
  assert.equal(degraded.length, 2);
  assert.equal(degraded[1]!.reason, "replaced");

  // Returning the pinned sender recovers the second episode once.
  senders.set(ROW_CODEX, primary.sender);
  await sink(event);
  restorations = events.filter((item) => item.event === "callback.recovery" && item.outcome === "recovered");
  assert.equal(restorations.length, 2);
  assert.equal(restorations[1]!.missed, 1);
  assert.equal(restorations[1]!.correlationId, degraded[1]!.correlationId);
  assert.equal(Number.isSafeInteger(restorations[1]!.durationMs), true);
  assert.ok(Number(restorations[1]!.durationMs) >= 0);

  assertMetadataOnly(events, [
    ROW_CODEX, SLOT_CODEX, THREAD, EXECUTION_CODEX, TASK_CODEX, EXECUTION_WATCH,
    SECRET_CODEX, SECRET_WATCH, scratch.root,
    "facts-unknown", "not-delivered", "sender-replaced", "delivery-unknown",
    "no current verified callback sender", "was not delivered", "outcome is unknown",
  ]);
});
