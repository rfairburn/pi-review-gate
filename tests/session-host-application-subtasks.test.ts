/**
 * #1309: subtask transitions and Pi callback delivery in the application log.
 *
 * EVIDENCE SCOPE: the real controller, lifecycle runners, Git capture/landing,
 * and `WakeDelivery`, with a deterministic Node child as the executor and a
 * fake Pi `sendMessage`. No provider, Pi process, native lane, or log file is
 * used. Every controller is shut down and every scratch repository removed.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";
import type { ApplicationSession } from "../src/execution/application-log";
import { BackgroundExecutionController, type BackgroundInspection, type BackgroundTaskRecord } from "../src/execution/background-controller";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { BackgroundTaskKind, BackgroundTaskState } from "../src/execution/task-state";
import { WakeDelivery, type ManagedNativeEvent, type WakeDeliveryEnv } from "../src/execution/wake-delivery";
import { applicationId, observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import { createState } from "../src/state";
import { boundedScalingConfig, controllerInternals, initGitRepo, waitFor } from "./helpers/background-controller-fixtures";

const SECRET = "SENTINEL_private_4c1d";
type Sent = { content: string; details: Record<string, unknown> };

function observe(t: TestContext): ObservedEvent[] {
  const events: ObservedEvent[] = [];
  t.after(observeApplicationEvents((event) => { events.push(event); }));
  return events;
}

const states = (events: ObservedEvent[]) => events.filter((event) => event.event === "subtask.state");
const callbacks = (events: ObservedEvent[]) => events.filter((event) => event.event.startsWith("callback."));
const outline = (events: ObservedEvent[]) => callbacks(events).map(({ event, outcome, reason }) => [event, outcome, ...(reason ? [reason] : [])].join(" "));

/** Every record is closed labels, hashed ids, and finite numbers: no content. */
function assertNoContent(events: ObservedEvent[], ...raw: string[]): void {
  const text = JSON.stringify(events);
  for (const value of [SECRET, ...raw]) assert.equal(text.includes(value), false, `the log must not contain ${value}`);
  for (const event of events) {
    for (const [key, value] of Object.entries(event)) {
      if (typeof value === "number") assert.ok(Number.isFinite(value), key);
      else if (key.endsWith("Id")) assert.match(value as string, /^[a-f0-9]{24}$/, key);
      else assert.match(value as string, /^[a-z_.-]+$/, key);
    }
  }
}

