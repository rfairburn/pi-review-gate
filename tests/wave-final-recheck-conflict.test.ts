import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import {
  BackgroundExecutionController,
  type BackgroundExecutionGroup,
  type BackgroundInspection,
} from "../src/execution/background-controller";
import { inspectOperation } from "../src/execution/operation-actions";
import { createState } from "../src/state";
import {
  failureEvents,
  type SubtaskEventMessage,
  waitFor,
} from "./helpers/background-controller-fixtures";

const execFileAsync = promisify(execFile);
const landing = require("../src/execution/wave-landing") as typeof import("../src/execution/wave-landing");

interface EventMessage extends SubtaskEventMessage {
  details?: {
    diagnostic?: {
      taskState?: string;
      runtime?: string;
      recovery?: { conflictGate?: unknown; suggestedActions?: string[] };
    };
  };
}

interface RecheckScenario {
  root: string;
  source: string;
  controller: BackgroundExecutionController;
  started: BackgroundInspection;
  taskId: string;
  messages: EventMessage[];
  raceEdited: () => boolean;
  initialPlanConflicts: () => number;
  releasePublish: () => void;
}

function pathsEqual(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout.trim();
}

async function makeSource(root: string): Promise<string> {
  const source = join(root, "source");
  await mkdir(source, { recursive: true });
  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.com");
  await git(source, "config", "user.name", "Test");
  // Keep the fixture's LF bytes stable on Windows as well as POSIX.
  await git(source, "config", "--local", "core.autocrlf", "false");
  await writeFile(join(source, "shared.txt"), "base\n", "utf8");
  await git(source, "add", "shared.txt");
  await git(source, "commit", "-qm", "base");
  return realpath(source);
}

async function writeExecutor(
  root: string,
  continued: boolean,
  options: { source: string; materialized: boolean },
): Promise<string> {
  const script = join(root, "executor.cjs");
  const targetSentinel = continued ? "CONTINUE_RACE" : "FRESH_RACE";
  const targetContent = continued ? "worker continued\n" : "worker fresh\n";
  await writeFile(script, [
    "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>prompt+=c);",
    "process.stdin.on('end',()=>{",
    ...(continued ? [`if(prompt.includes('INITIAL_CLEAN')){fs.writeFileSync('shared.txt',${JSON.stringify("initial worker\n")});}`] : []),
    `if(prompt.includes(${JSON.stringify(targetSentinel)})){fs.writeFileSync('shared.txt',${JSON.stringify(targetContent)});${options.materialized ? `fs.writeFileSync(${JSON.stringify(join(options.source, "shared.txt"))},${JSON.stringify("current shared\n")});` : ""}}`,
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID||'recheck-session'}));",
    "console.log(JSON.stringify({type:'assistant',text:'completed requested edit'}));",
    "});",
  ].join("\n"), "utf8");
  return script;
}

