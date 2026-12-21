// #1214: the Pi adapter's use of the shared review-readiness controller. The
// review core is replaced at its module boundary so each test places a
// background change at one exact point of the coordinator's own sequence.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { BackgroundShellController, BackgroundShellJobSnapshot, BackgroundShellLifecycleEvent } from "../src/background-shell";
import { createReviewTurnCoordinator } from "../src/activation/review-turn";
import { registerCommands } from "../src/commands";
import { queueModelDelivery } from "../src/durable-delivery";
import * as review from "../src/review";
import type { ReviewRunInput, ReviewRunOutput } from "../src/review";
import { createReviewCancellationCoordinator } from "../src/review-cancellation";
import { rememberReviewCheckpointFailure, reviewCheckpointFailureFor } from "../src/review-checkpoint-failure";
import * as transmissionPass from "../src/review-transmission-pass";
import { createState, rememberUserRequest } from "../src/state";
import * as transmission from "../src/transmission";
import { fakeNeedsChangesConfig } from "./helpers";

function fakeShell() {
  let revision = 0;
  let running: BackgroundShellJobSnapshot[] = [];
  let exitWakes: BackgroundShellJobSnapshot[] = [];
  const listeners = new Set<(event: BackgroundShellLifecycleEvent) => void>();
  const publish = (type: "started" | "settled", job: BackgroundShellJobSnapshot, exitWakeScheduled = false) => {
    revision += 1;
    for (const listener of listeners) listener({ type, revision, job, running: [...running], exitWakeScheduled });
  };
  const controller: BackgroundShellController = {
    snapshot: () => ({ revision, running: [...running] }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    pendingExitWakes: () => [...exitWakes],
    startLiveness: () => ({ state: "inactive" }),
  };
  return {
    controller,
    start(id: string, label: string) {
      const job = { id, label };
      running.push(job);
      publish("started", job);
    },
    settle(id: string, exitWake: boolean) {
      const job = running.find((candidate) => candidate.id === id)!;
      running = running.filter((candidate) => candidate !== job);
      if (exitWake) exitWakes.push(job);
      publish("settled", job, exitWake);
    },
    consumeExitWakes() { exitWakes = []; },
  };
}

type Task = { taskId: string; kind: string; title: string; state: string };

function fixture(t: TestContext, options: { shell?: boolean } = {}) {
  const shell = fakeShell();
  const state = createState();
  rememberUserRequest(state, "implement the change");
  const window = state.reviewWindow!;
  const baseline = { kind: "tool" as const, cwd: process.cwd(), capturedAt: new Date().toISOString() };
  window.baseline = baseline;
  const config = { ...fakeNeedsChangesConfig(), maxCorrectionCycles: 3 };
  const notices: string[] = [];
  const wakes: string[] = [];
  const sent: string[] = [];
  const tasks: Task[] = [];
  const results: string[] = [];
  const activity: { revision: number | undefined } = { revision: 1 };
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    ui: { notify(message: string) { notices.push(message); } },
    notify(message: string) { notices.push(message); },
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command.handler); },
    sendMessage(message: { content?: unknown }) { wakes.push(String(message.content)); },
    sendUserMessage(message: string) { sent.push(message); },
  };
  const cancellation = createReviewCancellationCoordinator();
  const coordinator = createReviewTurnCoordinator({
    pi, state, config, cancellation,
    scopedModels: () => [], isSessionActive: () => true, observeCwd() {}, cwd: () => process.cwd(),
    syncExecutionContext() {}, checkpointRestartBlocked: () => undefined, effectiveReviewConfig: () => config,
    persist: async () => {}, persistAutomaticDelivery: async () => true,
    backgroundShell: () => options.shell === false ? undefined : shell.controller,
    reviewReadiness: () => tasks, reviewActivityRevision: () => activity.revision,
    pendingReviewWakes: () => results,
    reapplyDeferredTools() {},
    orchestratorTurns: { hasRunsInFlight: () => false, noteMessageObserved: () => false, noteMessageArmingFailed() {} },
  });
  coordinator.attachBackgroundLifecycle();
  registerCommands({
    pi, cwd: () => process.cwd(), config, state, cancellation, isSessionActive: () => true,
    workspaceActivity: () => coordinator.workspaceActivity(),
  });
  t.after(() => coordinator.resetForShutdown());

  let released = 0;
  const result = { reviewerId: "gate", verdict: "pass" as const, summary: "looks good", findings: [] };
  const reviewed = (): ReviewRunOutput => ({
    changed: true, changes: [], evidenceMethod: "tool-only", result, reviewerResults: [result], reviewerDisplayLabels: {},
    reviewSequence: window.nextReviewSequence, bundleDir: "/unused/bundle", invocationDir: "/unused/invocation",
    reviewedBaseline: { ...baseline }, releaseReviewedBaseline: async () => { released += 1; },
  } as ReviewRunOutput);
  const runs: ReviewRunInput[] = [];
  let during: (input: ReviewRunInput) => ReviewRunOutput | Promise<ReviewRunOutput> = () => reviewed();
  t.mock.method(review, "runReview", async (input: ReviewRunInput) => { runs.push(input); return await during(input); });
  let rendering = () => {};
  t.mock.method(transmissionPass, "renderReviewTransmissionMessage", async () => { rendering(); return "review result"; });
  t.mock.method(transmission, "createReviewTransmissionMessage", async () => "review result");
  t.mock.method(transmission, "deliverReviewTransmission", async (input: { deliver: () => Promise<boolean> }) => await input.deliver());

  return {
    shell, state, window, notices, wakes, sent, tasks, results, activity, coordinator, cancellation, runs, reviewed, queue(message: string) {
      state.queuedUserInputsDuringReview.push(message);
      queueModelDelivery(state, { kind: "queued_user_input", channel: "follow_up", message });
    },
    released: () => released,
    duringReview(run: typeof during) { during = run; },
    duringRender(run: () => void) { rendering = run; },
    arm: () => coordinator.armAgentRun([{ cwd: process.cwd() }]),
    settle: () => coordinator.onAgentSettled([{ ui: pi.ui }]),
    async turn() { await coordinator.armAgentRun([{ cwd: process.cwd() }]); await coordinator.onAgentSettled([{ ui: pi.ui }]); },
    reviewNow: () => commands.get("review-now")!("", { ui: pi.ui }),
  };
}

