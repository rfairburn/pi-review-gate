import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BackgroundExecutionController,
  type BackgroundFaultHooks,
  type BackgroundInspection,
  type BackgroundTaskRecord,
} from "../src/execution/background-controller";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { createState } from "../src/state";
import {
  initExecutorFixtureRepo,
  waitFor,
  waitForAsync,
} from "./helpers/background-controller-fixtures";

// #1322: a durable record failure must not turn an already-landed edit into a
// failed task, or cause a continued landing to be executed a second time.

type FaultTarget = "wave-manifest.json" | "operation.json" | "wave-owner.json";

interface FaultSpec {
  target: FaultTarget;
  afterLanding: boolean;
  message: string;
}

interface LandingProbe {
  readonly landingCalls: number;
  readonly waveRoots: ReadonlySet<string>;
  reset(): void;
  arm(spec: FaultSpec): void;
}

interface Harness {
  root: string;
  controller: BackgroundExecutionController;
  started: BackgroundInspection;
  taskId: string;
  probe: LandingProbe;
  checkpointCalls: () => number;
  messages: string[];
}

/**
 * Instrument the actual CommonJS module objects used by the execution code.
 * The landing wrapper still calls the real implementation; it only observes
 * calls and records whether a landing returned successfully.
 */
function installLandingProbe(t: TestContext): LandingProbe {
  const durableWrite = require("../src/execution/durable-write") as typeof import("../src/execution/durable-write");
  const waveLanding = require("../src/execution/wave-landing") as typeof import("../src/execution/wave-landing");
  const originalAtomicWrite = durableWrite.atomicWrite;
  const originalExecuteWaveLanding = waveLanding.executeWaveLanding;
  const state: {
    landingCalls: number;
    landed: boolean;
    fault?: FaultSpec;
  } = { landingCalls: 0, landed: false };
  const waveRoots = new Set<string>();

  t.mock.method(waveLanding, "executeWaveLanding", async (
    ...args: Parameters<typeof originalExecuteWaveLanding>
  ) => {
    state.landingCalls += 1;
    const result = await originalExecuteWaveLanding(...args);
    if (result.status === "landed") state.landed = true;
    return result;
  });

  t.mock.method(durableWrite, "atomicWrite", async (
    path: string,
    body: string,
    options?: import("../src/execution/durable-write").DurableWriteOptions,
  ) => {
    // Record exact roots even when an early failure prevents task association.
    if (basename(path) === "wave-manifest.json" || basename(path) === "wave-owner.json") {
      waveRoots.add(dirname(path));
    }
    const fault = state.fault;
    if (
      fault
      && basename(path) === fault.target
      // Heartbeats also write wave-owner.json; fail only the release save.
      && (fault.target !== "wave-owner.json" || body.includes('"status": "released"'))
      && (fault.afterLanding ? state.landed : !state.landed)
    ) {
      state.fault = undefined;
      throw new Error(fault.message);
    }
    return originalAtomicWrite(path, body, options);
  });

  return {
    waveRoots,
    get landingCalls() {
      return state.landingCalls;
    },
    reset() {
      state.landingCalls = 0;
      state.landed = false;
      state.fault = undefined;
    },
    arm(spec) {
      state.fault = spec;
    },
  };
}

