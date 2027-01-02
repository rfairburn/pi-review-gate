/**
 * Issue #596 part 2 — the lifecycle seam that turns an adapter attention notice
 * into one actionable orchestrator wake.
 *
 * A Windows ShellStart job whose shell root exited without a readable
 * job-object ownership record keeps background readiness blocked forever (fail
 * closed). The Pi executor surfaces that with `ExecutorRequest.onAttention`,
 * which the workers forward as a progress update flagged `attention: true`.
 * These regressions drive the real progress handlers (wave, wave continuation,
 * and in-place) with synthetic lifecycle capabilities and pin what must follow:
 * exactly one "attention" wake per flagged update, delivered after the progress
 * is persisted, with the task still RUNNING, no second ordinary state wake, and
 * no wake at all for an unflagged update or another task's update — and no wake
 * or state projection at all once shutdown has stopped the task. The rest of
 * the file pins the adapter-side decision that produces the notice, which is a
 * pure function of the readiness sample the blocked wait already takes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import type { TrackedBackgroundProcess } from "../src/background-process-readiness";
import {
  blockedSettlementAttentionDecision,
  blockedSettlementNotice,
  type BlockedSettlementAttentionState,
} from "../src/execution/adapters/pi-model";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { ContinuationProgressUpdate, SubtaskProgressUpdate } from "../src/execution/types";
import { inPlaceProgress, type InPlaceLifecycleDeps } from "../src/execution/inplace-task-lifecycle";
import { TaskEventPublication } from "../src/execution/task-event-publication";
import {
  waveContinuationProgress,
  waveProgress,
  type WaveLifecycleDeps,
} from "../src/execution/wave-task-lifecycle";
import type { WaveProgressUpdate } from "../src/execution/wave-controller";
import type { ReviewGateState } from "../src/state";
import {
  newTask,
  transitionTaskState,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
} from "../src/execution/task-state";

const config: ReviewGateConfig = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });

const NOTICE = "Settlement of this task is blocked by background job(s) jobU (unverifiable job).";

interface CapturedWake {
  kind: string;
  content: string;
  /** The task state when the wake was raised. */
  state: string;
  /** How many durable saves had completed when the wake fired. */
  saves: number;
  /** The persistence-synced snapshot the wake carried, when it carried one. */
  snapshotState?: string;
  snapshotRevision?: number;
}

function syntheticTask(): BackgroundTaskRecord {
  const task = newTask({
    title: "blocked settlement",
    instructions: "run the background job and report",
    acceptanceCriteria: ["the job's outcome is reported"],
  });
  transitionTaskState(task, "running");
  return task;
}

function syntheticGroup(kind: BackgroundTaskKind, task: BackgroundTaskRecord): BackgroundExecutionGroup {
  const now = new Date().toISOString();
  return {
    version: 3,
    revision: 4,
    integritySha256: "0".repeat(64),
    executionId: `exec-${kind}-blocked`,
    kind,
    root: "/synthetic/execution-root",
    cwd: "/synthetic/workspace",
    createdAt: now,
    updatedAt: now,
    tasks: [task],
  };
}

/**
 * Real progress handler, synthetic capabilities: the save counter lets a test
 * prove the wake is chained after persistence, and every wake is recorded with
 * the state it saw. No controller authority is used or reachable.
 */
/**
 * `gate` defers every persistence resolution so a test can stop the task in
 * the window between the save starting and the wake being raised — exactly the
 * shutdown window the notice must respect.
 */
