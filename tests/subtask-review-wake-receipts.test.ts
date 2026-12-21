/**
 * #1214: Pi subtask outcome receipts. A completion or failure sent to Pi stays
 * pending until its own custom message is injected and a later assistant
 * response finishes normally.
 *
 * EVIDENCE SCOPE: the real `WakeDelivery` with an in-memory environment and a
 * fake Pi `sendMessage`. No Pi host, controller, process, or filesystem is
 * used, so nothing is left behind.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { BackgroundTaskRecord, BackgroundTaskState } from "../src/execution/task-state";
import { WakeDelivery, type ManagedNativeEvent, type WakeDeliveryEnv } from "../src/execution/wake-delivery";

type Sent = { message: Record<string, unknown>; options: unknown };
type Harness = {
  wakes: WakeDelivery;
  sent: Sent[];
  notices: string[];
  /** Runs inside the synchronous sendMessage call. */
  onSend?: (message: Record<string, unknown>) => void;
};

function taskOf(taskId: string, state: BackgroundTaskState = "landed"): BackgroundTaskRecord {
  return { taskId, state, generation: 1, definition: { title: taskId }, activity: [] } as unknown as BackgroundTaskRecord;
}

function harness(tasks: BackgroundTaskRecord[], overrides: Partial<WakeDeliveryEnv> = {}, noisy = false): Harness {
  const group = { executionId: "exec-1", kind: "execute", revision: 1, tasks } as unknown as BackgroundExecutionGroup;
  const config = normalizeConfig({ enabled: true, execution: { subtaskNotifications: noisy ? "noisy" : "quiet" } });
  const h = { sent: [], notices: [] } as unknown as Harness;
  h.wakes = new WakeDelivery({
    config: () => config,
    pi: () => ({
      sendMessage(message: Record<string, unknown>, options: unknown) {
        h.sent.push({ message, options });
        h.onSend?.(message);
      },
    }),
    notify: (message) => { h.notices.push(message); },
    groupOf: (taskId) => tasks.some((task) => task.taskId === taskId) ? group : undefined,
    schedulingSnapshot: () => ({}) as never,
    inspect: () => { throw new Error("unused"); },
    gateForTask: () => undefined,
    ...overrides,
  });
  return h;
}

/** The transcript message Pi builds from a custom send, as a detached copy. */
const injected = (sent: Sent | Record<string, unknown>): unknown =>
  ({ role: "custom", timestamp: 1, ...structuredClone(("message" in sent ? sent.message : sent) as Record<string, unknown>) });
const response = (stopReason?: string): unknown => ({ role: "assistant", content: [], stopReason });

test("a completion stays pending while queued and while injected, until a normal response", async () => {
  for (const stopReason of ["stop", "toolUse", "length"]) {
    const task = taskOf("a");
    const h = harness([task]);
    assert.deepEqual(h.wakes.pendingReviewWakes(), []);
    await h.wakes.wake(task, "completion", "Task a landed.");
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], "queued");
    h.wakes.observeReviewWake(injected(h.sent[0]!));
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], "injection is not processing");
    h.wakes.observeReviewResponse(response(stopReason));
    assert.deepEqual(h.wakes.pendingReviewWakes(), [], stopReason);

    // Tracking adds no send and leaves the payload and options as they were.
    assert.equal(h.sent.length, 1);
    assert.deepEqual(Object.keys(h.sent[0]!.message).sort(), ["content", "customType", "details", "display"]);
    assert.deepEqual(h.sent[0]!.message.details, { executionId: "exec-1", taskId: "a", state: "landed", diagnostic: undefined });
    assert.deepEqual(h.sent[0]!.options, { deliverAs: "steer", triggerTurn: true });
    assert.deepEqual(h.notices, []);
  }
});

test("later responses and unrelated guidance never consume a completion that was not injected", async () => {
  const task = taskOf("a");
  const h = harness([task]);
  await h.wakes.wake(task, "completion", "Task a landed.");
  h.wakes.observeReviewResponse(response("stop"));
  h.wakes.observeReviewWake({ role: "user", content: "carry on with something else" });
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  assert.equal(h.sent.length, 1, "nothing is re-sent");
});

test("a dequeued completion can be recovered by inspecting its result and finishing a response", async () => {
  const task = taskOf("a");
  const h = harness([task]);
  await h.wakes.wake(task, "completion", "Task a landed.");
  // Escape removed the queued message before message_start.
  h.wakes.observeReviewResponse(response("aborted"));
  const details = { action: "inspect", executionId: "exec-1", revision: 1, tasks: [task] };
  const result = { role: "toolResult", toolName: "SubtasksInspect", isError: false, details };
  for (const other of [{ ...result, isError: true }, { ...result, details: { ...details, revision: 0 } },
    { ...result, details: { ...details, tasks: [taskOf("b")] } }, { ...result, details: { ...details, executionId: "other" } }]) {
    h.wakes.observeReviewResponse(other);
    h.wakes.observeReviewResponse(response("stop"));
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  }
  h.wakes.observeReviewResponse(result);
  h.wakes.observeReviewResponse(response("aborted"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
  assert.equal(h.sent.length, 1);
});

test("only the exact custom message proves injection", async () => {
  const task = taskOf("a");
  const h = harness([task]);
  await h.wakes.wake(task, "completion", "Task a landed.");
  const exact = injected(h.sent[0]!) as Record<string, any>;
  const mismatches: unknown[] = [
    undefined, null, "a", {}, [],
    { ...exact, role: "user" },
    { ...exact, customType: "pi-review-subtask-watch" },
    { ...exact, content: "Task a is running." },
    { ...exact, details: undefined },
    { ...exact, details: { ...exact.details, taskId: "b" } },
    { ...exact, details: { ...exact.details, executionId: "exec-2" } },
    { ...exact, details: { ...exact.details, state: "failed" } },
  ];
  for (const message of mismatches) {
    h.wakes.observeReviewWake(message);
    h.wakes.observeReviewResponse(response("stop"));
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], JSON.stringify(message));
  }
  h.wakes.observeReviewWake(exact);
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
});