async function scenario(t: TestContext, options: {
  script?: string[];
  sendMessage?: (message: Sent) => void;
  session?: () => ApplicationSession | undefined;
  native?: (event: ManagedNativeEvent) => void;
}): Promise<{ root: string; controller: BackgroundExecutionController; start(kind?: BackgroundTaskKind): Promise<BackgroundInspection>; successor(session: ApplicationSession): BackgroundExecutionController }> {
  const root = await mkdtemp(join(tmpdir(), "pi-review-application-subtasks-"));
  const controllers: BackgroundExecutionController[] = [];
  t.after(async () => {
    try {
      for (const controller of controllers) await controller.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await initGitRepo(root);
  let config = boundedScalingConfig();
  if (options.script) {
    const executor = join(root, "executor.cjs");
    await writeFile(executor, options.script.join("\n"), "utf8");
    config = normalizeConfig({
      enabled: true,
      review: { activeReviewers: [] },
      externalAgents: { fake: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: [executor] } } },
      execution: {
        // These assertions isolate lifecycle callbacks, not the binary
        // adapter's separate messaging-unavailable notice at launch.
        workerMessages: false,
        maxWorkers: 1,
        workerResources: { default: { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [{ resourceId: "default" }] },
      },
    });
  }
  const create = (session?: () => ApplicationSession | undefined) => {
    const controller = new BackgroundExecutionController({
      pi: options.native ? undefined : { sendMessage: options.sendMessage ?? (() => undefined) },
      config, state: createState(), cwd: () => root,
      ...(session ? { applicationSession: session } : {}),
      ...(options.native ? { nativeEventSink: options.native } : {}),
    });
    controllers.push(controller);
    return controller;
  };
  const controller = create(options.session);
  return {
    root,
    controller,
    start: (kind = "execute") => controller.start([{ title: SECRET, instructions: SECRET, acceptanceCriteria: [SECRET] }], kind),
    successor: (session) => create(() => session),
  };
}

const LANDS = [
  "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
  "fs.writeFileSync('landed.txt','landed\\n');",
  "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
  `console.log(JSON.stringify({type:'assistant',text:'${SECRET}'}));`,
  "});",
];
const FAILS = [`process.stdin.resume();process.stdin.on('end',()=>{console.error('${SECRET}');process.exit(3);});`];

for (const { kind, final } of [{ kind: "execute", final: "landed" }, { kind: "inplace", final: "reported" }] as const) {
  test(`a real ${kind} task logs each recorded transition once, through delivery`, async (t) => {
    const events = observe(t);
    const sent: Sent[] = [];
    const { root, controller, start } = await scenario(t, {
      script: LANDS, sendMessage: (message) => { sent.push(message); }, session: () => ({ conversationId: "conversation-1" }),
    });
    const { executionId, tasks } = await start(kind);
    const taskId = tasks[0]!.taskId;
    await waitFor(() => sent.length > 0, 30_000);

    const task = controllerInternals(controller).groups.get(executionId)!.tasks[0]!;
    assert.equal(task.state, final);
    const logged = states(events);
    assert.deepEqual(logged.map((event) => event.current), task.stateHistory!.map((entry) => entry.state));
    assert.deepEqual(logged.slice(1).map((event) => event.previous), logged.slice(0, -1).map((event) => event.current));
    const at = task.stateHistory!.map((entry) => Date.parse(entry.at));
    assert.deepEqual(logged.slice(1).map((event) => event.durationMs), at.slice(1).map((value, index) => value - at[index]!));

    const launches = events.filter((event) => event.event === "subtask.launch");
    assert.equal(launches.length, 1);
    assert.deepEqual([launches[0]!.outcome, launches[0]!.reason, launches[0]!.kind, launches[0]!.count], ["started", "initial", kind, 1]);
    for (const event of events) {
      assert.equal(event.executionId, applicationId(executionId));
      assert.equal(event.taskId, applicationId(taskId));
      assert.equal(event.conversationId, applicationId("conversation-1"));
    }

    // Handed to Pi is not delivered until Pi injects the exact message.
    const outcome = () => outline(events).filter((line) => !line.endsWith("disabled"));
    assert.deepEqual(outcome(), ["callback.attempt started", "callback.delivery sent"]);
    controller.observeReviewWake({ role: "custom", customType: "pi-review-subtask-event", ...sent[0]! });
    assert.deepEqual(outcome(), ["callback.attempt started", "callback.delivery sent", "callback.receipt delivered"]);
    assert.equal(new Set(callbacks(events).filter((event) => event.kind === "completion").map((event) => event.correlationId)).size, 1);
    assertNoContent(events, root, taskId, executionId, "landed.txt");
  });
}

test("a failed executor and a refused Pi send log their reasons without the error text", async (t) => {
  const events = observe(t);
  let attempts = 0;
  const { root, controller, start } = await scenario(t, { script: FAILS, sendMessage: () => { attempts += 1; throw new Error(SECRET); } });
  const { executionId } = await start();
  await waitFor(() => attempts > 0, 30_000);
  const last = states(events).at(-1)!;
  assert.equal(last.current, controller.inspect(executionId).tasks[0]!.state);
  assert.ok(last.current === "failed" || last.current === "paused_recoverable", last.current);
  assert.equal(last.reason, "executor");
  assert.equal(last.level, last.current === "failed" ? "error" : "warn");
  assert.deepEqual(outline(events).filter((line) => !line.endsWith("disabled")), ["callback.attempt started", "callback.delivery failed delivery-failed"]);
  assertNoContent(events, root);
});

test("native transitions carry the row and conversation, and native callbacks are left to the lane", async (t) => {
  const events = observe(t);
  const received: ManagedNativeEvent[] = [];
  const session = { backend: "claude", sessionId: "row-1", conversationId: "native-1" } as const;
  const { start, controller } = await scenario(t, { script: LANDS, session: () => session, native: (event) => { received.push(event); } });
  const { executionId } = await start();
  controller.watch(executionId, 60_000);
  await waitFor(() => received.length > 0, 30_000);
  assert.equal(states(events).at(-1)!.current, "landed");
  assert.deepEqual(outline(events).filter(line => !line.endsWith("disabled")), [
    "callback.attempt deferred watch", "callback.missed cancelled superseded",
  ]);
  for (const event of events) {
    assert.deepEqual([event.backend, event.sessionId, event.conversationId], ["claude", applicationId("row-1"), applicationId("native-1")]);
  }
});

test("interrupt, shutdown, and restore are logged under the conversation that owned them", async (t) => {
  const events = observe(t);
  let conversationId = "first";
  const { controller, start, successor } = await scenario(t, { session: () => ({ conversationId }) });
  const interrupted = await start();
  await controller.interrupt({ executionId: interrupted.executionId, taskId: interrupted.tasks[0]!.taskId, mode: "interrupt_as_failure", instructionId: "i-1", actor: "user" });
  const kept = await start();
  // A reader that moved on must not relabel work attached before it did.
  conversationId = "second";
  const associations = controller.associations();
  await controller.shutdown();
  await successor({ conversationId: "restored" }).restore(associations);

  const trail = (id: string) => states(events).filter((event) => event.executionId === applicationId(id))
    .map((event) => [event.previous, event.current, event.reason, event.conversationId]);
  const [first, restored] = [applicationId("first"), applicationId("restored")];
  assert.deepEqual(trail(interrupted.executionId), [
    [undefined, "queued", "create", first], ["queued", "interrupted", "interrupted", first],
  ]);
  assert.deepEqual(trail(kept.executionId), [
    [undefined, "queued", "create", first], ["queued", "stopped_for_application_exit", "shutdown", first],
    ["stopped_for_application_exit", "queued", "restore", restored],
  ]);
  assertNoContent(events);
});

function taskOf(state: BackgroundTaskState): BackgroundTaskRecord {
  return { taskId: "task-1", state, generation: 1, definition: { title: SECRET }, activity: [] } as unknown as BackgroundTaskRecord;
}

function delivery(task: BackgroundTaskRecord, overrides: Partial<WakeDeliveryEnv> = {}): { wakes: WakeDelivery; sent: Sent[] } {
  const group = { executionId: "exec-1", kind: "execute", revision: 1, tasks: [task] } as unknown as BackgroundExecutionGroup;
  const sent: Sent[] = [];
  const wakes = new WakeDelivery({
    config: () => normalizeConfig({ enabled: true }),
    pi: () => ({ sendMessage: (message: Sent) => { sent.push(message); } }),
    groupOf: () => group,
    schedulingSnapshot: () => ({ activeWorkers: 0, workerLimit: 1, queued: 0, running: 0 }) as unknown as ReturnType<WakeDeliveryEnv["schedulingSnapshot"]>,
    inspect: () => ({ executionId: "exec-1", activeCount: 1, tasks: [] }) as unknown as BackgroundInspection,
    gateForTask: () => undefined,
    ...overrides,
  });
  return { wakes, sent };
}

test("an unproved send is never called delivered: it is recovered by inspection or unknown when dropped", async (t) => {
  const events = observe(t);
  const task = taskOf("landed");
  const { wakes } = delivery(task);
  await wakes.wake(task, "completion", SECRET);
  wakes.observeReviewResponse({ role: "toolResult", toolName: "SubtasksInspect", isError: false, details: { action: "inspect", executionId: "exec-1", revision: 1, tasks: [{ taskId: "task-1" }] } });
  wakes.clearReviewWakes();
  await wakes.wake(task, "completion", SECRET);
  wakes.observeReviewResponse({ role: "assistant", stopReason: "stop" });
  wakes.clearReviewWakes("shutdown");
  assert.deepEqual(outline(events), [
    "callback.attempt started", "callback.delivery sent", "callback.recovery recovered snapshot",
    "callback.attempt started", "callback.delivery sent", "callback.receipt unknown shutdown",
  ]);
  assertNoContent(events);
});

test("an inline Pi receipt and subsequent send exception are distinct observations, not two delivery outcomes", async t => {
  const events = observe(t);
  const task = taskOf("landed");
  const { wakes } = delivery(task, { pi: () => ({ sendMessage(message: Sent) {
    wakes.observeReviewWake({ role: "custom", ...message });
    throw new Error(SECRET);
  } }) });
  await wakes.wake(task, "completion", SECRET);
  assert.deepEqual(outline(events), ["callback.attempt started", "callback.receipt delivered", "callback.delivery partial delivery-failed"]);
  assert.equal(new Set(callbacks(events).map(event => event.correlationId)).size, 1);
  assertNoContent(events);
});

test("callbacks that never reach Pi say why, and the original error still propagates", async (t) => {
  const events = observe(t);
  const task = taskOf("landed");
  const fault = new Error(SECRET);
  const { wakes, sent } = delivery(task, { faults: () => ({ wake: () => { throw fault; } }) });
  await assert.rejects(wakes.wake(task, "completion", SECRET), (error) => error === fault);
  const quiet = delivery(task);
  await quiet.wakes.wake(task, "state", SECRET);
  await quiet.wakes.wake(task, "attention", SECRET);
  const absent = delivery(task, { pi: () => undefined, applicationSession: () => ({ backend: "codex", sessionId: "row-2" }),
    notify: async () => { throw fault; } });
  await assert.rejects(absent.wakes.wake(task, "completion", SECRET), error => error === fault);
  assert.equal(sent.length + quiet.sent.length, 0);
  assert.deepEqual(outline(events), ["callback.missed failed error", "callback.attempt skipped disabled", "callback.missed skipped superseded",
    "callback.missed unavailable sender-unavailable"]);
  assert.equal(events.at(-1)?.backend, "codex");
  assertNoContent(events);
});

test("a watch logs arming, replacement, delivery, and every reason it can be missed", async (t) => {
  const events = observe(t);
  const task = taskOf("running");
  let activeCount = 1;
  const { wakes, sent } = delivery(task, {
    inspect: () => ({ executionId: "exec-1", activeCount, tasks: [] }) as unknown as BackgroundInspection,
  });
  const take = () => outline(events.splice(0));
  wakes.armWatch("exec-1", 60_000);
  wakes.armWatch("exec-1", 1);
  await waitFor(() => sent.length === 1);
  const ids = callbacks(events).map(event => event.correlationId);
  assert.ok(ids[0] && ids[2] && ids[0] !== ids[2]);
  assert.deepEqual(ids, [ids[0], ids[0], ids[2], ids[2], ids[2]]);
  assert.deepEqual(take(), [
    "callback.attempt deferred watch", "callback.missed cancelled replaced", "callback.attempt deferred watch",
    "callback.attempt started", "callback.delivery sent",
  ]);
  activeCount = 0;
  wakes.armWatch("exec-1", 1);
  await waitFor(() => events.length === 2);
  assert.deepEqual(take(), ["callback.attempt deferred watch", "callback.missed skipped superseded"]);
  wakes.armWatch("exec-1", 60_000);
  wakes.retireWakeWatch(taskOf("landed"), "completion");
  wakes.armWatch("exec-1", 60_000);
  wakes.clearWatches("shutdown");
  wakes.clearWatches("shutdown");
  assert.deepEqual(take(), [
    "callback.attempt deferred watch", "callback.missed cancelled superseded",
    "callback.attempt deferred watch", "callback.missed cancelled shutdown",
  ]);
  assert.equal(sent.length, 1);
  // #867: a task watch names its task; a group watch names none.
  wakes.armWatch("exec-1", 60_000);
  wakes.armWatch("exec-1", 60_000, undefined, "task-2");
  assert.deepEqual(callbacks(events).map(event => typeof event.taskId), ["undefined", "string"]);
  wakes.clearWatches("shutdown");
});