function landingConfig(executor: string): ReviewGateConfig {
  return normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      "landing-save-failure": {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: {
          protocol: "pi-review-executor-jsonl-v1",
          args: [executor],
          timeoutMs: 30_000,
        },
      },
    },
    execution: {
      maxWorkers: 1,
      // A transient operation-record failure used to enter the landing retry
      // path. Keeping retries enabled makes the no-replay assertion meaningful.
      retryPolicy: {
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitter: false,
        maxSameIncidentRepeats: 10,
      },
      workerResources: {
        default: {
          selection: { source: "external", id: "landing-save-failure" },
          maxConcurrent: 1,
        },
      },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

async function createHarness(t: TestContext, initialFault?: FaultSpec): Promise<Harness> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-landing-save-")));
  const probe = installLandingProbe(t);
  const messages: string[] = [];
  let controller: BackgroundExecutionController | undefined;
  let started: BackgroundInspection | undefined;
  t.after(async () => {
    await controller?.shutdown();
    await controller?.detach();
    const roots = [root, ...probe.waveRoots];
    if (started) roots.push(started.root);
    for (const path of roots) await rm(path, { recursive: true, force: true, maxRetries: 3 });
  });

  await initExecutorFixtureRepo(root);
  const executor = join(root, "landing-save-executor.cjs");
  await writeFile(executor, [
    "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.resume();",
    "process.stdin.on('data',chunk=>prompt+=chunk);",
    "process.stdin.on('end',()=>{",
    "const continued=prompt.includes('CONTINUE_SENTINEL');",
    "fs.writeFileSync(continued?'continued.txt':'fresh.txt',continued?'continued\\n':'fresh\\n');",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID||'landing-save-failure-session'}));",
    "console.log(JSON.stringify({type:'assistant',text:continued?'continued edit':'fresh edit'}));",
    "});",
  ].join("\n"), "utf8");

  if (initialFault) probe.arm(initialFault);
  let checkpointCalls = 0;
  const faults: BackgroundFaultHooks = {
    checkpointParent: () => {
      checkpointCalls += 1;
    },
  };
  controller = new BackgroundExecutionController({
    pi: { sendMessage: (message: { content: string }) => messages.push(message.content) },
    config: landingConfig(executor),
    state: createState(),
    cwd: () => root,
    faults,
  });
  started = await controller.start([{
    title: "landing save failure",
    instructions: "LAND_SENTINEL",
    acceptanceCriteria: ["fresh.txt exists"],
  }]);
  return {
    root, controller, started, probe, messages,
    taskId: started.tasks[0]!.taskId,
    checkpointCalls: () => checkpointCalls,
  };
}

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  "landed",
  "failed",
  "paused_recoverable",
  "conflicted",
  "interrupted",
  "stopped_for_application_exit",
]);

function taskOf(harness: Harness): BackgroundTaskRecord {
  const task = harness.controller
    .inspect(harness.started.executionId, harness.taskId)
    .tasks.find((candidate) => candidate.taskId === harness.taskId);
  assert.ok(task, `task ${harness.taskId} should remain inspectable`);
  return task;
}

async function waitForSettled(harness: Harness, minimumGeneration: number): Promise<BackgroundTaskRecord> {
  await waitFor(() => {
    const inspection = harness.controller.inspect(harness.started.executionId);
    const task = inspection.tasks.find((candidate) => candidate.taskId === harness.taskId);
    return Boolean(
      task
      && task.generation >= minimumGeneration
      && TERMINAL_STATES.has(task.state)
      && inspection.activeCount === 0,
    );
  }, 60_000);
  return taskOf(harness);
}

async function continueAndWait(harness: Harness, instructionId: string): Promise<BackgroundTaskRecord> {
  const before = taskOf(harness);
  // A terminal inspection can precede removal of the controller's runtime
  // entry. Retry only that admission race; the command is not queued by the
  // refused attempt.
  await waitForAsync(async () => {
    try {
      await harness.controller.continueTask({
        executionId: harness.started.executionId,
        taskId: harness.taskId,
        instructions: "CONTINUE_SENTINEL",
        instructionId,
        actor: "user",
      });
      return true;
    } catch (error) {
      if (error instanceof Error && /already active/.test(error.message)) return false;
      throw error;
    }
  }, 60_000);
  return waitForSettled(harness, before.generation + 1);
}

function assertLandedWithWarning(task: BackgroundTaskRecord, message: string): void {
  assert.equal(
    task.state,
    "landed",
    `landed outcome must survive record bookkeeping: ${JSON.stringify({ summary: task.summary, error: task.error })}`,
  );
  const summary = task.summary ?? "";
  assert.match(summary, /WARNING/, `task summary should expose the persistence warning: ${summary}`);
  assert.ok(summary.includes(message), `task summary should include the injected failure: ${summary}`);
}

async function assertInitialLanding(harness: Harness): Promise<void> {
  const task = await waitForSettled(harness, 0);
  assert.equal(task.state, "landed", JSON.stringify({ summary: task.summary, error: task.error }));
  assert.equal(await readFile(join(harness.root, "fresh.txt"), "utf8"), "fresh\n");
}

