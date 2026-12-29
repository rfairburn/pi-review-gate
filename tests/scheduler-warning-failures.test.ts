/** #1442: a queued task whose settings changed gets a warning before it is
 *  dispatched. The warning must be saved first; showing it is best effort. A
 *  failure of either must not stop the scheduler, leak a worker slot or escape
 *  as an unhandled rejection. The real controller, queue, pool and group store
 *  run here; only the worker itself is replaced through `lifecycleRunner`. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import { BackgroundExecutionController, type BackgroundExecutionGroup } from "../src/execution/background-controller";
import type { ExecutorPoolScheduler } from "../src/execution/executor-pool";
import { transitionTaskState } from "../src/execution/task-state";
import { createState } from "../src/state";
import { controllerInternals, waitFor } from "./helpers/background-controller-fixtures";

const SETTINGS_WARNING = /^review gate: Current \/review-settings differ from the settings used by the prior /;
const NOT_SAVED = /stays queued because its settings-change warning could not be saved: injected save failure/;

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

interface Fixture {
  controller: BackgroundExecutionController;
  config: ReturnType<typeof normalizeConfig>;
  root: string;
  launches: string[];
  notices: string[];
  unhandled: unknown[];
  hooks: {
    save?: (executionId: string | undefined) => void | Promise<void>;
    notify?: (message: string) => void | Promise<void>;
    restoreReconciling?: () => void | Promise<void>;
  };
  start: (title: string, options?: { count?: number; pinned?: boolean }) => Promise<string>;
  settle: (title: string) => void;
  group: (executionId: string) => BackgroundExecutionGroup;
  leases: () => number;
  reservations: () => number;
  idle: () => Promise<void>;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-1442-")));
  const agent = (id: string) => ({
    adapter: "run-as-binary",
    command: process.execPath,
    execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", id] },
  });
  const config = normalizeConfig({
    enabled: true,
    retainBundles: "always",
    review: { activeReviewers: [] },
    externalAgents: { main: agent("main"), pinned: agent("pinned") },
    execution: {
      maxWorkers: 1,
      workerResources: {
        main: { selection: { source: "external", id: "main" }, maxConcurrent: 1 },
        pinned: { selection: { source: "external", id: "pinned" }, maxConcurrent: 1 },
      },
      routes: { execute: [{ resourceId: "main" }], research: [] },
    },
  });
  const launches: string[] = [];
  const notices: string[] = [];
  const unhandled: unknown[] = [];
  const hooks: Fixture["hooks"] = {};
  const running = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const roots = new Set<string>();
  const controller = new BackgroundExecutionController({
    pi: {},
    config,
    state: createState(),
    cwd: () => root,
    notify: (message) => { notices.push(message); return hooks.notify?.(message); },
    faults: {
      save: (context) => hooks.save?.(context.executionId),
      restoreReconciling: () => hooks.restoreReconciling?.(),
    },
    lifecycleRunner: (_group, task, abort) => {
      const title = task.definition.title;
      launches.push(title);
      transitionTaskState(task, "running");
      task.pendingContinuation = undefined;
      const worker = deferred();
      abort.signal.addEventListener("abort", () => worker.reject(new Error("aborted")), { once: true });
      running.set(title, {
        resolve: () => { transitionTaskState(task, "reported"); worker.resolve(); },
        reject: worker.reject,
      });
      return worker.promise;
    },
  });
  const internals = controller as unknown as {
    pumping: boolean;
    pool: ExecutorPoolScheduler;
    workerReservations: Set<unknown>;
  };
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const fixture: Fixture = {
    controller, config, root, launches, notices, unhandled, hooks,
    start: async (title, options = {}) => {
      const started = await controller.start(
        Array.from({ length: options.count ?? 1 }, (_, index) => ({
          title: options.count ? `${title}${index + 1}` : title, instructions: title, acceptanceCriteria: ["done"],
        })),
        "inplace",
        undefined,
        options.pinned ? { scheduledTaskId: "nightly", workerResourceId: "pinned" } : undefined,
      );
      roots.add(started.root);
      return started.executionId;
    },
    settle: (title) => running.get(title)!.resolve(),
    group: (executionId) => controllerInternals(controller).groups.get(executionId)!,
    leases: () => internals.pool.capacitySnapshot().activeLeases,
    reservations: () => internals.workerReservations.size,
    idle: async () => {
      await waitFor(() => !internals.pumping, 10_000);
      // Unhandled rejections are reported after the microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
  try {
    await run(fixture);
    await fixture.idle();
    assert.deepEqual(unhandled, [], "no scheduler rejection was left unhandled");
  } finally {
    hooks.save = undefined;
    hooks.notify = undefined;
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    process.off("unhandledRejection", onUnhandled);
    for (const path of [root, ...roots]) await rm(path, { recursive: true, force: true });
  }
}

/** A is a continuation queued behind a running blocker, with settings changed
 *  since its first run. B is an ordinary task queued after it. */