function executionConfig(script: string): ReviewGateConfig {
  return normalizeConfig({
    enabled: false,
    review: { activeReviewers: [] },
    externalAgents: {
      "recheck-fake": {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: [script] },
      },
    },
    execution: {
      maxWorkers: 1,
      subtaskNotifications: "quiet",
      workerResources: {
        default: { selection: { source: "external", id: "recheck-fake" }, maxConcurrent: 1 },
      },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

async function waitForState(
  controller: BackgroundExecutionController,
  executionId: string,
  taskId: string,
  expected: string,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = controller.inspect(executionId, taskId).tasks[0];
    if (task?.state === expected) return;
    if (task?.state === "failed" && expected !== "failed") {
      throw new Error(`Task ${taskId} failed while waiting for ${expected}: ${task.error ?? task.summary ?? "unknown failure"}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${taskId} to reach ${expected}; current state=${task?.state ?? "missing"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForRuntimeIdle(controller: BackgroundExecutionController): Promise<void> {
  await waitFor(() => (controller as unknown as { runtimes: Map<string, unknown> }).runtimes.size === 0, 30_000);
}

async function waitForConflict(
  controller: BackgroundExecutionController,
  executionId: string,
  taskId: string,
  messages: EventMessage[],
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = controller.inspect(executionId, taskId).tasks[0];
    if (task?.state === "failed") {
      throw new Error(`Task ${taskId} failed instead of reaching conflicted: ${task.error ?? task.summary ?? "unknown failure"}`);
    }
    if (task?.state === "landed") throw new Error(`Task ${taskId} landed despite the injected recheck edit`);
    if (task?.state === "conflicted" && failureEvents(messages).length > 0) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${taskId} conflicted failure wake; state=${task?.state ?? "missing"}, failures=${failureEvents(messages).length}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function continueWhenIdle(
  controller: BackgroundExecutionController,
  input: Parameters<BackgroundExecutionController["continueTask"]>[0],
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await controller.continueTask(input);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !/already active/.test(error.message) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

/**
 * Drive the real controller through its landing pipeline. Final-recheck mode
 * edits the source at executeWaveLanding's entry after a clean plan; the
 * original landing function then performs its own freshPlan recheck. Materialized
 * mode instead diverges main during the worker turn so planning writes real
 * conflict markers. The optional publication barrier covers MarkClean settling.
 */
async function withRecheckScenario(
  t: TestContext,
  options: { continued: boolean; materialized?: boolean; holdConflictPublication?: boolean; failSave?: boolean; lateFault?: "save" | "publishAssociations" },
  run: (scenario: RecheckScenario) => Promise<void>,
): Promise<void> {
  const { continued, materialized = false, holdConflictPublication = false } = options;
  const root = await mkdtemp(join(tmpdir(), "pi-wave-final-recheck-"));
  const ownedRoots = new Set<string>([root]);
  let controller: BackgroundExecutionController | undefined;
  let started: BackgroundInspection | undefined;
  let releaseOwnedPublish: () => void = () => undefined;
  try {
    const source = await makeSource(root);
    const script = await writeExecutor(root, continued, { source, materialized });
    const messages: EventMessage[] = [];
    let armRace = !continued && !materialized;
    let raceEdited = false;
    let initialPlanConflicts = -1;
    let publishHeld = false;
    let publishReleased = false;
    let releasePublishBarrier!: () => void;
    const publishBarrier = new Promise<void>((resolve) => { releasePublishBarrier = resolve; });
    const releasePublish = () => {
      publishReleased = true;
      releasePublishBarrier();
    };
    releaseOwnedPublish = releasePublish;
    const originalExecute = landing.executeWaveLanding;
    t.mock.method(landing, "executeWaveLanding", async (...args: Parameters<typeof originalExecute>) => {
      const [plan] = args;
      if (armRace && pathsEqual(plan.sourceRoot, source) && plan.paths.some((entry) => entry.path === "shared.txt")) {
        initialPlanConflicts = plan.conflicts.length;
        if (plan.conflicts.length === 0) {
          await writeFile(join(source, "shared.txt"), "main recheck\n", "utf8");
          raceEdited = true;
        }
        armRace = false;
      }
      return originalExecute(...args);
    });

    controller = new BackgroundExecutionController({
      pi: { sendMessage: (message: EventMessage) => messages.push(message) },
      config: executionConfig(script),
      state: createState(),
      cwd: () => source,
    });
    let lateFaultInjected = false;
    if (options.lateFault) {
      controller.setFaultHooks({ [options.lateFault]: () => {
        if (!lateFaultInjected && failureEvents(messages).length) {
          lateFaultInjected = true;
          throw new Error("injected persistence failure after gate wake");
        }
      } });
    }
    if (options.failSave) {
      let failed = false;
      controller.setFaultHooks({ save: ({ taskStates }) => {
        if (!failed && taskStates?.includes("conflicted")) {
          failed = true;
          throw new Error("injected conflict save failure");
        }
      } });
    }
    if (holdConflictPublication) {
      const hold = () => {
        if (publishReleased) return;
        publishHeld = true;
        return publishBarrier;
      };
      // Exercise both sides of the handoff to wake delivery.
      controller.setFaultHooks(continued ? {
        wake: ({ taskState }) => taskState === "conflicted" ? hold() : undefined,
      } : {
        publishAssociations: ({ taskStates }) => taskStates?.includes("conflicted") ? hold() : undefined,
      });
    }
    started = await controller.start([{
      title: "final recheck conflict",
      instructions: continued ? "INITIAL_CLEAN" : "FRESH_RACE",
      acceptanceCriteria: ["shared.txt reflects the requested edit"],
    }], "execute", source);
    ownedRoots.add(started.root);
    const taskId = started.tasks[0]!.taskId;

    if (continued) {
      await waitForState(controller, started.executionId, taskId, "landed");
      await waitForRuntimeIdle(controller);
      // The initial clean landing is setup, not part of the continuation's
      // notification assertion.
      messages.length = 0;
      armRace = !materialized;
      await continueWhenIdle(controller, {
        executionId: started.executionId,
        taskId,
        instructions: "CONTINUE_RACE",
        instructionId: "final-recheck-continue",
        actor: "user",
      });
    }

    if (holdConflictPublication) {
      await waitFor(() => publishHeld, 30_000);
    } else {
      await waitForConflict(controller, started.executionId, taskId, messages);
      await waitForRuntimeIdle(controller);
      if (options.lateFault) assert.ok(lateFaultInjected, "the post-wake fault must fire");
      if (!materialized) {
        assert.equal(raceEdited, true, "the test must edit main after a clean plan and before executeWaveLanding's recheck");
        assert.equal(initialPlanConflicts, 0, "the injected edit must follow a conflict-free initial plan");
      }
    }
    await run({
      root,
      source,
      controller,
      started,
      taskId,
      messages,
      raceEdited: () => raceEdited,
      initialPlanConflicts: () => initialPlanConflicts,
      releasePublish,
    });
  } finally {
    releaseOwnedPublish();
    // Capture every root positively created by this controller invocation
    // before shutdown can retire an already-landed group.
    if (controller) {
      const groups = (controller as unknown as { groups: Map<string, BackgroundExecutionGroup> }).groups;
      for (const group of groups.values()) {
        ownedRoots.add(group.root);
        for (const task of group.tasks) if (task.waveRoot) ownedRoots.add(task.waveRoot);
      }
    }
    let cleanupFailure: unknown;
    try { await controller?.shutdown(); } catch (error) { cleanupFailure = error; }
    try { await controller?.detach(); } catch (error) { cleanupFailure ??= error; }
    for (const owned of [...ownedRoots].sort((a, b) => b.length - a.length)) {
      try {
        await rm(owned, { recursive: true, force: true });
        assert.equal(existsSync(owned), false, `owned fixture root was not removed: ${owned}`);
      } catch (error) {
        cleanupFailure ??= error;
      }
    }
    if (cleanupFailure !== undefined) throw cleanupFailure;
  }
}

async function assertRecheckFailure(scenario: RecheckScenario, continued: boolean): Promise<void> {
  const failures = failureEvents(scenario.messages) as EventMessage[];
  assert.equal(failures.length, 1, "the final recheck conflict must send exactly one failure notification");
  const failure = failures[0]!;
  assert.match(failure.content, /Nothing landed; the main workspace was not changed\./);
  assert.match(failure.content, /Runtime: (?:\d+s|\d+m\d+s|\d+h\d+m)/);
  assert.match(failure.content, /SubtasksInspect/);
  assert.match(failure.content, /SubtasksContinue/);
  assert.match(failure.content, /SubtasksForceMerge/);
  assert.match(failure.content, continued ? /continuation landing/ : /final workspace recheck/);
  const diagnostic = failure.details?.diagnostic;
  assert.equal(diagnostic?.taskState, "conflicted");
  assert.match(diagnostic?.runtime ?? "", /^(?:\d+s|\d+m\d+s|\d+h\d+m)$/);
  assert.equal(diagnostic?.recovery?.conflictGate, undefined, "a recheck conflict must not claim a conflict gate");
  assert.equal(scenario.controller.inspect(scenario.started.executionId, scenario.taskId).conflictGate, undefined);
  assert.equal(await readFile(join(scenario.source, "shared.txt"), "utf8"), "main recheck\n");
  assert.doesNotMatch(await readFile(join(scenario.source, "shared.txt"), "utf8"), /^<<<<<<< /m);
  assert.equal(scenario.raceEdited(), true);
  assert.equal(scenario.initialPlanConflicts(), 0);
}

test("fresh final-recheck conflict sends one truthful runtime wake without a gate", async (t) => {
  await withRecheckScenario(t, { continued: false }, async (scenario) => {
    await assertRecheckFailure(scenario, false);
  });
});

test("continued final-recheck conflict sends one truthful runtime wake without a gate", async (t) => {
  await withRecheckScenario(t, { continued: true }, async (scenario) => {
    await assertRecheckFailure(scenario, true);
  });
});

for (const continued of [false, true]) {
  test(`a failed ${continued ? "continued" : "fresh"} conflict save preserves the final recheck wake`, async t => {
    await withRecheckScenario(t, { continued, failSave: true }, async scenario => {
      await assertRecheckFailure(scenario, continued);
      assert.match(failureEvents(scenario.messages)[0]!.content, /injected conflict save failure/);
    });
  });
}

async function assertMaterializedConflict(scenario: RecheckScenario): Promise<void> {
  const failures = failureEvents(scenario.messages) as EventMessage[];
  assert.equal(failures.length, 1, "a materialized conflict keeps only its existing gate wake");
  assert.match(failures[0]!.content, /CRITICAL REVIEW-GATE WORKSPACE CONFLICT/);
  assert.match(failures[0]!.content, /SubtasksMarkClean/);
  assert.doesNotMatch(failures[0]!.content, /final workspace recheck/);
  const inspection = scenario.controller.inspect(scenario.started.executionId, scenario.taskId);
  assert.equal(inspection.tasks[0]?.state, "conflicted");
  assert.ok(inspection.conflictGate, "the materialized conflict must retain its gate");
  assert.match(await readFile(join(scenario.source, "shared.txt"), "utf8"), /^(<<<<<<<|>>>>>>>)/m);
}

test("fresh materialized conflict keeps only its existing gate wake", async (t) => {
  await withRecheckScenario(t, { continued: false, materialized: true }, async (scenario) => {
    await assertMaterializedConflict(scenario);
  });
});

test("continued materialized conflict keeps only its existing gate wake", async (t) => {
  await withRecheckScenario(t, { continued: true, materialized: true }, async (scenario) => {
    await assertMaterializedConflict(scenario);
  });
});

async function inspectDurableLanding(scenario: RecheckScenario) {
  const task = scenario.controller.inspect(scenario.started.executionId, scenario.taskId).tasks[0]!;
  const manifest = JSON.parse(await readFile(join(task.waveRoot!, "wave-manifest.json"), "utf8")) as {
    landingStatus?: string;
    landingConflictMaterialized?: boolean;
  };
  return { manifest, inspection: await inspectOperation(task.bundle!) };
}

for (const continued of [false, true]) {
  const path = continued ? "continued" : "fresh";
  test(`${path} materialized conflict inspection reports the markers written to the source`, async (t) => {
    await withRecheckScenario(t, { continued, materialized: true }, async (scenario) => {
      await assertMaterializedConflict(scenario);
      const { manifest, inspection } = await inspectDurableLanding(scenario);
      assert.equal(manifest.landingStatus, "conflicted");
      assert.match(inspection.manifest.sourceWorkspace.guidance, /Conflicts were materialized into the source workspace/);
      assert.equal(manifest.landingConflictMaterialized, true);
    });
  });

  test(`${path} final-recheck conflict inspection reports an unchanged source`, async (t) => {
    await withRecheckScenario(t, { continued }, async (scenario) => {
      await assertRecheckFailure(scenario, continued);
      const { manifest, inspection } = await inspectDurableLanding(scenario);
      assert.equal(manifest.landingStatus, "conflicted");
      assert.match(inspection.manifest.sourceWorkspace.guidance, /source workspace remains unchanged/);
      assert.equal(manifest.landingConflictMaterialized, undefined);
      if (!continued) {
        const landing = scenario.controller.inspect(scenario.started.executionId, scenario.taskId).tasks[0]!.result?.landing;
        assert.equal(landing?.status, "conflicted");
        assert.equal(landing?.conflictMaterialized, undefined, "no callback confirmed materialization when the source was unchanged");
      }
    });
  });
}

for (const continued of [false, true]) {
  for (const lateFault of ["save", "publishAssociations"] as const) {
    test(`${continued ? "continued" : "fresh"} materialized conflict wakes only once when later ${lateFault} fails`, async t => {
      await withRecheckScenario(t, { continued, materialized: true, lateFault }, assertMaterializedConflict);
    });
  }
  test(`MarkClean during ${continued ? "continued" : "fresh"} conflict publication emits no stale conflict wake`, async (t) => {
    await withRecheckScenario(t, {
      continued,
      materialized: true,
      holdConflictPublication: true,
    }, async (scenario) => {
      const held = scenario.controller.inspect(scenario.started.executionId, scenario.taskId);
      assert.equal(held.tasks[0]?.state, "conflicted");
      assert.ok(held.conflictGate);
      await writeFile(join(scenario.source, "shared.txt"), "resolved\n", "utf8");
      const outcome = await scenario.controller.markClean({ actor: "model" });
      assert.equal(outcome.cleared, true);
      assert.equal(scenario.controller.inspect(scenario.started.executionId, scenario.taskId).tasks[0]?.state, "landed");
      scenario.releasePublish();
      await waitForRuntimeIdle(scenario.controller);
      assert.equal(failureEvents(scenario.messages).length, 0, "the settled conflict must not notify after MarkClean landed the task");
      assert.equal(scenario.controller.inspect(scenario.started.executionId, scenario.taskId).conflictGate, undefined);
    });
  });
}
