/**
 * #796: the publication of worker results has one owner. These tests pin the
 * transaction it runs (what is saved, which event is announced with which
 * revision, and what a failed step does to the outcome) and that each of the
 * three runners reaches it with the outcome it decided.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { BackgroundGroupJournal } from "../src/execution/background-group-journal";
import { GROUP_VERSION, type BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { ExecutorPoolLease } from "../src/execution/executor-pool";
import { finishInPlaceTask, inPlaceProgress, type InPlaceLifecycleDeps } from "../src/execution/inplace-task-lifecycle";
import { finishResearch, researchProgress, type ResearchLifecycleDeps } from "../src/execution/research-task-lifecycle";
import { TaskEventPublication, type EventSnapshot, type TaskEventPorts } from "../src/execution/task-event-publication";
import { newTask, transitionTaskState, type BackgroundTaskRecord, type BackgroundTaskState } from "../src/execution/task-state";
import {
  runWaveTaskContinuation,
  runWaveTaskFresh,
  waveContinuationProgress,
  waveProgress,
  type WaveLifecycleDeps,
} from "../src/execution/wave-task-lifecycle";
import { createState } from "../src/state";
import { boundedScalingConfig, controllerInternals, initGitRepo } from "./helpers/background-controller-fixtures";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const CAPTURED_REVISION = 7;
const DONE = { kind: "completion", content: "Done." } as const;

function taskIn(state: BackgroundTaskState = "running"): BackgroundTaskRecord {
  const task = newTask({ title: "Publish", instructions: "work", acceptanceCriteria: ["done"] });
  if (state !== "queued") transitionTaskState(task, "running");
  if (state !== "queued" && state !== "running") transitionTaskState(task, state);
  return task;
}

function groupOf(task: BackgroundTaskRecord, root = "root"): BackgroundExecutionGroup {
  return {
    version: GROUP_VERSION, revision: CAPTURED_REVISION, integritySha256: "captured", executionId: "exec-publication", kind: "execute",
    root, cwd: root, createdAt: CREATED_AT, updatedAt: CREATED_AT, peakConcurrency: 1, totalTaskCount: 1, settledArchivedCount: 0,
    tasks: [task],
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

/** Every promise chain that can settle has settled. */
const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

interface Wake {
  kind: string;
  content: string;
  /** The live task state at delivery. */
  liveState: string;
  event?: EventSnapshot;
}

/**
 * The real publication over ports that record one ordered trace. Like the
 * journal, a save takes its revision at once and reports it when it is written.
 */
function publicationHarness(task: BackgroundTaskRecord, group = groupOf(task)) {
  const trace: string[] = [];
  const wakes: Wake[] = [];
  const on = {
    /** Settles one save; `attempt` counts from 1. */
    write: async (_attempt: number): Promise<void> => undefined,
    publish: async (): Promise<void> => undefined,
    wake: async (): Promise<void> => undefined,
  };
  let attempts = 0;
  const ports: TaskEventPorts = {
    save: async (saving) => {
      const revision = saving.revision += 1;
      trace.push(`save ${revision}`);
      await on.write(attempts += 1);
      return { revision, updatedAt: `written-${revision}`, peakConcurrency: revision, integritySha256: `hash-${revision}` };
    },
    publishAssociations: async () => { trace.push("publish"); await on.publish(); },
    wake: async (waking, kind, content, event) => {
      trace.push(`wake ${kind} ${event ? event.group.revision : "live"}`);
      wakes.push({ kind, content, liveState: waking.state, event });
      await on.wake();
    },
    notify: (message) => { trace.push(`notify ${message}`); },
    activity: { add: (_task, phase, message) => { trace.push(`activity ${phase}: ${message}`); } },
    bookkeeping: {
      tolerate: async (_task, step, run) => {
        try {
          await run();
        } catch (error) {
          trace.push(`tolerated ${step}: ${(error as Error).message}`);
        }
      },
    },
    indicator: { update: () => { trace.push("indicator"); } },
  };
  return { trace, wakes, on, ports, group, task, events: new TaskEventPublication(ports) };
}

type Harness = ReturnType<typeof publicationHarness>;

