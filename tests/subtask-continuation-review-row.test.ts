/**
 * Issue #1063: the live status row's reviewer segment and command-receipt
 * segment stay consistent across the full /subtasks-view lifecycle and every
 * task kind.
 *
 * Every scenario here drives the REAL progress handlers — `waveProgress`,
 * `waveContinuationProgress`, `inPlaceProgress`, `researchProgress` — with
 * typed updates through synthetic lifecycle capabilities, then renders the
 * real `SubtaskIndicator`, instead of hand-building widget rows. Pinned
 * behavior: continuation progress updates `reviewStatus` through the same
 * shared projection as wave progress; the record is scoped to the generation
 * it was written in, so an earlier cycle's reviewers are never republished as
 * current; the reviewer segment renders only when the record's phase is
 * consistent with the live task state; and the command-receipt segment
 * (`continue delivered`, `steer queued`) stays a separate trailing segment
 * that is never evidence of who is working.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { inPlaceProgress, type InPlaceLifecycleDeps } from "../src/execution/inplace-task-lifecycle";
import { TaskEventPublication } from "../src/execution/task-event-publication";
import { researchProgress } from "../src/execution/research-task-lifecycle";
import { SubtaskIndicator } from "../src/execution/subtask-indicator";
import {
  newTask,
  transitionTaskState,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
} from "../src/execution/task-state";
import {
  waveContinuationProgress,
  waveProgress,
  type WaveLifecycleDeps,
} from "../src/execution/wave-task-lifecycle";
import type { WaveProgressUpdate } from "../src/execution/wave-controller";
import type { SubtaskProgressUpdate } from "../src/execution/types";
import type { ReviewGateState } from "../src/state";

const config: ReviewGateConfig = normalizeConfig({});

/**
 * One live task wired through the real indicator plus the real wave,
 * wave-continuation, in-place, and research progress handlers. No controller
 * authority is used or reachable.
 */
function liveSeam(kind: BackgroundTaskKind, title: string) {
  const task = newTask({ title, instructions: "work", acceptanceCriteria: ["done"] });
  task.executorModel = "executor-model";
  const now = task.createdAt;
  const group: BackgroundExecutionGroup = {
    version: 3,
    revision: 0,
    integritySha256: "0".repeat(64),
    executionId: `exec-1063-${kind}`,
    kind,
    root: "/synthetic/execution",
    cwd: "/synthetic/workspace",
    createdAt: now,
    updatedAt: now,
    tasks: [task],
  };
  const frames: string[][] = [];
  const indicator = new SubtaskIndicator({
    config: () => config,
    activeTaskEntries: () => [{ group, task }],
    isRuntimeActive: () => true,
    conflictGatePaths: () => undefined,
    recentActivity: () => [],
  }, true);
  indicator.useContext({ ui: { setWidget: (_name: string, content: unknown) => {
    if (typeof content === "function") frames.push((content as () => { render(width: number): string[] })().render(400));
    else frames.push((content as string[] | undefined) ?? []);
  } } });
  const shared = {
    persistence: {
      save: async () => ({ revision: 1, updatedAt: new Date().toISOString(), peakConcurrency: 1, integritySha256: "0".repeat(64) }),
      publishAssociations: async () => undefined,
    },
    notify: () => undefined,
    wake: { wake: async () => undefined },
    activity: { add: () => undefined },
    dispatch: { record: () => undefined },
    indicator: { update: () => indicator.render() },
  };
  const events = new TaskEventPublication({
    ...shared, ...shared.persistence, ...shared.wake, bookkeeping: { tolerate: async (_task, _step, run) => { await run(); } },
  });
  const waveDeps: WaveLifecycleDeps = {
    ...shared,
    events,
    config: { base: () => config, forGroup: () => config, scopedModels: () => [] },
    executor: {} as unknown as WaveLifecycleDeps["executor"],
    steering: {} as unknown as WaveLifecycleDeps["steering"],
    live: { runtime: () => undefined },
    gates: {} as unknown as WaveLifecycleDeps["gates"],
    bookkeeping: {} as unknown as WaveLifecycleDeps["bookkeeping"],
    ledger: {} as unknown as WaveLifecycleDeps["ledger"],
    state: () => ({}) as ReviewGateState,
    faults: () => undefined,
  };
  const inPlaceDeps = {
    ...shared,
    events,
    config: { base: () => config, forGroup: () => config, scopedModels: () => [] },
    executor: {} as unknown as InPlaceLifecycleDeps["executor"],
    steering: {} as unknown as InPlaceLifecycleDeps["steering"],
    live: { runtime: () => undefined },
    artifactDir: () => "/synthetic/artifacts",
  } as unknown as InPlaceLifecycleDeps;
  /** Force a fresh frame and return the task's row (or the empty-panel line).
   *  The real clock drives the runtime (#228), so its seconds are normalized. */
  const row = () => {
    indicator.render();
    const frame = frames.at(-1) ?? [];
    const line = frame.find((candidate) => candidate.split(" · ")[2] === kind) ?? frame[1] ?? "";
    return line.replace(/^  \d+s · /, "  0s · ");
  };
  return { task, group, waveDeps, inPlaceDeps, row };
}