async function queueBehindBlocker(fixture: Fixture): Promise<{ a: string; b: string; taskA: string }> {
  const { controller, config } = fixture;
  const a = await fixture.start("A");
  const taskA = controller.inspect(a).tasks[0]!.taskId;
  await waitFor(() => fixture.launches.length === 1);
  await controller.interrupt({ executionId: a, taskId: taskA, mode: "interrupt_as_failure", instructionId: "stop-a", actor: "user" });
  await fixture.start("blocker");
  await waitFor(() => fixture.launches.length === 2);
  await controller.continueTask({ executionId: a, taskId: taskA, instructions: "go on", instructionId: "continue-a", actor: "user" });
  const b = await fixture.start("B");
  config.retainBundles = "never";
  assert.equal(controller.inspect(a).tasks[0]!.state, "queued");
  assert.equal(controller.inspect(b).tasks[0]!.state, "queued");
  fixture.launches.length = 0;
  fixture.notices.length = 0;
  return { a, b, taskA };
}

const activity = (fixture: Fixture, executionId: string): string[] =>
  fixture.group(executionId).tasks[0]!.activity.map((event) => event.message);

test("#1442 control: the settings warning is saved, then shown, before the continuation is dispatched", async () => {
  await withFixture(async (fixture) => {
    const { a } = await queueBehindBlocker(fixture);
    let seen: { launched: number; saved: boolean } | undefined;
    fixture.hooks.notify = async (message) => {
      if (!SETTINGS_WARNING.test(message)) return;
      const saved = await readFile(join(fixture.group(a).root, "execution.json"), "utf8");
      seen = { launched: fixture.launches.length, saved: saved.includes("differ from the settings used by the prior") };
    };
    fixture.settle("blocker");
    await waitFor(() => fixture.launches.length === 1);
    assert.deepEqual(seen, { launched: 0, saved: true });
    assert.deepEqual(fixture.launches, ["A"]);
    fixture.settle("A");
    await waitFor(() => fixture.launches.length === 2);
    assert.deepEqual(fixture.launches, ["A", "B"]);
    assert.equal(fixture.leases(), 1);
    fixture.settle("B");
    await waitFor(() => fixture.leases() === 0);
  });
});

for (const [name, fail] of [
  ["rejects", async () => { throw new Error("injected display failure"); }],
  ["throws", () => { throw new Error("injected display failure"); }],
] as const) {
  test(`#1442 a saved warning whose display ${name} is recorded and dispatch continues`, async () => {
    await withFixture(async (fixture) => {
      const { a } = await queueBehindBlocker(fixture);
      fixture.hooks.notify = fail;
      fixture.settle("blocker");
      await waitFor(() => fixture.launches.length === 1, 5_000);
      assert.deepEqual(fixture.launches, ["A"]);
      assert.ok(activity(fixture, a).some((message) => /warning was saved but could not be shown: injected display failure/.test(message)));
      assert.deepEqual([fixture.leases(), fixture.reservations()], [1, 0]);
      fixture.settle("A");
      await waitFor(() => fixture.launches.length === 2, 5_000);
      fixture.settle("B");
      await waitFor(() => fixture.leases() === 0);
      assert.equal(fixture.reservations(), 0);
    });
  });
}