/** Runner capabilities over the same trace, for steps the runner still takes itself. */
function runnerDeps(h: Harness, undelivered = 0) {
  const shared = {
    persistence: { save: h.ports.save, publishAssociations: h.ports.publishAssociations },
    events: h.events,
    notify: h.ports.notify,
    wake: { wake: (task: BackgroundTaskRecord, kind: Wake["kind"], content: string) => h.ports.wake(task, kind as "state", content) },
    // Only bookkeeping activity belongs to a publication.
    activity: { add: () => undefined },
    dispatch: { record: () => undefined },
    indicator: h.ports.indicator,
    config: { base: () => boundedScalingConfig(), forGroup: () => boundedScalingConfig(), scopedModels: () => [] },
    steering: {
      prestart: async () => undefined,
      continuation: async (_group: unknown, _task: unknown, instructions: string) => instructions,
      claimDeferred: async () => [],
      failUndelivered: () => Array.from({ length: undelivered }, () => ({})),
      acknowledgeInterrupt: async () => { h.trace.push("acknowledged"); },
      flushQueued: async () => undefined,
    },
    live: { runtime: () => undefined },
    artifactDir: () => "artifacts",
    bookkeeping: h.ports.bookkeeping,
    executor: { pool: () => undefined, routeOf: () => [], acquireAfterRoute: async () => undefined },
    ledger: { checkpointParent: async () => { h.trace.push(`checkpoint ${h.task.state}`); } },
    gates: { install: () => undefined, gateForTask: () => undefined, criticalPrompt: () => undefined },
    state: () => createState(),
    faults: () => undefined,
  };
  return {
    research: shared as unknown as ResearchLifecycleDeps,
    inplace: shared as unknown as InPlaceLifecycleDeps,
    wave: shared as unknown as WaveLifecycleDeps,
  };
}

// ── progress ──

test("progress registers its save and captures its event before it returns, then wakes with what that save wrote", async () => {
  const h = publicationHarness(taskIn());
  const write = deferred();
  h.on.write = () => write.promise;

  h.events.progress(h.group, h.task, { transition: "now running", reportUnsavedAs: "task progress" });
  assert.deepEqual(h.trace, ["save 8", "indicator"], "the save is registered, and nothing waits for it");

  // The task and its group move on before the write settles.
  transitionTaskState(h.task, "reviewing");
  h.group.revision = 40;
  write.resolve();
  await settled();
  assert.deepEqual(h.trace, ["save 8", "indicator", "wake state 8"]);
  const [{ content, event, liveState }] = h.wakes as [Wake];
  assert.equal(content, "now running");
  assert.equal(liveState, "reviewing");
  assert.equal(event!.task.state, "running", "the event keeps the state it was captured in");
  assert.deepEqual(
    [event!.group.updatedAt, event!.group.peakConcurrency, event!.group.integritySha256],
    ["written-8", 8, "hash-8"],
  );
  assert.equal(h.group.integritySha256, "captured", "settling an event never writes to the live group");
});

test("progress without an event only saves", async () => {
  const h = publicationHarness(taskIn());
  h.events.progress(h.group, h.task, {});
  await settled();
  assert.deepEqual(h.trace, ["save 8", "indicator"]);
});

test("a failed progress save announces nothing, and is reported only when it was given a name", async () => {
  for (const reportUnsavedAs of ["task progress", undefined]) {
    const h = publicationHarness(taskIn());
    h.on.write = async () => { throw new Error("disk full"); };
    h.events.progress(h.group, h.task, { transition: "now running", attention: "blocked", reportUnsavedAs });
    await settled();
    assert.deepEqual(h.trace, [
      "save 8", "indicator",
      ...(reportUnsavedAs ? ["notify review gate: failed to persist task progress: disk full"] : []),
    ]);
  }
});

test("a failed progress wake stays contained and does not stop the other one", async () => {
  const h = publicationHarness(taskIn());
  h.on.wake = async () => { throw new Error("transport closed"); };
  h.events.progress(h.group, h.task, { transition: "now running", attention: "blocked", reportUnsavedAs: "task progress" });
  await settled();
  assert.deepEqual(h.trace, ["save 8", "indicator", "wake state 8", "wake attention 8"]);
});