/** A real per-worker wave update (the shape `executeWave` forwards). */
function waveWorker(taskId: string, overrides: Partial<SubtaskProgressUpdate>): WaveProgressUpdate {
  return {
    phase: "working",
    message: `${taskId}: ${overrides.message}`,
    subtask: { phase: "executing", message: "worker", subtaskId: taskId, ...overrides } as SubtaskProgressUpdate,
  };
}

/** The real aggregate per-task status record (the wave's accepted checkpoint). */
function waveAggregateAccepted(taskId: string, reviewer: string): WaveProgressUpdate {
  return {
    phase: "working",
    message: `${taskId}: accepted`,
    taskStatuses: [{ taskId, phase: "accepted", reviewer }],
  };
}

/** The controller-side state a Continue dispatch leaves before progress. */
function startContinuation(task: BackgroundTaskRecord, instructionId: string): void {
  task.generation += 1;
  transitionTaskState(task, "running");
  task.commands.push({
    instructionId,
    action: "continue",
    actor: "user",
    status: "delivered",
    createdAt: task.createdAt,
    deliveredAt: task.createdAt,
  });
}

test("a real continuation lifecycle keeps phase, reviewers, and command receipt consistent", () => {
  const { task, group, waveDeps, row } = liveSeam("execute", "Continue review");

  // Generation 1: initial review → correction → re-review → accepted, all
  // through the real wave progress handlers.
  task.generation += 1;
  transitionTaskState(task, "running");
  waveProgress(group, task, waveWorker(task.taskId, {
    phase: "reviewing", message: "review cycle 1", reviewers: ["earlier-reviewer"], reviewCycle: 1,
  }), waveDeps);
  assert.equal(task.state, "reviewing");
  assert.equal(row(), "  0s · reviewing · execute · Continue review · executor-model · reviewers earlier-reviewer (reviewing)");

  waveProgress(group, task, waveWorker(task.taskId, { phase: "correcting", message: "correcting findings" }), waveDeps);
  assert.equal(task.state, "running");
  assert.ok(row().endsWith(" · reviewers earlier-reviewer (correcting)"), row());

  waveProgress(group, task, waveWorker(task.taskId, {
    phase: "reviewing", message: "review cycle 2", reviewers: ["earlier-reviewer"], reviewCycle: 2,
  }), waveDeps);
  assert.equal(task.state, "reviewing");

  waveProgress(group, task, waveAggregateAccepted(task.taskId, "earlier-reviewer"), waveDeps);
  assert.equal(task.state, "accepted");
  assert.ok(row().endsWith(" · reviewers earlier-reviewer (accepted)"), row());

  // The task stops recoverably; the row leaves the active panel entirely.
  transitionTaskState(task, "paused_recoverable");
  assert.equal(row(), "  No active background subtasks.");

  // Continue: the generation bumps and the command is delivered. While the
  // executor works there is NO reviewer segment and NO reviewing state —
  // the old retained record must not be republished.
  startContinuation(task, "continue-1");
  waveContinuationProgress(group, task, { phase: "executing", message: "continuation turn 1", subtaskId: task.taskId }, waveDeps);
  assert.equal(task.state, "running");
  assert.equal(row(), "  0s · running · execute · Continue review · executor-model · continue delivered");

  // A renewed review with its own reviewers reaches the row through the real
  // continuation handler: the acceptance line.
  waveContinuationProgress(group, task, {
    phase: "reviewing", message: "review cycle 1", reviewers: ["current-reviewer"], reviewCycle: 1, subtaskId: task.taskId,
  }, waveDeps);
  assert.equal(task.state, "reviewing");
  assert.equal(row(), "  0s · reviewing · execute · Continue review · executor-model · reviewers current-reviewer (reviewing) · continue delivered");
  assert.equal(task.reviewStatus?.generation, task.generation);
  assert.equal(task.reviewStatus?.reviewCycle, 1);
  assert.deepEqual(task.reviewStatus?.reviewers, ["current-reviewer"]);

  // Correction moves the row back to running with the correcting phase; the
  // reviewer who requested the changes stays visible for that pairing.
  waveContinuationProgress(group, task, { phase: "correcting", message: "correcting findings", subtaskId: task.taskId }, waveDeps);
  assert.equal(task.state, "running");
  assert.ok(row().endsWith(" · reviewers current-reviewer (correcting) · continue delivered"), row());

  // A newer command changes only the trailing command-receipt segment; the
  // reviewer segment and its meaning are untouched.
  task.commands.push({ instructionId: "steer-1", action: "steer", actor: "user", status: "queued", createdAt: task.createdAt });
  waveContinuationProgress(group, task, { phase: "reviewing", message: "review cycle 2", reviewers: ["current-reviewer"], reviewCycle: 2, subtaskId: task.taskId }, waveDeps);
  assert.ok(row().endsWith(" · reviewers current-reviewer (reviewing) · steer queued"), row());

  // The renewed review settled accepted.
  waveContinuationProgress(group, task, { phase: "accepted", message: "continuation became eligible for independent landing", subtaskId: task.taskId }, waveDeps);
  assert.equal(task.state, "accepted");
  assert.ok(row().endsWith(" · reviewers current-reviewer (accepted) · steer queued"), row());

  // Historical evidence survives: the durable activity tail still carries
  // both cycles' review messages.
  assert.ok((task.reviewStatus?.activity ?? []).includes("review cycle 1"));
  assert.ok((task.reviewStatus?.activity ?? []).includes("review cycle 2"));
});