for (const displayFails of [false, true]) {
  test(`#1442 a warning that cannot be saved leaves its task queued and starts the next one${displayFails ? ", even when the report cannot be shown" : ""}`, async () => {
    await withFixture(async (fixture) => {
      const { a, taskA } = await queueBehindBlocker(fixture);
      fixture.hooks.save = (executionId) => { if (executionId === a) throw new Error("injected save failure"); };
      if (displayFails) fixture.hooks.notify = () => Promise.reject(new Error("injected display failure"));
      fixture.settle("blocker");
      await waitFor(() => fixture.launches.length === 1, 5_000);
      await fixture.idle();
      assert.deepEqual(fixture.launches, ["B"], "only the unrelated task started");
      const task = fixture.controller.inspect(a, taskA).tasks[0]!;
      assert.equal(task.state, "queued");
      assert.match(task.summary ?? "", NOT_SAVED);
      assert.ok(activity(fixture, a).some((message) => NOT_SAVED.test(message)));
      assert.equal(fixture.group(a).tasks[0]!.pendingContinuation?.instructionId, "continue-a");
      assert.equal(fixture.notices.filter((message) => NOT_SAVED.test(message)).length, 1, "reported once, not retried in the same pass");
      assert.equal(fixture.notices.filter((message) => SETTINGS_WARNING.test(message)).length, 0, "an unsaved warning is not shown");
      assert.deepEqual([fixture.leases(), fixture.reservations()], [1, 0], "only B holds a worker");

      // Nothing retries on its own. The next ordinary scheduling pass considers A again.
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fixture.notices.filter((message) => NOT_SAVED.test(message)).length, 1);
      fixture.hooks.save = undefined;
      fixture.settle("B");
      await waitFor(() => fixture.launches.length === 2, 5_000);
      assert.deepEqual(fixture.launches, ["B", "A"]);
      assert.equal(fixture.notices.filter((message) => SETTINGS_WARNING.test(message)).length, 1, "the warning still precedes the dispatch");
      fixture.settle("A");
      await waitFor(() => fixture.leases() === 0);
    });
  });
}

test("#1442 a task interrupted while its warning save fails is neither started nor reported as queued", async () => {
  await withFixture(async (fixture) => {
    const { a, taskA } = await queueBehindBlocker(fixture);
    const saving = deferred();
    const held = deferred();
    let first = true;
    fixture.hooks.save = async (executionId) => {
      if (executionId !== a || !first) return;
      first = false;
      saving.resolve();
      await held.promise;
    };
    fixture.settle("blocker");
    await saving.promise;
    const interrupting = fixture.controller.interrupt({ executionId: a, taskId: taskA, mode: "interrupt_as_failure", instructionId: "stop-again", actor: "user" });
    await waitFor(() => fixture.group(a).tasks[0]!.state === "interrupted");
    held.reject(new Error("injected save failure"));
    await interrupting;
    await waitFor(() => fixture.launches.length === 1, 5_000);
    assert.deepEqual(fixture.launches, ["B"]);
    const task = fixture.controller.inspect(a, taskA).tasks[0]!;
    assert.equal(task.state, "interrupted");
    assert.doesNotMatch(task.summary ?? "", NOT_SAVED);
    assert.equal(fixture.notices.some((message) => NOT_SAVED.test(message)), false);
    assert.deepEqual([fixture.leases(), fixture.reservations()], [1, 0]);
    fixture.settle("B");
    await waitFor(() => fixture.leases() === 0);
  });
});