test("an attention notice needs a task that is running both when it is raised and after its save", async () => {
  const cases: Array<[raised: BackgroundTaskState, afterSave: BackgroundTaskState, delivered: boolean]> = [
    ["running", "running", true],
    ["running", "stopped_for_application_exit", false],
    ["stopped_for_application_exit", "stopped_for_application_exit", false],
    ["paused_recoverable", "running", false],
  ];
  for (const [raised, afterSave, delivered] of cases) {
    const h = publicationHarness(taskIn(raised));
    const write = deferred();
    h.on.write = () => write.promise;
    h.events.progress(h.group, h.task, { attention: "blocked" });
    if (afterSave !== raised) transitionTaskState(h.task, afterSave);
    write.resolve();
    await settled();
    assert.deepEqual(h.trace, ["save 8", "indicator", ...(delivered ? ["wake attention 8"] : [])], `${raised} → ${afterSave}`);
  }
});

test("each event carries the revision of its own journal write while a later save is already queued", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-publication-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = taskIn();
  const h = publicationHarness(task, groupOf(task, root));
  const writes = [deferred(), deferred()];
  const reached = [deferred(), deferred()];
  let write = 0;
  const journal = new BackgroundGroupJournal({
    beforeSerialize: () => undefined,
    beforeWrite: () => {
      const current = write++;
      reached[current]!.resolve();
      return writes[current]!.promise;
    },
    tailSettled: () => undefined,
  });
  const woken = [deferred(), deferred()];
  const events: EventSnapshot[] = [];
  const publication = new TaskEventPublication({
    ...h.ports,
    save: (group) => journal.save(group),
    wake: async (_task, _kind, _content, event) => { woken[events.push(event!) - 1]!.resolve(); },
  });

  publication.progress(h.group, task, { transition: "first" });
  assert.equal(journal.pending, true, "quiescence sees the save before progress returns");
  publication.progress(h.group, task, { transition: "second" });
  assert.equal(h.group.revision, CAPTURED_REVISION + 2);

  await reached[0]!.promise;
  assert.equal(events.length, 0);
  writes[0]!.resolve();
  await woken[0]!.promise;
  assert.equal(events[0]!.group.revision, CAPTURED_REVISION + 1, "not the live revision, which the second save already advanced");
  await reached[1]!.promise;
  assert.equal(events.length, 1, "the second event waits for its own write");
  writes[1]!.resolve();
  await woken[1]!.promise;
  assert.equal(events[1]!.group.revision, CAPTURED_REVISION + 2);
  assert.notEqual(events[0]!.group.integritySha256, events[1]!.group.integritySha256);
  await journal.quiesce();
});

// ── reported ──

test("a report is announced after it is durable and associated, as its transition or as the live record", async () => {
  for (const describe of ["transition", "live"] as const) {
    const h = publicationHarness(taskIn("reported"));
    const write = deferred();
    h.on.write = () => write.promise;
    const reporting = h.events.reported(h.group, h.task, DONE, describe);
    assert.deepEqual(h.trace, ["save 8"]);
    transitionTaskState(h.task, "queued");
    write.resolve();
    await reporting;
    assert.deepEqual(h.trace, ["save 8", "publish", `wake completion ${describe === "live" ? "live" : 8}`, "indicator"]);
    assert.equal(h.wakes[0]!.event?.task.state, describe === "live" ? undefined : "reported");
  }
});

test("any failed step of a report rejects with its own error and ends the transaction there", async () => {
  const cases: Array<[step: "write" | "publish" | "wake", trace: string[]]> = [
    ["write", ["save 8"]],
    ["publish", ["save 8", "publish"]],
    ["wake", ["save 8", "publish", "wake completion 8"]],
  ];
  for (const [step, trace] of cases) {
    const h = publicationHarness(taskIn("reported"));
    const failure = new Error(`${step} failed`);
    h.on[step] = async () => { throw failure; };
    await assert.rejects(h.events.reported(h.group, h.task, DONE, "transition"), (error) => error === failure);
    await settled();
    assert.deepEqual(h.trace, trace, `${step}: no retry, no substitute wake`);
    assert.equal(h.task.state, "reported");
  }
});

// ── landed ──