for (const run of ["fresh", "continued"] as const) {
  const targets: FaultTarget[] = ["wave-manifest.json", "wave-owner.json"];
  if (run === "continued") targets.push("operation.json");
  for (const target of targets) {
    test(`${run} landing survives a post-landing ${target} save failure without replay`, async t => {
      const message = `injected ${run} ${target} save failure`;
      const fault = { target, afterLanding: true, message };
      const harness = await createHarness(t, run === "fresh" ? fault : undefined);
      let checkpointsBefore = 0;
      if (run === "continued") {
        await assertInitialLanding(harness);
        harness.probe.reset();
        checkpointsBefore = harness.checkpointCalls();
        harness.probe.arm(fault);
      }
      const task = run === "fresh"
        ? await waitForSettled(harness, 0)
        : await continueAndWait(harness, "continue-save-failure");
      assert.equal(harness.probe.landingCalls, 1, "a save failure must not replay the landing");
      assertLandedWithWarning(task, message);
      assert.ok(harness.checkpointCalls() > checkpointsBefore, "the parent checkpoint must still run");
      assert.equal(await readFile(join(harness.root, `${run}.txt`), "utf8"), `${run}\n`);
      await waitFor(() => harness.messages.some(text => text.includes(message)));
    });
  }
}

test("a cancelled continuation without an interrupt sends one recovery wake with runtime", async t => {
  const harness = await createHarness(t);
  await assertInitialLanding(harness);
  const lifecycle = require("../src/execution/wave-worker-lifecycle") as typeof import("../src/execution/wave-worker-lifecycle");
  const run = lifecycle.runWaveWorkerLifecycle;
  t.mock.method(lifecycle, "runWaveWorkerLifecycle", async (input: Parameters<typeof run>[0]) => {
    assert.ok(input.initialResult);
    assert.ok(!input.signal?.aborted);
    return run({ ...input, initialResult: { ...input.initialResult, status: "cancelled", error: "executor cancelled" } });
  });
  let failed = false;
  harness.controller.setFaultHooks({ save: ({ taskStates }) => {
    if (!failed && taskStates?.includes("interrupted")) {
      failed = true;
      throw new Error("injected cancellation save failure");
    }
  } });
  const task = await continueAndWait(harness, "unsolicited-cancel");
  assert.equal(task.state, "interrupted");
  await waitFor(() => harness.messages.some(text => text.includes("continuation stopped")));
  const notices = harness.messages.filter(text => text.includes("Failure recovery diagnostic"));
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /injected cancellation save failure/);
  assert.match(notices[0]!, /Runtime: /);
  assert.match(notices[0]!, /SubtasksInspect/);
  await assert.rejects(readFile(join(harness.root, "continued.txt")), /ENOENT/);
});

test("a fresh cancelled worker settling during a direct interrupt does not send a second result", async t => {
  const waves = require("../src/execution/wave-controller") as typeof import("../src/execution/wave-controller");
  let entered = false;
  t.mock.method(waves, "executeWave", async (input: Parameters<typeof waves.executeWave>[0]) => {
    entered = true;
    await new Promise<void>(resolve => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
    // The wave already chose its completed worker-failure result when the
    // explicit interrupt arrived. It did not enter the aborted-wave path.
    return {
      waveId: "cancelled", phase: "completed", sourceRoot: input.cwd,
      taskResults: [{ taskId: input.taskIds![0], status: "cancelled", summary: "stopped" }],
    };
  });
  const harness = await createHarness(t);
  await waitFor(() => entered);
  const result = await harness.controller.interrupt({
    executionId: harness.started.executionId, taskId: harness.taskId,
    instructionId: "direct-stop", actor: "model", mode: "interrupt_as_failure",
  });
  assert.equal(result.tasks[0]?.state, "interrupted");
  assert.equal(result.tasks[0]?.commands.at(-1)?.status, "acknowledged");
  assert.ok(!harness.messages.some(text => text.includes("Failure recovery diagnostic")));
});

test("a pre-landing manifest save failure remains fatal and never lands", async t => {
  const harness = await createHarness(t, {
    target: "wave-manifest.json",
    afterLanding: false,
    message: "injected prelanding manifest save failure",
  });
  const task = await waitForSettled(harness, 0);
  assert.equal(task.state, "failed", JSON.stringify({ summary: task.summary, error: task.error }));
  assert.equal(harness.probe.landingCalls, 0);
  assert.equal(harness.checkpointCalls(), 0);
  await assert.rejects(readFile(join(harness.root, "fresh.txt"), "utf8"), /ENOENT/);
});