for (const step of ["save", "display", "report"] as const) {
  for (const stop of ["detach", "shutdown"] as const) {
    test(`#1442 a warning ${step} that fails during ${stop} starts nothing`, async () => {
      await withFixture(async (fixture) => {
        const { a } = await queueBehindBlocker(fixture);
        const reached = deferred();
        const held = deferred();
        // The other group's saves are held too, so B is still queued when A fails.
        const others = deferred();
        let first = true;
        const hold = async () => {
          if (!first) return;
          first = false;
          reached.resolve();
          await held.promise;
        };
        fixture.hooks.save = async (executionId) => {
          if (step === "save" && executionId === a && first) return hold();
          if (step === "report" && executionId === a && first) throw new Error("injected save failure");
          if (!first) await others.promise;
        };
        const heldNotice = step === "display" ? SETTINGS_WARNING : NOT_SAVED;
        if (step !== "save") fixture.hooks.notify = (message) => heldNotice.test(message) ? hold() : undefined;
        fixture.settle("blocker");
        await reached.promise;
        const stopping = fixture.controller[stop]();
        try {
          held.reject(new Error(`injected ${step} failure`));
          await fixture.idle();
          assert.deepEqual(fixture.launches, []);
          assert.equal(fixture.notices.some((message) => NOT_SAVED.test(message)), step === "report");
        } finally {
          // Also after a failed check, so that teardown never waits for these saves.
          others.resolve();
        }
        if (step === "save" && stop === "shutdown") {
          await assert.rejects(stopping, { message: "injected save failure" });
        } else {
          await stopping;
        }
        await fixture.idle();
        assert.deepEqual(fixture.launches, []);
        assert.deepEqual([fixture.leases(), fixture.reservations()], [0, 0]);
      });
    });
  }
}

test("#1442 a task detached while its warning is shown is not started afterwards", async () => {
  await withFixture(async (fixture) => {
    await queueBehindBlocker(fixture);
    const reached = deferred();
    const held = deferred();
    fixture.hooks.notify = async (message) => {
      if (!SETTINGS_WARNING.test(message)) return;
      reached.resolve();
      await held.promise;
    };
    fixture.settle("blocker");
    await reached.promise;
    await fixture.controller.detach();
    held.resolve();
    await fixture.idle();
    assert.deepEqual(fixture.launches, []);
    assert.deepEqual([fixture.leases(), fixture.reservations()], [0, 0]);
  });
});

test("#1442 a next-owner request survives a completed detach while an old warning is shown", async () => {
  await withFixture(async (fixture) => {
    await queueBehindBlocker(fixture);
    const reached = deferred();
    const held = deferred();
    fixture.hooks.notify = async (message) => {
      if (!SETTINGS_WARNING.test(message)) return;
      reached.resolve();
      await held.promise;
    };
    fixture.settle("blocker");
    await reached.promise;
    try {
      await fixture.controller.detach();
      await fixture.start("C");
      assert.deepEqual(fixture.launches, [], "C cannot launch while the old pass still holds pumping");
      held.resolve();
      await waitFor(() => fixture.launches.includes("C"), 5_000);
      assert.deepEqual(fixture.launches, ["C"]);
      assert.deepEqual([fixture.leases(), fixture.reservations()], [1, 0]);
      fixture.settle("C");
      await waitFor(() => fixture.leases() === 0);
    } finally {
      held.resolve();
    }
  });
});