test("no failed step can stop a landing from being announced, and a failed save leaves the captured revision", async () => {
  const cases: Array<[step: "write" | "publish" | "wake" | undefined, trace: string[]]> = [
    [undefined, ["indicator", "save 8", "publish", "wake completion 8"]],
    ["write", ["indicator", "save 8", "tolerated durable save: write failed", "publish", "wake completion 7"]],
    ["publish", ["indicator", "save 8", "publish", "tolerated association publish: publish failed", "wake completion 8"]],
    ["wake", ["indicator", "save 8", "publish", "wake completion 8", "tolerated completion wake: wake failed"]],
  ];
  for (const [step, trace] of cases) {
    const h = publicationHarness(taskIn("landed"));
    if (step) h.on[step] = async () => { throw new Error(`${step} failed`); };
    await h.events.landed(h.group, h.task, DONE);
    assert.deepEqual(h.trace, trace, step ?? "no failure");
    assert.equal(h.task.state, "landed");
    assert.equal(h.group.revision, 8, "the live group keeps the revision the save assigned");
    assert.equal(h.wakes[0]!.event!.group.integritySha256, step === "write" ? "captured" : "hash-8");
  }
});

test("an event isolates the transition's state and timing, and shares everything else", async () => {
  const h = publicationHarness(taskIn("landed"));
  const write = deferred();
  h.on.write = () => write.promise;
  const landing = h.events.landed(h.group, h.task, DONE);
  const timing = structuredClone(h.task.timingAccumulator);
  transitionTaskState(h.task, "queued", new Date(Date.now() + 60_000).toISOString());
  transitionTaskState(h.task, "failed", new Date(Date.now() + 120_000).toISOString());
  assert.notDeepEqual(h.task.timingAccumulator, timing, "the later run really changed the live timing");
  write.resolve();
  await landing;
  const { event } = h.wakes[0]!;
  assert.equal(event!.task.state, "landed");
  assert.deepEqual(event!.task.timingAccumulator, timing);
  assert.equal(event!.group.tasks[0], event!.task, "the group reports the same copy");
  assert.equal(event!.task.activity, h.task.activity, "history is shared, not cloned");
  assert.equal(event!.task.commands, h.task.commands);
});

test("reconfirming a landing attempts both steps and announces nothing", async () => {
  const h = publicationHarness(taskIn("landed"));
  h.on.write = async () => { throw new Error("disk full"); };
  h.on.publish = async () => { throw new Error("session closed"); };
  await h.events.reconfirmLanded(h.group, h.task);
  assert.deepEqual(h.trace, [
    "save 8", "tolerated durable save: disk full", "publish", "tolerated association publish: session closed",
  ]);
});

// ── stopped ──

test("a stopped task wakes only with a notice, after it is durable, as the live record", async () => {
  for (const notice of ["inspect it", undefined]) {
    const h = publicationHarness(taskIn("interrupted"));
    await h.events.stopped(h.group, h.task, notice);
    assert.deepEqual(h.trace, ["save 8", "publish", ...(notice ? ["wake failure live"] : [])]);
  }
});

test("a stopped task whose bookkeeping fails keeps its notice, and retries only the save", async () => {
  const warning = "Failed to persist interrupted outcome:";
  const cases: Array<[name: string, arm: (h: Harness) => void, trace: string[], cause: string]> = [
    ["save", (h) => { h.on.write = async (attempt) => { if (attempt === 1) throw new Error("disk full"); }; },
      ["save 8", `activity bookkeeping: ${warning} disk full`, "save 9", "wake failure live"], "disk full"],
    ["publish", (h) => { h.on.publish = async () => { throw new Error("session closed"); }; },
      ["save 8", "publish", `activity bookkeeping: ${warning} session closed`, "save 9", "wake failure live"], "session closed"],
    ["save and its retry", (h) => { h.on.write = async (attempt) => { throw new Error(`disk full ${attempt}`); }; },
      ["save 8", `activity bookkeeping: ${warning} disk full 1`, "save 9",
        "activity bookkeeping: Durable save retry failed: disk full 2", "wake failure live"], "disk full 1"],
  ];
  for (const [name, arm, trace, cause] of cases) {
    const h = publicationHarness(taskIn("interrupted"));
    arm(h);
    await h.events.stopped(h.group, h.task, "inspect it");
    assert.deepEqual(h.trace, trace, name);
    assert.equal(h.wakes[0]!.content, `inspect it\n${warning} ${cause}`, name);
    assert.equal(h.task.state, "interrupted", name);
  }
});

test("without a notice, a stopped task's failed bookkeeping rejects for the launch to settle", async () => {
  for (const step of ["write", "publish"] as const) {
    const h = publicationHarness(taskIn("failed"));
    const failure = new Error(`${step} failed`);
    h.on[step] = async () => { throw failure; };
    await assert.rejects(h.events.stopped(h.group, h.task), (error) => error === failure);
    assert.deepEqual(h.trace, step === "write" ? ["save 8"] : ["save 8", "publish"]);
  }
});