function lifecycleDeps(
  wakes: CapturedWake[],
  activity: Array<{ phase: string; message: string }>,
  options: { gate?: Promise<void> } = {},
) {
  const saves: { count: number } = { count: 0 };
  const persistence = {
    save: async () => {
      if (options.gate) await options.gate;
      saves.count += 1;
      return {
        revision: 4 + saves.count,
        updatedAt: new Date().toISOString(),
        peakConcurrency: 1,
        integritySha256: "0".repeat(64),
      };
    },
    publishAssociations: async () => undefined,
  };
  const wake = {
    wake: async (
      task: BackgroundTaskRecord,
      kind: string,
      content: string,
      eventSnapshot?: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord },
    ) => {
      wakes.push({
        kind,
        content,
        state: task.state,
        saves: saves.count,
        snapshotState: eventSnapshot?.task.state,
        snapshotRevision: eventSnapshot?.group.revision,
      });
    },
  };
  const shared = {
    persistence,
    notify: () => undefined,
    wake,
    activity: { add: (_task: BackgroundTaskRecord, phase: string, message: string) => { activity.push({ phase, message }); } },
    dispatch: { record: () => undefined },
    indicator: { update: () => undefined },
  };
  const events = new TaskEventPublication({ ...shared, ...persistence, ...wake, bookkeeping: { tolerate: async (_task, _step, run) => { await run(); } } });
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
  const inPlaceDeps: InPlaceLifecycleDeps = {
    ...shared,
    events,
    config: { forGroup: () => config, scopedModels: () => [] },
    executor: {} as unknown as InPlaceLifecycleDeps["executor"],
    steering: {} as unknown as InPlaceLifecycleDeps["steering"],
    live: { runtime: () => undefined },
    artifactDir: () => "/synthetic/artifacts",
  };
  return { waveDeps, inPlaceDeps, saves };
}

/** The wake chain is `save().then(wake)`, so one macrotask settles it. */
async function settled(): Promise<void> {
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
}

function subtask(taskId: string, overrides: Partial<SubtaskProgressUpdate> = {}): SubtaskProgressUpdate {
  return { phase: "executing", message: NOTICE, subtaskId: taskId, ...overrides };
}

function waveUpdate(subtaskUpdate: SubtaskProgressUpdate): WaveProgressUpdate {
  return {
    phase: "working",
    message: `${subtaskUpdate.subtaskId}: ${subtaskUpdate.message}`,
    subtask: subtaskUpdate,
  };
}

test("a wave attention progress update produces exactly one attention wake and leaves the task running", async () => {
  const task = syntheticTask();
  const group = syntheticGroup("execute", task);
  const wakes: CapturedWake[] = [];
  const activity: Array<{ phase: string; message: string }> = [];
  const { waveDeps } = lifecycleDeps(wakes, activity);

  waveProgress(group, task, waveUpdate(subtask(task.taskId, { message: "executor turn 1 running" })), waveDeps);
  await settled();
  assert.equal(wakes.length, 0, "an ordinary running update for an already-running task stays passive (no state transition)");

  waveProgress(group, task, waveUpdate(subtask(task.taskId, { attention: true })), waveDeps);
  await settled();
  assert.deepEqual(wakes.map((entry) => entry.kind), ["attention"], "the flagged update adds exactly one attention wake");
  const attention = wakes[0]!;
  assert.equal(attention.content, `${task.taskId}: ${NOTICE}`, "the aggregate worker message is what the orchestrator reads");
  assert.equal(attention.state, "running", "the notice changes no task state");
  assert.equal(attention.snapshotState, "running", "the delivered snapshot carries the real running state");
  assert.ok(attention.saves >= 1, "the wake is chained after the progress was persisted");
  assert.equal(attention.snapshotRevision, 4 + attention.saves, "the snapshot revision is the persisted one");
  assert.equal(task.state, "running");
  assert.ok(
    activity.some((entry) => entry.message === `${task.taskId}: ${NOTICE}`),
    "the notice is also recorded in the task's activity feed",
  );
});

test("an unflagged wave update and another task's flagged update raise no attention wake", async () => {
  const task = syntheticTask();
  const group = syntheticGroup("execute", task);
  const wakes: CapturedWake[] = [];
  const activity: Array<{ phase: string; message: string }> = [];
  const { waveDeps } = lifecycleDeps(wakes, activity);

  waveProgress(group, task, waveUpdate(subtask(task.taskId, { attention: undefined })), waveDeps);
  waveProgress(group, task, waveUpdate(subtask(task.taskId, { subtaskId: `${task.taskId}-other`, attention: true })), waveDeps);
  await settled();
  assert.equal(wakes.length, 0, "passive activity and another task's notice never wake this task");
  assert.equal(task.state, "running");
});

test("a continuation attention progress update raises one attention wake with the task still running", async () => {
  const task = syntheticTask();
  const group = syntheticGroup("execute", task);
  const wakes: CapturedWake[] = [];
  const activity: Array<{ phase: string; message: string }> = [];
  const { waveDeps } = lifecycleDeps(wakes, activity);

  const update: ContinuationProgressUpdate = { phase: "executing", message: NOTICE, subtaskId: task.taskId, attention: true };
  waveContinuationProgress(group, task, update, waveDeps);
  await settled();
  assert.deepEqual(wakes.map((entry) => entry.kind), ["attention"], "exactly one wake, of the actionable kind");
  assert.equal(wakes[0]!.content, NOTICE);
  assert.equal(wakes[0]!.state, "running");
  assert.ok(wakes[0]!.saves >= 1, "delivered after the durable save");
  assert.equal(task.state, "running");
});

