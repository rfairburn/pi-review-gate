import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BackgroundExecutionController,
  type BackgroundExecutionGroup,
  type BackgroundInspection,
  type BackgroundTaskRecord,
} from "../src/execution/background-controller";
import { normalizeConfig } from "../src/config";
import { transitionTaskState } from "../src/execution/task-state";
import { createState } from "../src/state";
import { controllerInternals, initGitRepo, waitFor } from "./helpers/background-controller-fixtures";

interface ControlledWorker {
  abort: AbortController;
  abortCount: number;
  settled: boolean;
}

interface ControlledFixture {
  controller: BackgroundExecutionController;
  workspace: string;
  workers: Map<string, ControlledWorker>;
  start: (title: string) => Promise<BackgroundInspection>;
  cleanup: () => Promise<void>;
}

function controlledConfig() {
  return normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      controlled: {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", ""] },
      },
    },
    execution: {
      maxWorkers: 2,
      workerResources: {
        default: { selection: { source: "external", id: "controlled" }, maxConcurrent: 2 },
      },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

function controlledRunner(workers: Map<string, ControlledWorker>) {
  return (_group: BackgroundExecutionGroup, task: BackgroundTaskRecord, abort: AbortController): Promise<void> => {
    transitionTaskState(task, "capturing");
    const worker: ControlledWorker = { abort, abortCount: 0, settled: false };
    workers.set(task.taskId, worker);
    return new Promise<void>((_resolve, reject) => {
      abort.signal.addEventListener("abort", () => {
        worker.abortCount += 1;
        reject(new Error(`controlled worker aborted: ${task.taskId}`));
      }, { once: true });
    }).finally(() => {
      worker.settled = true;
    });
  };
}

async function controlledFixture(): Promise<ControlledFixture> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-review-1415-save-failures-"));
  const workers = new Map<string, ControlledWorker>();
  const executionRoots = new Set<string>();
  const controller = new BackgroundExecutionController({
    pi: {},
    config: controlledConfig(),
    state: createState(),
    cwd: () => workspace,
    lifecycleRunner: controlledRunner(workers),
  });
  await initGitRepo(workspace);
  return {
    controller,
    workspace,
    workers,
    start: async (title: string) => {
      const started = await controller.start([{ title, instructions: "work", acceptanceCriteria: ["done"] }]);
      executionRoots.add(started.root);
      return started;
    },
    cleanup: async () => {
      controller.setFaultHooks(undefined);
      for (const worker of workers.values()) {
        if (!worker.abort.signal.aborted) worker.abort.abort(new Error("test fixture cleanup"));
      }
      await controller.shutdown().catch(() => undefined);
      await controller.detach().catch(() => undefined);
      for (const root of executionRoots) await rm(root, { recursive: true, force: true }).catch(() => undefined);
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

async function cleanupRestored(controller: BackgroundExecutionController | undefined): Promise<void> {
  if (!controller) return;
  await controller.shutdown().catch(() => undefined);
  await controller.detach().catch(() => undefined);
}

function savedTask(root: string, taskId: string): Promise<{
  state: string;
  commands: Array<{ action: string; status: string; acknowledgedAt?: string; error?: string }>;
}> {
  return readFile(join(root, "execution.json"), "utf8").then((contents) => {
    const saved = JSON.parse(contents) as { tasks: Array<{ taskId: string; state: string; commands: Array<{ action: string; status: string; acknowledgedAt?: string; error?: string }> }> };
    const task = saved.tasks.find((candidate) => candidate.taskId === taskId);
    assert.ok(task, `saved task ${taskId} is present`);
    return { state: task.state, commands: task.commands };
  });
}

test("#1415 shutdown attempts every group save and still settles workers after a rejected save", async () => {
  const fixture = await controlledFixture();
  let restored: BackgroundExecutionController | undefined;
  try {
    const first = await fixture.start("first shutdown group");
    const second = await fixture.start("second shutdown group");
    await waitFor(() => fixture.workers.size === 2);
    let publications = 0;
    // The first stopped-state save is rejected once. Later saves, including
    // worker settlement and the second group, must still be allowed.
    let rejected = false;
    fixture.controller.setFaultHooks({
      publishAssociations: () => { publications += 1; },
      save(context) {
        if (!rejected && context.executionId === first.executionId && context.taskStates?.includes("stopped_for_application_exit")) {
          rejected = true;
          throw new Error("injected #1415 shutdown save failure");
        }
      },
    });
    const associations = fixture.controller.associations();
    const publicationsBeforeShutdown = publications;
    await assert.rejects(() => fixture.controller.shutdown(), /injected #1415 shutdown save failure/);
    assert.equal(rejected, true);
    assert.ok(publications > publicationsBeforeShutdown, "shutdown still publishes associations");
    for (const worker of fixture.workers.values()) {
      assert.equal(worker.abortCount, 1);
      assert.equal(worker.settled, true);
    }
    assert.equal((fixture.controller as unknown as { runtimes: Map<string, unknown> }).runtimes.size, 0);
    assert.equal((await savedTask(first.root, first.tasks[0]!.taskId)).state, "stopped_for_application_exit");
    assert.equal((await savedTask(second.root, second.tasks[0]!.taskId)).state, "stopped_for_application_exit");

    await fixture.controller.detach();
    const restoredConfig = controlledConfig();
    restoredConfig.execution!.maxWorkers = 0;
    restored = new BackgroundExecutionController({
      pi: {}, config: restoredConfig, state: createState(), cwd: () => fixture.workspace,
    });
    await restored.restore(associations);
    // Recovery may reactivate an exit-stopped task; the durable records above
    // are the exact shutdown state, while restore must retain both task handles.
    assert.equal(restored.inspect(first.executionId).tasks[0]?.taskId, first.tasks[0]!.taskId);
    assert.equal(restored.inspect(second.executionId).tasks[0]?.taskId, second.tasks[0]!.taskId);
  } finally {
    await cleanupRestored(restored);
    await fixture.cleanup();
  }
});

test("#1415 interrupt still stops and reports a rejected prerequisite save after verified settlement", async () => {
  const fixture = await controlledFixture();
  try {
    const started = await fixture.start("interrupt after rejected save");
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => fixture.workers.has(taskId));
    const task = controllerInternals(fixture.controller).groups.get(started.executionId)!.tasks[0]!;
    let rejected = false;
    fixture.controller.setFaultHooks({
      save(context) {
        if (!rejected && context.executionId === started.executionId && task.interruptionMode !== undefined && task.commands.at(-1)?.status === "delivered") {
          rejected = true;
          throw new Error("injected #1415 interrupt prerequisite save failure");
        }
      },
    });
    await assert.rejects(() => fixture.controller.interrupt({
      executionId: started.executionId,
      taskId,
      mode: "interrupt_as_failure",
      instructionId: "interrupt-after-save-failure",
      actor: "user",
    }), /injected #1415 interrupt prerequisite save failure/);
    const inspection = fixture.controller.inspect(started.executionId, taskId);
    assert.equal(rejected, true);
    const worker = fixture.workers.get(taskId)!;
    assert.equal(worker.abortCount, 1);
    assert.equal(worker.settled, true);
    const settled = inspection.tasks[0]!;
    assert.equal(settled.state, "interrupted");
    const command = settled.commands.find((candidate) => candidate.instructionId === "interrupt-after-save-failure")!;
    assert.equal(command.status, "acknowledged");
    assert.ok(command.acknowledgedAt);
    const saved = await savedTask(started.root, taskId);
    assert.equal(saved.state, "interrupted");
    assert.equal(saved.commands.find((candidate) => candidate.action === "interrupt")?.status, "acknowledged");
  } finally {
    await fixture.cleanup();
  }
});

test("#1415 interrupt keeps merge blocked and never acknowledges an unverified writer after a save rejection", async () => {
  const fixture = await controlledFixture();
  try {
    const started = await fixture.start("unverified interrupt after rejected save");
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => fixture.workers.has(taskId));
    const task = controllerInternals(fixture.controller).groups.get(started.executionId)!.tasks[0]!;
    const runtime = (fixture.controller as unknown as {
      runtimes: Map<string, { captureCloseUnconfirmed?: string }>;
    }).runtimes.get(taskId)!;
    runtime.captureCloseUnconfirmed = "injected unverified writer";
    let rejected = false;
    let finalRejected = false;
    fixture.controller.setFaultHooks({
      save(context) {
        if (context.executionId !== started.executionId) return;
        if (!rejected && task.interruptionMode !== undefined && task.commands.at(-1)?.status === "delivered") {
          rejected = true;
          throw new Error("injected #1415 unverified interrupt save failure");
        }
        if (rejected && !finalRejected && task.interruptionMode === undefined && task.commands.at(-1)?.status === "failed") {
          finalRejected = true;
          throw new Error("injected #1415 final interrupt save failure");
        }
      },
    });
    await assert.rejects(() => fixture.controller.interrupt({
      executionId: started.executionId,
      taskId,
      mode: "interrupt_with_merge",
      instructionId: "unverified-interrupt-after-save-failure",
      actor: "user",
    }), /injected #1415 unverified interrupt save failure.*injected #1415 final interrupt save failure/);
    const inspection = fixture.controller.inspect(started.executionId, taskId);
    assert.equal(rejected, true);
    assert.equal(finalRejected, true);
    const worker = fixture.workers.get(taskId)!;
    assert.equal(worker.abortCount, 1);
    assert.equal(worker.settled, true);
    const settled = inspection.tasks[0]!;
    const command = settled.commands.find((candidate) => candidate.instructionId === "unverified-interrupt-after-save-failure")!;
    assert.equal(command.status, "failed");
    assert.equal(command.acknowledgedAt, undefined);
    assert.match(command.error ?? "", /Writer quiescence was not verified/);
    assert.equal(settled.commands.some((candidate) => candidate.action === "force_merge"), false);
    const saved = await savedTask(started.root, taskId);
    assert.notEqual(saved.commands.find((candidate) => candidate.action === "interrupt")?.status, "acknowledged");
    assert.equal(saved.commands.some((candidate) => candidate.action === "force_merge"), false);
  } finally {
    await fixture.cleanup();
  }
});

test("#1415 shutdown reports a synchronous save rejection during launch settlement", async () => {
  const fixture = await controlledFixture();
  const internals = fixture.controller as unknown as {
    syncActiveTasks: (group: BackgroundExecutionGroup) => void;
  };
  const originalSyncActiveTasks = internals.syncActiveTasks;
  const syncActiveTasks = originalSyncActiveTasks.bind(fixture.controller);
  let injected = false;
  try {
    const started = await fixture.start("synchronous shutdown save failure");
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => fixture.workers.has(taskId));
    internals.syncActiveTasks = (group) => {
      // The initial stopped-state save must succeed. The launch rejection then
      // changes the task error before its save, which is the synchronous prefix
      // that previously bypassed shutdown failure recording.
      if (!injected && group.tasks.some((task) =>
        task.taskId === taskId && task.error?.includes("controlled worker aborted"))) {
        injected = true;
        throw new Error("injected #1415 synchronous launch-settlement save failure");
      }
      syncActiveTasks(group);
    };

    await assert.rejects(
      () => fixture.controller.shutdown(),
      /injected #1415 synchronous launch-settlement save failure/,
    );
    assert.equal(injected, true);
    const worker = fixture.workers.get(taskId)!;
    assert.equal(worker.abortCount, 1);
    assert.equal(worker.settled, true);
    assert.equal((fixture.controller as unknown as { runtimes: Map<string, unknown> }).runtimes.size, 0);
    assert.equal((fixture.controller as unknown as { saveTails: Map<string, unknown> }).saveTails.size, 0);
  } finally {
    internals.syncActiveTasks = originalSyncActiveTasks;
    await fixture.cleanup();
  }
});

test("#1415 shutdown does not publish partial associations after an unrelated cleanup failure", async () => {
  const fixture = await controlledFixture();
  const internals = fixture.controller as unknown as {
    cleanupSettledArtifacts: (onSaveError?: (error: unknown) => void) => Promise<void>;
  };
  const originalCleanup = internals.cleanupSettledArtifacts;
  let rejected = false;
  const publications: unknown[] = [];
  try {
    const started = await fixture.start("partial cleanup must remain unpublished");
    const group = controllerInternals(fixture.controller).groups.get(started.executionId)!;
    const task = group.tasks[0]!;
    task.waveRoot = join(fixture.workspace, "partially-cleaned-wave");
    internals.cleanupSettledArtifacts = async () => {
      // Model a non-save cleanup refusal after the current references have
      // been cleared. An earlier save error must not make shutdown publish
      // this partially cleaned snapshot as a fallback.
      task.waveRoot = undefined;
      task.bundle = undefined;
      throw new Error("injected #1415 non-save cleanup failure");
    };
    fixture.controller.setFaultHooks({
      save(context) {
        if (!rejected && context.executionId === started.executionId
          && context.taskStates?.includes("stopped_for_application_exit")) {
          rejected = true;
          throw new Error("injected #1415 earlier save failure");
        }
      },
      publishAssociations() {
        publications.push(fixture.controller.associations());
      },
    });

    await assert.rejects(
      () => fixture.controller.shutdown(),
      /injected #1415 non-save cleanup failure/,
    );
    assert.equal(rejected, true);
    assert.equal(publications.length, 0, "an unrelated cleanup refusal must not trigger fallback publication");
  } finally {
    internals.cleanupSettledArtifacts = originalCleanup;
    await fixture.cleanup();
  }
});