test("a conflict that lands while it is being saved no longer asks for recovery", async () => {
  for (const firstSaveFails of [false, true]) {
    const h = publicationHarness(taskIn("conflicted"));
    h.on.write = async (attempt) => {
      if (attempt === 1 && firstSaveFails) throw new Error("disk full");
      transitionTaskState(h.task, "landed");
    };
    await h.events.stopped(h.group, h.task, "resolve it");
    assert.equal(h.wakes.length, 0);
    assert.equal(h.task.state, "landed");
  }
});

// ── what each runner publishes ──

test("every runner names its own unsaved progress, except a continued wave, which stays silent", async () => {
  const update = { phase: "reviewing" as const, message: "review" };
  const cases: Array<[label: string | undefined, run: (h: Harness) => void]> = [
    // Research has no review phase, so an executing update is its transition.
    ["research progress", (h) => researchProgress(h.group, h.task, { phase: "executing", message: "turn 1" }, runnerDeps(h).research)],
    ["in-place progress", (h) => inPlaceProgress(h.group, h.task, update, runnerDeps(h).inplace)],
    ["task progress", (h) => waveProgress(h.group, h.task,
      { phase: "working", message: "turn 1", subtask: { ...update, subtaskId: h.task.taskId } } as never, runnerDeps(h).wave)],
    [undefined, (h) => waveContinuationProgress(h.group, h.task, { ...update, subtaskId: h.task.taskId }, runnerDeps(h).wave)],
  ];
  for (const [label, run] of cases) {
    const failed = publicationHarness(taskIn("queued"));
    failed.on.write = async () => { throw new Error("disk full"); };
    run(failed);
    assert.deepEqual(failed.trace, ["save 8", "indicator"], `${label}: saved once, synchronously`);
    await settled();
    assert.deepEqual(failed.trace.slice(2), label ? [`notify review gate: failed to persist ${label}: disk full`] : []);

    const saved = publicationHarness(taskIn("queued"));
    run(saved);
    const reached = saved.task.state;
    assert.notEqual(reached, "queued");
    await settled();
    assert.deepEqual(saved.trace, ["save 8", "indicator", "wake state 8"], `${label}`);
    assert.equal(saved.wakes[0]!.event!.task.state, reached);
  }
});

const inPlaceResult = (task: BackgroundTaskRecord, status: string) => ({
  status, taskId: task.taskId, workspaceRoot: "workspace", summary: "worker summary", changedSinceLaunch: [], reviewCycles: [],
}) as unknown as Parameters<typeof finishInPlaceTask>[2];

test("an in-place report is announced from the live record, as a failure when steering was not applied", async () => {
  for (const [undelivered, kind] of [[0, "completion"], [2, "failure"]] as const) {
    const h = publicationHarness(taskIn());
    await finishInPlaceTask(h.group, h.task, inPlaceResult(h.task, "unreviewed"), "artifacts", runnerDeps(h, undelivered).inplace);
    assert.equal(h.task.state, "reported");
    assert.deepEqual(h.trace, ["save 8", "publish", `wake ${kind} live`, "indicator"]);
    assert.equal(h.wakes[0]!.content, undelivered
      ? `${h.task.summary}\n2 queued steering instruction(s) were not applied.`
      : h.task.summary);
  }
});

test("an in-place failure wakes before it is saved, and a cancellation only after", async () => {
  const failed = publicationHarness(taskIn());
  await finishInPlaceTask(failed.group, failed.task, inPlaceResult(failed.task, "executor_error"), "artifacts", runnerDeps(failed).inplace);
  assert.equal(failed.task.state, "paused_recoverable");
  assert.deepEqual(failed.trace, ["wake failure live", "save 8", "publish", "indicator"]);

  const cancelled = publicationHarness(taskIn());
  await finishInPlaceTask(cancelled.group, cancelled.task, inPlaceResult(cancelled.task, "cancelled"), "artifacts", runnerDeps(cancelled).inplace);
  assert.equal(cancelled.task.state, "interrupted");
  assert.deepEqual(cancelled.trace, ["save 8", "publish", "wake failure live", "indicator"]);

  const interrupted = publicationHarness(taskIn());
  interrupted.task.interruptionMode = "interrupt_as_failure";
  await finishInPlaceTask(interrupted.group, interrupted.task, inPlaceResult(interrupted.task, "cancelled"), "artifacts", runnerDeps(interrupted).inplace);
  assert.deepEqual(interrupted.trace, ["acknowledged", "save 8", "publish", "indicator"], "the requester already knows");
});