const settled = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function assertStillPending(f: ReturnType<typeof fixture>) {
  assert.equal(f.state.reviewWindow, f.window, "the review window stays open");
  assert.equal(f.window.reviewHistory.length, 0, "no verdict is recorded");
  assert.equal(f.state.pendingModelDeliveries.filter((entry) => entry.kind === "review_transmission").length, 0, "no verdict is delivered");
  assert.equal(f.state.reviewInProgress, false, "the review is no longer in progress");
  assert.doesNotMatch(f.notices.join("\n"), /review gate: passed/);
}

test("#1216 a rendering failure releases only the unpublished review and permits retry", async (t) => {
  const f = fixture(t);
  const baseline = f.window.baseline;
  f.duringRender(() => { throw new Error("cannot render feedback"); });
  await f.turn();
  assertStillPending(f);
  assert.equal(f.window.baseline, baseline);
  assert.equal(f.released(), 1);
  assert.equal(f.state.reviewActivityToken, undefined);
  assert.match(f.notices.join("\n"), /automatic review failed .*cannot render feedback.*not reviewed/);
  f.duringRender(() => {});
  await f.turn();
  assert.equal(f.window.reviewHistory.length, 1);
  assert.equal(f.window.reviewHistory[0]?.verdict, "pass");
});

test("automatic review waits for shells, landings and research, names them, and then reviews once", async (t) => {
  const f = fixture(t);
  f.shell.start("job1", "unit tests\nsecond line");
  f.tasks.push(
    { taskId: "task-a", kind: "execute", title: "port the parser", state: "waiting_to_land" },
    { taskId: "task-b", kind: "research", title: "compare parsers", state: "running" },
  );
  await f.turn();
  assert.equal(f.runs.length, 0);
  assertStillPending(f);
  const notice = f.notices.at(-1)!;
  assert.match(notice, /deferred while 1 background process group\(s\) remain active \(job1: unit tests second line\)/);
  assert.match(notice, /port the parser \[waiting_to_land\]/);
  assert.match(notice, /research · compare parsers \[running\]/);
  assert.match(notice, /If none arrives after the work stops, send a message to continue or use \/review-now/);

  f.tasks.length = 0;
  f.shell.settle("job1", false);
  await settled();
  assert.equal(f.wakes.length, 1, "one wake for a job without its own exit wake");
  assert.equal(f.runs.length, 0, "completion alone never starts a review");
  await f.turn();
  assert.equal(f.runs.length, 1);
  assert.equal(f.window.reviewHistory.length, 1);
});