test("an in-place attention progress update raises one attention wake with the task still running", async () => {
  const task = syntheticTask();
  const group = syntheticGroup("inplace", task);
  const wakes: CapturedWake[] = [];
  const activity: Array<{ phase: string; message: string }> = [];
  const { inPlaceDeps } = lifecycleDeps(wakes, activity);

  inPlaceProgress(group, task, { phase: "executing", message: NOTICE, subtaskId: task.taskId, attention: true }, inPlaceDeps);
  await settled();
  assert.deepEqual(wakes.map((entry) => entry.kind), ["attention"], "the in-place lifecycle wakes identically");
  assert.equal(wakes[0]!.content, NOTICE);
  assert.equal(wakes[0]!.state, "running");
  assert.ok(wakes[0]!.saves >= 1, "delivered after the durable save");
  assert.equal(task.state, "running");

  // A plain in-place progress update keeps its existing behavior unchanged.
  wakes.length = 0;
  const other = syntheticTask();
  transitionTaskState(other, "queued");
  const otherGroup = syntheticGroup("inplace", other);
  inPlaceProgress(otherGroup, other, { phase: "executing", message: "executor turn 1 running in place" }, inPlaceDeps);
  await settled();
  assert.deepEqual(wakes.map((entry) => entry.kind), ["state"], "an unflagged update raises only the ordinary state wake");
  assert.equal(other.state, "running");
});

/**
 * Shutdown sets `stopped_for_application_exit`, awaits the durable save, and
 * only then aborts the executors — so an attention notice can land on a task
 * that is already stopped. A notice is observational activity: it must never
 * project the stopped task back to running, and it must not wake it either.
 */
function stoppedTask(): BackgroundTaskRecord {
  const task = syntheticTask();
  transitionTaskState(task, "stopped_for_application_exit");
  return task;
}

test("a flagged update on a task already stopped for application exit neither restarts it nor wakes it", async () => {
  const wakes: CapturedWake[] = [];
  const activity: Array<{ phase: string; message: string }> = [];

  const waveTask = stoppedTask();
  const waveGroup = syntheticGroup("execute", waveTask);
  const { waveDeps } = lifecycleDeps(wakes, activity);
  waveProgress(waveGroup, waveTask, waveUpdate(subtask(waveTask.taskId, { attention: true })), waveDeps);
  await settled();
  assert.equal(waveTask.state, "stopped_for_application_exit", "the wave notice may not resurrect a stopped task");
  assert.equal(wakes.length, 0, "neither a state nor an attention wake for a stopped task");

  waveContinuationProgress(waveGroup, waveTask, { phase: "executing", message: NOTICE, subtaskId: waveTask.taskId, attention: true }, waveDeps);
  await settled();
  assert.equal(waveTask.state, "stopped_for_application_exit", "the continuation notice may not resurrect it either");
  assert.equal(wakes.length, 0, "still no wake of any kind");

  const inPlaceTask = stoppedTask();
  const inPlaceGroup = syntheticGroup("inplace", inPlaceTask);
  const { inPlaceDeps } = lifecycleDeps(wakes, activity);
  inPlaceProgress(inPlaceGroup, inPlaceTask, { phase: "executing", message: NOTICE, subtaskId: inPlaceTask.taskId, attention: true }, inPlaceDeps);
  await settled();
  assert.equal(inPlaceTask.state, "stopped_for_application_exit", "the in-place notice may not resurrect it either");
  assert.equal(wakes.length, 0, "still no wake of any kind");
  assert.ok(
    activity.filter((entry) => entry.message.includes(NOTICE)).length === 3,
    "the notices stay recorded as activity — only the transition and the wake are suppressed",
  );
});