for (const step of ["save", "display"] as const) {
  test(`#1442 a successful warning ${step} while detach drains another save starts nothing`, async () => {
    await withFixture(async (fixture) => {
      const { a, b } = await queueBehindBlocker(fixture);
      const otherSaveReached = deferred();
      const releaseOtherSave = deferred();
      const warningSaveReached = deferred();
      const releaseWarningSave = deferred();
      const displayReached = deferred();
      const releaseDisplay = deferred();
      let holdOtherSave = true;
      let holdWarningSave = step === "save";
      fixture.hooks.save = (executionId) => {
        if (executionId === b && holdOtherSave) {
          holdOtherSave = false;
          otherSaveReached.resolve();
          return releaseOtherSave.promise;
        }
        if (executionId === a && holdWarningSave) {
          holdWarningSave = false;
          warningSaveReached.resolve();
          return releaseWarningSave.promise;
        }
        return undefined;
      };
      if (step === "display") {
        fixture.hooks.notify = (message) => {
          if (!SETTINGS_WARNING.test(message)) return undefined;
          displayReached.resolve();
          return releaseDisplay.promise;
        };
      }

      // Keep a separate save tail registered. Detach must still be draining
      // this operation when the warning save/display completes successfully.
      const otherSave = controllerInternals(fixture.controller).save(fixture.group(b));
      void otherSave.catch(() => undefined);
      let detaching: Promise<void> | undefined;
      let detachFinished = false;
      try {
        await otherSaveReached.promise;
        fixture.settle("blocker");
        if (step === "save") await warningSaveReached.promise;
        else await displayReached.promise;
        detaching = fixture.controller.detach().then(() => { detachFinished = true; });
        void detaching.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(detachFinished, false, "detach is still draining the other save");
        if (step === "save") releaseWarningSave.resolve();
        else releaseDisplay.resolve();
        await fixture.idle();
        assert.equal(detachFinished, false, "the other save is still draining");
        assert.deepEqual(fixture.launches, []);
        assert.deepEqual([fixture.leases(), fixture.reservations()], [0, 0]);
        if (step === "save") {
          assert.equal(fixture.notices.some((message) => SETTINGS_WARNING.test(message)), false,
            "a stale warning is not shown after the owner changes");
        }
      } finally {
        releaseWarningSave.resolve();
        releaseDisplay.resolve();
        releaseOtherSave.resolve();
        await otherSave.catch(() => undefined);
        if (detaching) await detaching.catch(() => undefined);
      }
      await fixture.idle();
      assert.deepEqual(fixture.launches, []);
      assert.deepEqual([fixture.leases(), fixture.reservations()], [0, 0]);
    });
  });
}

for (const failures of ["every", "first"] as const) {
  test(`#1442 a scheduled task whose worker was removed still fails, and the queue moves on, when ${failures} save fails`, async () => {
    await withFixture(async (fixture) => {
      await fixture.start("blocker");
      await waitFor(() => fixture.launches.length === 1);
      const scheduled = await fixture.start("S", { count: 2, pinned: true });
      await fixture.start("B");
      fixture.launches.length = 0;
      fixture.notices.length = 0;
      delete fixture.config.execution!.workerResources!.pinned;
      let saves = 0;
      fixture.hooks.save = (executionId) => {
        if (executionId !== scheduled) return;
        saves += 1;
        if (failures === "every" || saves === 1) throw new Error("injected save failure");
      };
      fixture.settle("blocker");
      await waitFor(() => fixture.launches.length === 1, 5_000);
      await fixture.idle();
      assert.deepEqual(fixture.launches, ["B"], "the invalid scheduled tasks never start");
      const tasks = fixture.controller.inspect(scheduled).tasks;
      assert.deepEqual(tasks.map((task) => task.state), ["failed", "failed"]);
      for (const task of tasks) assert.match(task.summary ?? "", /pinned worker resource pinned no longer resolves/);
      assert.equal(saves, 2, "each task is saved once, without a retry");
      const notices = fixture.notices.filter((message) => message.includes("Scheduled task nightly cannot run"));
      assert.equal(notices.length, 1);
      assert.equal(/could not be saved.*injected save failure/.test(notices[0]!), failures === "every",
        "a later save of the same group also stores the earlier failure");
      const stored = JSON.parse(await readFile(join(fixture.group(scheduled).root, "execution.json"), "utf8")) as { tasks: Array<{ state: string }> };
      assert.deepEqual(stored.tasks.map((task) => task.state), failures === "every" ? ["queued", "queued"] : ["failed", "failed"]);
      assert.deepEqual([fixture.leases(), fixture.reservations()], [1, 0]);
      fixture.settle("B");
      await waitFor(() => fixture.leases() === 0);
    });
  });
}