test("automatic review waits for an in-progress subtask admission and for undelivered shell exit notifications", async (t) => {
  const f = fixture(t);
  f.activity.revision = undefined;
  await f.turn();
  assert.match(f.notices.at(-1)!, /could not be verified: a background subtask is still being admitted/);
  f.activity.revision = 2;
  f.shell.start("job1", "build");
  f.shell.settle("job1", true);
  await f.turn();
  assert.match(f.notices.at(-1)!, /exit notification the model has not received \(job1: build\)/);
  assert.equal(f.runs.length, 0);
  assert.equal(f.wakes.length, 0, "the job's own notification is the only wake");
  f.shell.consumeExitWakes();
  await f.turn();
  assert.equal(f.runs.length, 1);
  assert.equal(f.window.reviewHistory.length, 1);
});

test("finished subtasks still owe a parent continuation and prevent duplicate shell wakes", async (t) => {
  const f = fixture(t);
  f.shell.start("job1", "build");
  f.results.push("task-a", "task-b");
  await f.turn();
  f.shell.settle("job1", false);
  await settled();
  assert.equal(f.wakes.length, 0);
  f.results.shift();
  await f.turn();
  assert.match(f.notices.at(-1)!, /process subtask results \(task-b\)/);
  assert.match(f.notices.at(-1)!, /SubtasksInspect/);
  assert.equal(f.runs.length, 0);
  f.results.shift();
  await f.turn();
  assert.equal(f.runs.length, 1);
});

test("work that starts during the reviewer discards the verdict and resumes once when it stops", async (t) => {
  const f = fixture(t);
  rememberReviewCheckpointFailure(f.window, "initial capture failed");
  f.duringReview(() => { f.shell.start("job2", "codegen"); return { ...f.reviewed(), queuedCheckpointFailureHandled: true }; });
  await f.turn();
  assertStillPending(f);
  assert.equal(f.released(), 1, "the stale after-state is released once");
  assert.equal(reviewCheckpointFailureFor(f.window), "initial capture failed", "the retry still discloses the evidence gap");
  assert.match(f.notices.at(-1)!, /deferred while .*job2: codegen/);
  assert.equal(f.wakes.length, 0);
  f.shell.settle("job2", false);
  await settled();
  assert.equal(f.wakes.length, 1);
  f.duringReview(() => f.reviewed());
  await f.turn();
  assert.equal(f.runs.length, 2);
  assert.equal(f.window.reviewHistory.length, 1, "the same window is reviewed again");
});

for (const exitWake of [false, true]) {
  test(`a job that starts and stops during the reviewer invalidates it ${exitWake ? "without a duplicate wake" : "and is resumed"}`, async (t) => {
    const f = fixture(t);
    f.duringReview(() => { f.shell.start("job3", "format"); f.shell.settle("job3", exitWake); return f.reviewed(); });
    await f.turn();
    await settled();
    assertStillPending(f);
    assert.equal(f.wakes.length, exitWake ? 0 : 1);
    if (!exitWake) assert.match(f.wakes[0]!, /changed while automatic review was running.*discarded without a verdict/);
  });
}

test("a subtask that starts and stops during the reviewer invalidates it and leaves the wake to the subtask", async (t) => {
  const f = fixture(t);
  f.duringReview(() => { f.activity.revision = 2; return f.reviewed(); });
  await f.turn();
  await settled();
  assertStillPending(f);
  assert.equal(f.wakes.length, 0);
  assert.match(f.notices.at(-1)!, /If none arrives/);
});

test("work that starts while the verdict is rendered is not recorded or sent", async (t) => {
  const f = fixture(t);
  f.duringRender(() => f.shell.start("job4", "late writer"));
  await f.turn();
  assertStillPending(f);
  assert.equal(f.released(), 1);
  assert.equal(f.sent.length, 0);
  assert.match(f.notices.at(-1)!, /job4: late writer/);
});

test("an unchanged comparison does not close the window when work started meanwhile", async (t) => {
  const f = fixture(t);
  f.duringReview(() => { f.shell.start("job5", "writer"); return { changed: false, changes: [], noReviewReason: "no_initial_changes" }; });
  await f.turn();
  assertStillPending(f);
});