test("an attention wake is dropped when shutdown stops the task while its notice is still persisting", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolvePromise) => { release = resolvePromise; });
  const task = syntheticTask();
  const group = syntheticGroup("execute", task);
  const wakes: CapturedWake[] = [];
  const { waveDeps } = lifecycleDeps(wakes, [], { gate });

  waveProgress(group, task, waveUpdate(subtask(task.taskId, { attention: true })), waveDeps);
  await settled();
  assert.equal(wakes.length, 0, "the wake is still chained behind the in-flight save");
  assert.equal(task.state, "running", "the flagged update changed nothing while the task was running");

  // The shutdown window: the save has started, the abort has already landed.
  transitionTaskState(task, "stopped_for_application_exit");
  release();
  for (let turn = 0; turn < 3; turn += 1) await settled();
  assert.deepEqual(wakes.map((entry) => entry.kind), [], "a notice whose task stopped mid-save is dropped, not delivered");
  assert.equal(task.state, "stopped_for_application_exit", "and it stays stopped");
});

/**
 * The adapter-side attention decision itself, driven deterministically. It is
 * pure over `(sample, now, settledGeneration, state)` and is evaluated on the
 * readiness samples the blocked wait already takes, so these pin the rules
 * without a child process or a wall-clock race: the grace counts continuous
 * observation of one exact blocker set, a notice is told at most once per set
 * per settled generation, and the settled generation is only a re-notify
 * trigger — never evidence that a turn completed.
 */
const GRACE_MS = 15_000;

function flagged(...ids: string[]): TrackedBackgroundProcess[] {
  return ids.map((id) => ({
    id,
    label: `${id} ownership`,
    pid: 4_000,
    processGroupId: 4_000,
    ownershipMarker: `C:/owned/${id}.job`,
    ownership: "unverifiable" as const,
  }));
}

function positivelyRunning(...ids: string[]): TrackedBackgroundProcess[] {
  return ids.map((id) => ({
    id,
    label: `${id} ownership`,
    pid: 4_000,
    processGroupId: 4_000,
    ownershipMarker: `C:/owned/${id}.job`,
  }));
}

function attentionHarness(graceMs: number = GRACE_MS): {
  notices: string[];
  sample: (running: TrackedBackgroundProcess[], now: number, settledGeneration?: number, executorBusy?: boolean) => void;
} {
  let state: BlockedSettlementAttentionState = { graceMs };
  const notices: string[] = [];
  return {
    notices,
    sample(running, now, settledGeneration = 1, executorBusy = false) {
      const decision = blockedSettlementAttentionDecision(running, now, settledGeneration, state, executorBusy);
      state = decision.state;
      if (decision.notice !== undefined) notices.push(decision.notice);
    },
  };
}

test("the blocked-settlement grace counts continuous observation of one exact blocker set", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA", "jobB"), 0);
  harness.sample(flagged("jobA", "jobB"), GRACE_MS - 1);
  assert.equal(harness.notices.length, 0, "no notice may precede the grace period");

  harness.sample(flagged("jobA", "jobB"), GRACE_MS);
  assert.equal(harness.notices.length, 1, "the continuously blocked set is told once the grace elapses");
  assert.ok(harness.notices[0]!.includes("jobA") && harness.notices[0]!.includes("jobB"), harness.notices[0]!);

  for (const now of [GRACE_MS * 2, GRACE_MS * 5, GRACE_MS * 9]) harness.sample(flagged("jobA", "jobB"), now);
  assert.equal(harness.notices.length, 1, "a persistent blocker is never told twice in a loop");
});

test("a blocker clearing just before the grace expires restarts it for the remaining job", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA", "jobB"), 0);
  harness.sample(flagged("jobA", "jobB"), GRACE_MS - 1);
  assert.equal(harness.notices.length, 0, "nothing is told while both jobs are still blocked");

  // jobB's ownership record verifies and clears just before the grace ends.
  harness.sample(flagged("jobA"), GRACE_MS);
  harness.sample(flagged("jobA"), GRACE_MS * 2 - 1);
  assert.equal(harness.notices.length, 0, "the remaining job must not inherit the elapsed grace");

  harness.sample(flagged("jobA"), GRACE_MS * 2);
  assert.equal(harness.notices.length, 1, "the remaining blocker is told after its own full grace");
  assert.ok(harness.notices[0]!.includes("jobA") && !harness.notices[0]!.includes("jobB"), harness.notices[0]!);
});