test("aborted, failed, unknown, and non-assistant messages leave an injected failure pending", async () => {
  const task = taskOf("a", "failed");
  const h = harness([task]);
  await h.wakes.wake(task, "failure", "Task a failed: synthetic");
  h.wakes.observeReviewWake(injected(h.sent[0]!));
  for (const message of [response("aborted"), response("error"), response(), undefined, { role: "user", stopReason: "stop" }]) {
    h.wakes.observeReviewResponse(message);
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  }
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
});

test("jobs are tracked independently, and two outcomes of one task need two injections", async () => {
  const a = taskOf("a");
  const b = taskOf("b");
  const h = harness([a, b]);
  await h.wakes.wake(a, "completion", "Task a landed.");
  await h.wakes.wake(b, "completion", "Task b landed.");
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a", "b"]);
  h.wakes.observeReviewWake(injected(h.sent[1]!));
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], "b was processed; a is still queued");

  // The same bytes twice: each injected copy advances one receipt.
  await h.wakes.wake(a, "completion", "Task a landed.");
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], "ids are deduplicated");
  h.wakes.observeReviewWake(injected(h.sent[0]!));
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  h.wakes.observeReviewWake(injected(h.sent[2]!));
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
});

test("a refused send clears only its own receipt and keeps the existing diagnostic", async () => {
  const a = taskOf("a");
  const b = taskOf("b", "failed");
  const h = harness([a, b]);
  await h.wakes.wake(a, "completion", "Task a landed.");
  h.onSend = () => {
    assert.deepEqual(h.wakes.pendingReviewWakes(), ["a", "b"], "marked before the send");
    throw new Error("pi offline");
  };
  await h.wakes.wake(b, "failure", "Task b failed: synthetic");
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
  assert.deepEqual(h.notices, ["review gate: task notification could not be delivered: pi offline"]);
  assert.equal(h.sent.length, 2, "never retried");
});

test("a host may inject, respond, or throw inside the synchronous send", async () => {
  const task = taskOf("a");
  const h = harness([task]);
  h.onSend = (message) => {
    h.wakes.observeReviewWake(injected(message));
    h.wakes.observeReviewResponse(response("stop"));
  };
  await h.wakes.wake(task, "completion", "Task a landed.");
  assert.deepEqual(h.wakes.pendingReviewWakes(), [], "processed before sendMessage returned");

  h.onSend = (message) => {
    h.wakes.observeReviewWake(injected(message));
    throw new Error("late throw");
  };
  await h.wakes.wake(task, "completion", "Task a landed.");
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"], "injected before the throw, so still awaiting a response");
  h.wakes.observeReviewResponse(response("stop"));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
});

test("clearing drops queued and injected receipts, and late observations cannot revive them", async () => {
  const a = taskOf("a");
  const b = taskOf("b");
  const h = harness([a, b]);
  await h.wakes.wake(a, "completion", "Task a landed.");
  await h.wakes.wake(b, "completion", "Task b landed.");
  h.wakes.observeReviewWake(injected(h.sent[0]!));
  const before = h.wakes.pendingReviewWakes();
  h.wakes.clearReviewWakes();
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
  assert.deepEqual(before, ["a", "b"], "an earlier reading is a snapshot");
  h.wakes.observeReviewWake(injected(h.sent[1]!));
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
  await h.wakes.wake(b, "completion", "Task b landed again.");
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["b"], "tracking continues after a clear");
});

test("a receipt starts at the send, not while the wake waits behind a launch notice", async () => {
  const task = taskOf("a");
  const h = harness([task]);
  let release!: () => void;
  h.wakes.setLaunchNoticeGate("exec-1", new Promise<void>((resolve) => { release = resolve; }));
  const wake = h.wakes.wake(task, "completion", "Task a landed.");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.wakes.pendingReviewWakes(), []);
  release();
  await wake;
  assert.deepEqual(h.wakes.pendingReviewWakes(), ["a"]);
});

test("state, attention, suppressed, native, and no-Pi outcomes create no receipt", async () => {
  const running = taskOf("a", "running");
  const noisy = harness([running], {}, true);
  await noisy.wakes.wake(running, "state", "RUNNING");
  await noisy.wakes.wake(running, "attention", "Task a is blocked.");
  assert.equal(noisy.sent.length, 2, "both notices are still delivered");
  assert.deepEqual(noisy.wakes.pendingReviewWakes(), []);

  const task = taskOf("a");
  const suppressed = harness([task]);
  suppressed.wakes.retireWakeWatch(task, "completion");
  assert.equal(suppressed.sent.length, 0);
  assert.deepEqual(suppressed.wakes.pendingReviewWakes(), []);

  const events: ManagedNativeEvent[] = [];
  const native = harness([task], { nativeEventSink: () => (event) => { events.push(event); } });
  await native.wakes.wake(task, "completion", "Task a landed.");
  assert.equal(events.length, 1);
  assert.equal(native.sent.length, 0);
  assert.deepEqual(native.wakes.pendingReviewWakes(), []);

  const headless = harness([task], { pi: () => undefined });
  await headless.wakes.wake(task, "completion", "Task a landed.");
  assert.equal(headless.notices.length, 1);
  assert.deepEqual(headless.wakes.pendingReviewWakes(), []);
});