test("a research report is announced from its transition with the durable revision", async (t) => {
  const waveRoot = await realpath(await mkdtemp(join(tmpdir(), "prg-publication-")));
  t.after(() => rm(waveRoot, { recursive: true, force: true }));
  const h = publicationHarness(taskIn());
  h.task.waveRoot = waveRoot;
  const worktree = join(waveRoot, "workers", h.task.taskId);
  await mkdir(worktree, { recursive: true });
  await initGitRepo(worktree);
  await writeFile(join(waveRoot, "capture.json"), JSON.stringify({
    waveId: "wave", waveRoot, repositoryPath: waveRoot, baseCommit: "base", baseRef: "ref",
    discovery: { relativeCwd: "." }, entries: [], paths: [], sourceIdentity: { dev: 1, ino: 1 },
  }));
  const result = { status: "no_changes", taskId: h.task.taskId, summary: "the findings" } as unknown as Parameters<typeof finishResearch>[2];
  await finishResearch(h.group, h.task, result, waveRoot, runnerDeps(h).research);
  assert.equal(h.task.state, "reported");
  assert.deepEqual(h.trace, ["save 8", "publish", "wake completion 8", "indicator"]);
  assert.equal(h.wakes[0]!.event!.task.report, "the findings", "the event was captured after the result was set");
});

/** Run one wave lifecycle whose worker and landing already settled with this outcome. */
async function runWave(t: TestContext, h: Harness, continued: boolean, outcome: { landing?: { status: string }; status: string }, undelivered = 0) {
  const lease = { release: () => undefined } as unknown as ExecutorPoolLease;
  const deps = runnerDeps(h, undelivered).wave;
  if (!continued) {
    const waves = require("../src/execution/wave-controller") as typeof import("../src/execution/wave-controller");
    const settledWave = t.mock.method(waves, "executeWave", async () => ({
      waveId: "wave", waveRoot: "wave", sourceRoot: "source", phase: "completed", landing: outcome.landing,
      taskResults: [{ taskId: h.task.taskId, title: "Publish", status: outcome.status, summary: "worker summary" }],
    }) as never);
    try { await runWaveTaskFresh(h.group, h.task, new AbortController(), lease, deps); } finally { settledWave.mock.restore(); }
    return;
  }
  h.task.pendingContinuation = { instructions: "more", instructionId: "continue-1" };
  h.task.commands.push({ action: "continue", status: "queued", instructionId: "continue-1" } as never);
  const operations = require("../src/execution/operation-actions") as typeof import("../src/execution/operation-actions");
  const settledOperation = t.mock.method(operations, "continueOperation", async () => ({
    inspection: { bundle: undefined, checkpointVerification: {}, record: { state: "settled" } },
    lifecycle: { status: outcome.status, summary: "worker summary" }, landing: outcome.landing,
  }) as never);
  try { await runWaveTaskContinuation(h.group, h.task, new AbortController(), lease, deps); } finally { settledOperation.mock.restore(); }
}

test("a wave announces its landing after the parent checkpoint and then reconfirms it", async (t) => {
  for (const continued of [false, true]) {
    for (const [undelivered, kind] of [[0, "completion"], [1, "failure"]] as const) {
      const h = publicationHarness(taskIn("queued"));
      // The first save records the start of the run, so the landing's own is the second.
      h.on.write = async (attempt) => { if (attempt === 2) throw new Error("disk full"); };
      await runWave(t, h, continued, { landing: { status: "landed" }, status: "accepted" }, undelivered);
      assert.equal(h.task.state, "landed");
      const landing = h.trace.slice(h.trace.findIndex((step) => step.startsWith("checkpoint")));
      assert.deepEqual(landing, [
        "checkpoint running", "indicator",
        "save 9", "tolerated durable save: disk full", "publish", `wake ${kind} 8`,
        "save 10", "publish", "indicator",
      ].map((step) => step === "checkpoint running" && !continued ? "checkpoint capturing" : step), `continued=${continued}`);
      assert.equal(h.wakes.at(-1)!.event!.task.state, "landed");
      assert.match(h.wakes.at(-1)!.content, undelivered ? /landed, but 1 queued steering/ : continued ? /continuation landed\.$/ : /landed independently/);
    }
  }
});