test("a flag flap on one entry restarts the grace instead of carrying it over", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA"), 0);
  harness.sample(flagged("jobA"), GRACE_MS - 1);
  // One sample where the entry is positively proven running: there is no
  // blocked set at all, so the accumulated grace is void.
  harness.sample(positivelyRunning("jobA"), GRACE_MS);
  harness.sample(flagged("jobA"), GRACE_MS + 1);
  assert.equal(harness.notices.length, 0, "a regressed flag must not be announced on the earlier elapsed time");
  harness.sample(flagged("jobA"), GRACE_MS * 2);
  assert.equal(harness.notices.length, 0, "the restarted grace still has one millisecond to run");
  harness.sample(flagged("jobA"), GRACE_MS * 2 + 1);
  assert.equal(harness.notices.length, 1, "the re-armed set is told after its own full grace");
});

test("a newly added already-flagged job does not inherit elapsed grace", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA"), 0);
  harness.sample(flagged("jobA"), GRACE_MS - 1);
  harness.sample(flagged("jobA", "jobC"), GRACE_MS + 500);
  assert.equal(harness.notices.length, 0, "a job cannot be announced on time it was never observed for");
  harness.sample(flagged("jobA", "jobC"), GRACE_MS * 2 + 499);
  assert.equal(harness.notices.length, 0, "the new set still has its own grace to run");
  harness.sample(flagged("jobA", "jobC"), GRACE_MS * 2 + 500);
  assert.equal(harness.notices.length, 1, "the new set is told after its own full grace");
  assert.ok(harness.notices[0]!.includes("jobA") && harness.notices[0]!.includes("jobC"), harness.notices[0]!);
});

test("one positively running job means an ordinary wait that is never announced", () => {
  const harness = attentionHarness();
  for (const now of [0, GRACE_MS, GRACE_MS * 3, GRACE_MS * 7]) {
    harness.sample([...flagged("jobA"), ...positivelyRunning("jobB")], now);
  }
  assert.equal(harness.notices.length, 0, "proven-live ownership is not a blocked ownership episode");
});

test("a later settled generation re-surfaces the same blocker exactly once, after a full fresh grace", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA"), 0, 1);
  harness.sample(flagged("jobA"), GRACE_MS, 1);
  assert.equal(harness.notices.length, 1, "the first blocked set is told once");

  // A replacement turn started and ended between samples of the same blocker
  // (no busy sample was ever observed). The generation is never proof of
  // anything; it only starts a new episode with its own full grace.
  harness.sample(flagged("jobA"), GRACE_MS + 100, 2);
  harness.sample(flagged("jobA"), GRACE_MS * 2 + 99, 2);
  assert.equal(harness.notices.length, 1, "the same blocker cannot inherit grace across turns");
  harness.sample(flagged("jobA"), GRACE_MS * 2 + 100, 2);
  assert.equal(harness.notices.length, 2, "the blocker is surfaced again after a full grace");
  for (const now of [GRACE_MS * 3, GRACE_MS * 6]) harness.sample(flagged("jobA"), now, 2);
  assert.equal(harness.notices.length, 2, "never in a loop within one generation");
});

test("a blocker that flaps after it was announced is announced again after a fresh grace, same generation", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA"), 0);
  harness.sample(flagged("jobA"), GRACE_MS);
  assert.equal(harness.notices.length, 1, "the first episode is told once");

  // jobA is positively running for one sample, then unverifiable again, all
  // within settled generation 1: the earlier notice must not silence the new
  // episode forever.
  harness.sample(positivelyRunning("jobA"), GRACE_MS + 100);
  harness.sample(flagged("jobA"), GRACE_MS + 200);
  harness.sample(flagged("jobA"), GRACE_MS * 2 + 199);
  assert.equal(harness.notices.length, 1, "the new episode waits out its own full grace");
  harness.sample(flagged("jobA"), GRACE_MS * 2 + 200);
  assert.equal(harness.notices.length, 2, "the new episode is told exactly once");
  for (const now of [GRACE_MS * 3, GRACE_MS * 6]) harness.sample(flagged("jobA"), now);
  assert.equal(harness.notices.length, 2, "and never in a loop");
});