test("#1442 restore defers queued dispatch until its final pump after the owner handoff", async () => {
  await withFixture(async (fixture) => {
    const { controller, config } = fixture;
    config.execution!.maxWorkers = 0;
    const executionId = await fixture.start("restored");
    const group = fixture.group(executionId);
    const savedGateRoot = join(fixture.root, "saved-gate-root");
    const snapshot = {
      waveRoots: [],
      bundles: [],
      groupRoots: [group.root],
      conflictGates: [{
        executionId: "saved-gate-execution",
        taskId: "saved-gate-task",
        sourceRoot: savedGateRoot,
        paths: ["saved.txt"],
        activatedAt: new Date().toISOString(),
        manifestPath: join(savedGateRoot, "manifest.json"),
        reason: "saved gate awaiting the owner handoff",
      }],
    };
    await controller.detach();
    config.execution!.maxWorkers = 1;
    fixture.launches.length = 0;

    const held = deferred();
    let restoreSaveReached = false;
    fixture.hooks.save = (savedExecutionId) => {
      if (savedExecutionId !== executionId || restoreSaveReached) return;
      restoreSaveReached = true;
      return held.promise;
    };
    const restoring = controller.restore(snapshot);
    try {
      await waitFor(() => restoreSaveReached, 5_000);
      assert.equal(controller.inspect(executionId).tasks[0]!.state, "queued");
      assert.equal(controller.associations().conflictGates?.length ?? 0, 0,
        "the saved gate is not installed while the restore walk is paused");

      controller.refreshPool();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(fixture.launches, [], "refreshPool must not dispatch during the restore walk");
    } finally {
      held.resolve();
      await restoring;
    }

    await waitFor(() => fixture.launches.length === 1, 5_000);
    assert.deepEqual(fixture.launches, ["restored"], "the existing final pump dispatches normally");
    assert.equal(controller.associations().conflictGates?.[0]?.executionId, "saved-gate-execution");
    fixture.settle("restored");
    await waitFor(() => fixture.leases() === 0, 5_000);
  });
});

test("#1442 restore defers scheduled-route invalidation until its final pump", async () => {
  await withFixture(async (fixture) => {
    const { controller, config } = fixture;
    config.execution!.maxWorkers = 0;
    const executionId = await fixture.start("invalid", { pinned: true });
    const group = fixture.group(executionId);
    delete config.execution!.workerResources!.pinned;
    await controller.detach();
    config.execution!.maxWorkers = 1;
    fixture.launches.length = 0;
    fixture.notices.length = 0;

    const held = deferred();
    let restoreSaveReached = false;
    fixture.hooks.save = (savedExecutionId) => {
      if (savedExecutionId !== executionId || restoreSaveReached) return;
      restoreSaveReached = true;
      return held.promise;
    };
    const restoring = controller.restore({ waveRoots: [], bundles: [], groupRoots: [group.root] });
    try {
      await waitFor(() => restoreSaveReached, 5_000);
      assert.equal(controller.inspect(executionId).tasks[0]!.state, "queued");
      controller.refreshPool();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(controller.inspect(executionId).tasks[0]!.state, "queued",
        "refreshPool must not invalidate a scheduled route during the restore walk");
      assert.equal(fixture.notices.some((message) => message.includes("Scheduled task nightly cannot run")), false);
    } finally {
      held.resolve();
      await restoring;
    }

    await waitFor(() => controller.inspect(executionId).tasks[0]!.state === "failed", 5_000);
    await fixture.idle();
    assert.deepEqual(fixture.launches, []);
    assert.equal(fixture.notices.filter((message) => message.includes("Scheduled task nightly cannot run")).length, 1,
      "the final pump performs the normal scheduled-route invalidation once");
    assert.deepEqual([fixture.leases(), fixture.reservations()], [0, 0]);
  });
});