test("a wave that failed wakes before its state is saved, and one that conflicted without a gate after", async (t) => {
  for (const continued of [false, true]) {
    const failed = publicationHarness(taskIn("queued"));
    await runWave(t, failed, continued, { status: "executor_error" });
    assert.deepEqual(failed.trace.slice(-4), ["wake failure live", "save 9", "publish", "indicator"], `failed, continued=${continued}`);

    const conflicted = publicationHarness(taskIn("queued"));
    await runWave(t, conflicted, continued, { landing: { status: "conflicted" }, status: "accepted" });
    assert.equal(conflicted.task.state, "conflicted");
    assert.deepEqual(conflicted.trace.slice(-4), ["save 9", "publish", "wake failure live", "indicator"], `conflicted, continued=${continued}`);
  }
});

// ── the controller's wiring ──

async function controllerHarness(t: TestContext, state: BackgroundTaskState) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-publication-")));
  const notices: string[] = [];
  const wakes: Array<{ kind: string; revision: number | undefined }> = [];
  let published = 0;
  let failures = 0;
  const controller = new BackgroundExecutionController({
    pi: {}, config: boundedScalingConfig(), state: createState(), cwd: () => root,
    notify: (message) => { notices.push(message); },
    onAssociationsChanged: () => { published += 1; },
    faults: { save: () => { if (failures-- > 0) throw new Error("disk full"); } },
  });
  t.after(async () => {
    await controller.detach();
    await rm(root, { recursive: true, force: true });
  });
  const task = taskIn(state);
  const group = groupOf(task, root);
  const internals = controllerInternals(controller) as unknown as Pick<ReturnType<typeof controllerInternals>, "groups"> & {
    waveDeps: WaveLifecycleDeps;
    researchDeps: ResearchLifecycleDeps;
    wake: (task: BackgroundTaskRecord, kind: string, content: string, event?: EventSnapshot) => Promise<void>;
  };
  internals.groups.set(group.executionId, group);
  internals.wake = async (_task, kind, _content, event) => { wakes.push({ kind, revision: event?.group.revision }); };
  return {
    internals, task, group, notices, wakes,
    published: () => published,
    failSaves: (count: number) => { failures = count; },
  };
}

test("through the controller, a landing whose first save fails is announced at its captured revision and then reconfirmed", async (t) => {
  const c = await controllerHarness(t, "landed");
  c.failSaves(1);
  await c.internals.waveDeps.events.landed(c.group, c.task, DONE);
  assert.equal(c.task.state, "landed");
  assert.equal(c.group.revision, CAPTURED_REVISION + 1);
  assert.deepEqual(c.wakes, [{ kind: "completion", revision: CAPTURED_REVISION }]);
  assert.equal(c.published(), 1, "associations are still published");
  const failures = c.task.activity.filter(({ phase }) => phase === "bookkeeping").map(({ message }) => message);
  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /landed in the main workspace, but post-landing durable save failed; the landed outcome is preserved\. disk full/);
  assert.equal(c.notices.filter((notice) => notice.includes("durable save failed afterward")).length, 1);

  await c.internals.waveDeps.events.reconfirmLanded(c.group, c.task);
  assert.equal(c.group.revision, CAPTURED_REVISION + 2);
  assert.equal(c.wakes.length, 1);
});

test("through the controller, a detached group is refused by the save guard under each outcome's own policy", async (t) => {
  const c = await controllerHarness(t, "reported");
  c.internals.groups.delete(c.group.executionId);
  await assert.rejects(c.internals.researchDeps.events.reported(c.group, c.task, DONE, "transition"), /was detached before it could be saved/);
  assert.deepEqual([c.published(), c.wakes.length, c.group.revision], [0, 0, CAPTURED_REVISION], "nothing was numbered, published, or announced");

  await c.internals.waveDeps.events.landed(c.group, c.task, DONE);
  assert.deepEqual(c.wakes, [{ kind: "completion", revision: CAPTURED_REVISION }], "a landing already happened, so it is still announced");
});