test("a core background deferral keeps the window and reports the live blocker", async (t) => {
  const f = fixture(t);
  f.duringReview(async (input) => {
    f.tasks.push({ taskId: "task-c", kind: "execute", title: "late landing", state: "landing" });
    assert.equal(await input.readiness!.check(), false);
    return { changed: false, changes: [], noReviewReason: "background_deferred" };
  });
  await f.turn();
  assertStillPending(f);
  assert.match(f.notices.at(-1)!, /late landing \[landing\]/);
  assert.equal(f.wakes.length, 0, "the subtask sends its own completion notification");
});

test("a notification turn that starts during the reviewer owns the next review", async (t) => {
  const f = fixture(t);
  f.duringReview(async () => { await f.arm(); return f.reviewed(); });
  await f.turn();
  assertStillPending(f);
  assert.match(f.notices.at(-1)!, /a newer agent turn is still running/);
  assert.equal(f.wakes.length, 0);
  f.duringReview(() => f.reviewed());
  await f.settle();
  assert.equal(f.window.reviewHistory.length, 1);
});

test("queued user input is released by a deferral and replaces the extra wake", async (t) => {
  const f = fixture(t);
  f.duringReview(() => { f.queue("also update the docs"); f.shell.start("job6", "x"); f.shell.settle("job6", false); return f.reviewed(); });
  await f.turn();
  await settled();
  assertStillPending(f);
  assert.deepEqual(f.sent, ["also update the docs"]);
  assert.equal(f.wakes.length, 0);
});

test("cancellation wins over a readiness loss", async (t) => {
  const f = fixture(t);
  f.duringReview(() => { f.shell.start("job7", "x"); f.cancellation.current()!.requestCancel("manual"); return f.reviewed(); });
  await f.turn();
  await settled();
  assertStillPending(f);
  assert.match(f.notices.join("\n"), /review cancelled/);
  assert.doesNotMatch(f.notices.join("\n"), /automatic review deferred/);
});

test("without a shell controller a finished process still resumes a discarded review once", async (t) => {
  const f = fixture(t, { shell: false });
  // The tracker sees a process group that is already gone: started and stopped.
  f.duringReview(() => {
    f.coordinator.observeBackgroundToolResult("ShellStart", {
      details: { kind: "pi-review-bg-shell", event: "started", id: "job8", label: "gone", pid: 2 ** 30, processGroupId: 2 ** 30 },
    });
    return f.reviewed();
  });
  await f.turn();
  assertStillPending(f);
  const deadline = Date.now() + 5000;
  while (f.wakes.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.wakes.length, 1);
});

test("/review-now runs at once, warns about writers and read-only research, and records its verdict", async (t) => {
  const f = fixture(t);
  await f.turn();
  f.window.reviewHistory.length = 0;
  f.window.activeExchange = undefined;
  f.shell.start("job9", "dev server");
  f.tasks.push({ taskId: "task-r", kind: "research", title: "survey options", state: "running" });
  const before = f.runs.length;
  f.notices.length = 0;
  await f.reviewNow();
  assert.equal(f.runs.length, before + 1);
  assert.equal(f.runs.at(-1)!.readiness, undefined, "active work never invalidates a manual review");
  assert.match(f.notices[0]!, /can still change the workspace: shell job job9: dev server\./);
  assert.match(f.notices[0]!, /Read-only research is still running \(research subtask task-r: survey options \[running\]\); it does not change the workspace/);
  assert.equal(f.window.reviewHistory.at(-1)?.source, "manual");
  assert.equal(f.state.reviewWindow, f.window);
});

for (const [activity, open] of [["writer", true], ["started during review", true], ["research only", false], ["none", false]] as const) {
  test(`/review-now with no changes ${open ? "keeps" : "closes"} the window (${activity})`, async (t) => {
    const f = fixture(t);
    if (activity === "writer") f.shell.start("job10", "watcher");
    if (activity === "research only") f.tasks.push({ taskId: "task-r", kind: "research", title: "survey", state: "running" });
    f.duringReview(() => {
      if (activity === "started during review") { f.shell.start("job10", "x"); f.shell.settle("job10", false); }
      return { changed: false, changes: [], noReviewReason: "no_initial_changes" };
    });
    await f.reviewNow();
    assert.equal(f.runs.length, 1);
    assert.equal(f.state.reviewWindow, open ? f.window : undefined);
    assert.match(f.notices.at(-1)!, open ? /review window stays open/ : /no changes detected$/);
  });
}