for (const saveOutcome of ["saved", "rejected"] as const) {
  test(`#1442 owner transition suppresses the old invalid-pin notice when ${saveOutcome} saves cross restore`, async () => {
    await withFixture(async (fixture) => {
      const { controller, config } = fixture;
      await fixture.start("blocker");
      await waitFor(() => fixture.launches.length === 1);
      const scheduled = await fixture.start("S", { count: 2, pinned: true });
      await fixture.start("B");
      fixture.launches.length = 0;
      fixture.notices.length = 0;
      delete config.execution!.workerResources!.pinned;

      const originalGroup = fixture.group(scheduled);
      const snapshot = { waveRoots: [], bundles: [], groupRoots: [originalGroup.root] };
      const internals = controller as unknown as {
        pumping: boolean;
        activityRestores: number;
      };
      const input = controller as unknown as {
        input: { notify?: (message: string) => void | Promise<void> };
      };
      const releaseFirstSave = deferred();
      const releaseReconciling = deferred();
      const restoredNotices: string[] = [];
      let firstSaveReached = false;
      let reconcilingReached = false;
      let oldSaves = 0;

      fixture.hooks.save = async (executionId) => {
        if (executionId !== scheduled) return;
        const attached = controllerInternals(controller).groups.get(scheduled);
        // The restore reads a fresh group object. Saves for that object belong
        // to the restored owner and must remain allowed.
        if (attached !== undefined && attached !== originalGroup) return;
        oldSaves += 1;
        if (oldSaves === 1) {
          firstSaveReached = true;
          await releaseFirstSave.promise;
        }
        if (saveOutcome === "rejected") throw new Error("injected save failure");
      };
      fixture.hooks.restoreReconciling = async () => {
        reconcilingReached = true;
        await releaseReconciling.promise;
        // The final pump uses input.notify. Switch sinks only after the old
        // pass has settled, so recipient assertions identify the actual owner.
        input.input.notify = (message) => { restoredNotices.push(message); };
      };
      const invalidPinNotices = (messages: string[]): string[] =>
        messages.filter((message) => message.includes("Scheduled task nightly cannot run"));
      let restoring: Promise<unknown> | undefined;
      try {
        fixture.settle("blocker");
        await waitFor(() => firstSaveReached, 5_000);
        restoring = controller.restore(snapshot);
        void restoring.catch(() => undefined);
        releaseFirstSave.resolve();
        await waitFor(() => reconcilingReached, 5_000);
        await waitFor(() => !internals.pumping, 5_000);

        assert.deepEqual(invalidPinNotices(fixture.notices), [],
          "the outgoing owner must not receive an invalid-pin notice after the owner transition");
        const stored = JSON.parse(await readFile(join(originalGroup.root, "execution.json"), "utf8")) as {
          tasks: Array<{ state: string }>;
        };
        assert.deepEqual(stored.tasks.map((task) => task.state),
          saveOutcome === "rejected" ? ["queued", "queued"] : ["failed", "failed"],
          "the restore must observe the durable result of the old owner's saves");
        assert.deepEqual(originalGroup.tasks.map((task) => task.state), ["failed", "failed"],
          "both skipped tasks must finish their in-memory failure and housekeeping");

        releaseReconciling.resolve();
        await restoring;
        await fixture.idle();

        assert.deepEqual(invalidPinNotices(fixture.notices), []);
        assert.equal(invalidPinNotices(restoredNotices).length, saveOutcome === "rejected" ? 1 : 0,
          "only the restored owner may receive its own invalid-pin notice");
        assert.deepEqual(fixture.launches, [], "owner handoff must not launch, reroute, or retry the skipped tasks");
        const finalStored = JSON.parse(await readFile(join(originalGroup.root, "execution.json"), "utf8")) as {
          tasks: Array<{ state: string }>;
        };
        assert.deepEqual(finalStored.tasks.map((task) => task.state), ["failed", "failed"],
          "the restored owner must durably finish any tasks left queued by rejected old saves");
      } finally {
        releaseFirstSave.resolve();
        releaseReconciling.resolve();
        if (restoring) await restoring.catch(() => undefined);
      }
    });
  });
}