test("a renewed continuation review with no reviewer labels shows none, never the earlier cycle's names", () => {
  const { task, group, waveDeps, row } = liveSeam("execute", "Unlabelled re-review");

  task.generation += 1;
  transitionTaskState(task, "running");
  waveProgress(group, task, waveWorker(task.taskId, { phase: "reviewing", message: "review cycle 1", reviewers: ["earlier-reviewer"], reviewCycle: 1 }), waveDeps);
  assert.ok(row().includes("reviewers earlier-reviewer (reviewing)"), row());
  transitionTaskState(task, "paused_recoverable");

  startContinuation(task, "continue-1");
  waveContinuationProgress(group, task, { phase: "executing", message: "continuation turn 1", subtaskId: task.taskId }, waveDeps);
  assert.ok(!row().includes("reviewers"), `executor working must show no reviewer segment: ${row()}`);

  // The renewed review starts without carrying labels yet: the row renders
  // the honest `none` — no stale names, nothing invented.
  waveContinuationProgress(group, task, { phase: "reviewing", message: "review cycle 1", subtaskId: task.taskId }, waveDeps);
  assert.equal(task.state, "reviewing");
  assert.ok(row().endsWith(" · reviewers none (reviewing) · continue delivered"), row());
  assert.ok(!row().includes("earlier-reviewer"), row());

  // When the cycle's labels do arrive, they replace the empty set.
  waveContinuationProgress(group, task, { phase: "reviewing", message: "review cycle 1 ready", reviewers: ["new-reviewer"], reviewCycle: 1, subtaskId: task.taskId }, waveDeps);
  assert.ok(row().endsWith(" · reviewers new-reviewer (reviewing) · continue delivered"), row());
});

test("a fresh retry generation bump hides the earlier review until the new cycle publishes its own reviewers", () => {
  const { task, group, waveDeps, row } = liveSeam("execute", "Fresh review");

  task.generation += 1;
  transitionTaskState(task, "capturing");
  transitionTaskState(task, "running");
  waveProgress(group, task, waveWorker(task.taskId, { phase: "reviewing", message: "review cycle 1", reviewers: ["retry-reviewer"], reviewCycle: 1 }), waveDeps);
  assert.equal(task.state, "reviewing");
  assert.ok(row().endsWith(" · reviewers retry-reviewer (reviewing)"), row());

  // A refused settlement queues a FRESH attempt (no Continue); the next
  // fresh dispatch bumps the generation like any other fresh run.
  transitionTaskState(task, "paused_recoverable");
  task.generation += 1;
  transitionTaskState(task, "queued");
  transitionTaskState(task, "capturing");
  transitionTaskState(task, "running");
  waveProgress(group, task, waveWorker(task.taskId, { phase: "executing", message: "executor turn 1" }), waveDeps);
  assert.ok(!row().includes("reviewers"), `generation-two running row must not show the old reviewers: ${row()}`);

  waveProgress(group, task, waveWorker(task.taskId, { phase: "reviewing", message: "review cycle 1", reviewers: ["second-attempt-reviewer"], reviewCycle: 1 }), waveDeps);
  assert.ok(row().endsWith(" · reviewers second-attempt-reviewer (reviewing)"), row());
  assert.ok(!row().includes("retry-reviewer"), row());
});