test("a busy executor (steered turn held open past the grace) is never announced; a fresh grace follows its end", () => {
  const harness = attentionHarness();
  harness.sample(flagged("jobA"), 0);
  harness.sample(flagged("jobA"), GRACE_MS - 1_000);
  // A steer starts a replacement turn before the first grace expires and the
  // turn stays active well past the original deadline.
  for (const now of [GRACE_MS - 500, GRACE_MS, GRACE_MS * 2, GRACE_MS * 4]) harness.sample(flagged("jobA"), now, 1, true);
  assert.equal(harness.notices.length, 0, "unverifiable ownership is not the only blocker while the executor works");

  // The turn ends (generation 2) with the same blocker remaining.
  harness.sample(flagged("jobA"), GRACE_MS * 4 + 100, 2);
  harness.sample(flagged("jobA"), GRACE_MS * 5 + 99, 2);
  assert.equal(harness.notices.length, 0, "the busy period earns no grace");
  harness.sample(flagged("jobA"), GRACE_MS * 5 + 100, 2);
  assert.equal(harness.notices.length, 1, "told once the blocker alone has held for a full grace");

  // A later steer makes the executor busy again: nothing new while busy, and
  // one more notice after a fresh grace once it is idle.
  harness.sample(flagged("jobA"), GRACE_MS * 6, 2, true);
  harness.sample(flagged("jobA"), GRACE_MS * 8, 3, true);
  assert.equal(harness.notices.length, 1, "never announced while busy, even after a notice");
  harness.sample(flagged("jobA"), GRACE_MS * 8 + 1, 3);
  harness.sample(flagged("jobA"), GRACE_MS * 9, 3);
  assert.equal(harness.notices.length, 1, "the next idle episode still has one millisecond of grace");
  harness.sample(flagged("jobA"), GRACE_MS * 9 + 1, 3);
  assert.equal(harness.notices.length, 2, "the next idle episode is told once after its own grace");
});

/** The fixed cleanup and recovery text must survive a maximum-size notice. */
const REQUIRED_NOTICE_TEXT = [
  "Settlement of this task is blocked by background job(s)",
  "ownership evidence does not verify that their processes are gone",
  "process cleanup is unverified",
  "the executor cannot complete, and nothing is reviewed or landed",
  "not a successful completion",
  "neither a ShellStop acknowledgement nor a missing launcher PID is sufficient by itself",
  "does not guarantee writer quiescence or a checkpoint",
  "SubtasksInterrupt with interrupt_as_failure attempts to stop the task without landing",
  "an in-place task's writes stay in the workspace",
];

test("a maximum-size blocked-settlement notice keeps its cleanup and recovery instructions", () => {
  const wide: TrackedBackgroundProcess[] = Array.from({ length: 8 }, (_, index) => ({
    id: `job-${index}-${"x".repeat(60)}`,
    label: `${"long-label-".repeat(8)}${index}`,
    pid: 5_000 + index,
    processGroupId: 5_000 + index,
    ownershipMarker: `C:/owned/${index}.job`,
    ownership: "unverifiable" as const,
  }));
  assert.ok(wide.every((job) => job.id.length >= 60 && job.label.length >= 80), "the fixture entries are at their caps");

  const notice = blockedSettlementNotice(wide);
  assert.ok(notice.length <= 1_200, `the notice stays bounded (${notice.length} chars)`);
  assert.ok(!notice.includes("\n"), "the notice stays one paragraph");
  for (const required of REQUIRED_NOTICE_TEXT) {
    assert.ok(notice.includes(required), `a maximum-size notice must keep "${required}": ${notice}`);
  }

  const overflow = blockedSettlementNotice([...wide, ...wide.slice(0, 4).map((job, index) => ({ ...job, id: `extra-${index}` }))]);
  assert.ok(overflow.length <= 1_200, `the overflow notice stays bounded (${overflow.length} chars)`);
  assert.ok(overflow.includes("+4 more"), `unlisted blockers are counted: ${overflow}`);
  for (const required of REQUIRED_NOTICE_TEXT) {
    assert.ok(overflow.includes(required), `an overflow notice must keep "${required}": ${overflow}`);
  }

  const single = blockedSettlementNotice(flagged("jobU"));
  assert.ok(single.includes("jobU"), "a single blocker is named");
  for (const required of REQUIRED_NOTICE_TEXT) {
    assert.ok(single.includes(required), `a single-blocker notice must keep "${required}"`);
  }
  // The same notice reaches in-place tasks, which have no captured
  // checkpoint, and interruption itself may fail to verify quiescence: the
  // recovery text must never promise a checkpoint or verified cleanup.
  for (const overclaim of ["keeps the verified checkpoint", "verified checkpoint", "only a verified terminal ownership record"]) {
    assert.ok(!single.includes(overclaim), `the notice must not claim "${overclaim}": ${single}`);
  }
});