test("legacy persisted review records without scoping fields still load and render safely", () => {
  // A record written before #1063 has no generation stamp.
  const { task, row } = liveSeam("execute", "Legacy record");
  task.generation = 1;
  task.reviewStatus = { phase: "reviewing", reviewers: ["legacy-reviewer"], activity: ["review cycle 1"], updatedAt: task.createdAt };

  // Consistent phase/state and no delivered Continue: it still renders.
  transitionTaskState(task, "reviewing");
  assert.ok(row().endsWith(" · reviewers legacy-reviewer (reviewing)"), row());

  // The old delivered-continue suppression stays valid as the legacy-only
  // fallback: a delivered continue on an unstamped record still defers.
  task.commands.push({ instructionId: "continue-legacy", action: "continue", actor: "user", status: "delivered", createdAt: task.createdAt, deliveredAt: task.createdAt });
  assert.ok(!row().includes("reviewers"), `legacy record with a delivered continue keeps the fallback suppression: ${row()}`);

  // An inconsistent pairing is omitted even without a generation stamp.
  task.commands.length = 0;
  transitionTaskState(task, "running");
  assert.ok(!row().includes("reviewers"), `legacy stale (reviewing) while running is omitted: ${row()}`);
});

test("an in-place continuation scopes its review segment to the current generation", () => {
  const { task, group, inPlaceDeps, row } = liveSeam("inplace", "In-place continue");

  task.generation += 1;
  transitionTaskState(task, "running");
  inPlaceProgress(group, task, { phase: "reviewing", message: "review cycle 1", reviewers: ["inplace-reviewer-1"], reviewCycle: 1 }, inPlaceDeps);
  assert.ok(row().endsWith(" · reviewers inplace-reviewer-1 (reviewing)"), row());
  transitionTaskState(task, "paused_recoverable");

  startContinuation(task, "continue-inplace");
  inPlaceProgress(group, task, { phase: "executing", message: "continuation turn 1 in place" }, inPlaceDeps);
  assert.ok(!row().includes("reviewers"), `in-place executor working shows no reviewer segment: ${row()}`);

  inPlaceProgress(group, task, { phase: "reviewing", message: "review cycle 1", reviewers: ["inplace-reviewer-2"], reviewCycle: 1 }, inPlaceDeps);
  assert.ok(row().endsWith(" · reviewers inplace-reviewer-2 (reviewing) · continue delivered"), row());
  assert.ok(!row().includes("inplace-reviewer-1"), row());
});

test("research progress never creates review status and its row never grows a reviewer segment", () => {
  const { task, group, inPlaceDeps, row } = liveSeam("research", "Research task");
  const deps = inPlaceDeps as unknown as Parameters<typeof researchProgress>[3];

  task.generation += 1;
  transitionTaskState(task, "running");
  researchProgress(group, task, { phase: "executing", message: "reading sources" }, deps);
  researchProgress(group, task, { phase: "correcting", message: "re-checking sources", reviewers: ["not-a-reviewer"] }, deps);
  assert.equal(task.state, "running");
  assert.equal(task.reviewStatus, undefined, "research progress must keep not projecting review status");
  assert.ok(!row().includes("reviewers"), row());
});

test("the compact indicator line shows title, state, and runtime only", () => {
  const { task, group, waveDeps } = liveSeam("execute", "Compact row");
  const compactIndicator = new SubtaskIndicator({
    config: () => config,
    activeTaskEntries: () => [{ group, task }],
    isRuntimeActive: () => false,
    conflictGatePaths: () => undefined,
    recentActivity: () => [],
  }, false);
  let lines: string[] = [];
  compactIndicator.useContext({ ui: { setWidget: (_name: string, content: unknown) => { lines = (content as string[] | undefined) ?? []; } } });

  task.generation += 1;
  transitionTaskState(task, "running");
  waveProgress(group, task, waveWorker(task.taskId, { phase: "reviewing", message: "review cycle 1", reviewers: ["reviewer-a"], reviewCycle: 1 }), waveDeps);
  compactIndicator.render();
  assert.deepEqual(lines, ["⟳ 1 background subtask — Compact row (reviewing, 0s)"]);
});
