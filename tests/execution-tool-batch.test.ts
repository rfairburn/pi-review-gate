import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after, before } from "node:test";
import { normalizeConfig } from "../src/config";
import {
  BACKGROUND_TASK_STATES,
  isActiveTaskState,
  isForceMergeCandidateTaskState,
  isInterruptibleTaskState,
  stateFromContinuationProgress,
  stateFromWaveProgress,
} from "../src/execution/background-controller";
import { ExecutionToolManager } from "../src/execution/tool";
import { DeferredToolManager } from "../src/deferred-tools";
import type { OperatingMode } from "../src/config";
import { createExecutorToolCatalog, type ExecutorToolCatalog } from "../src/execution/tool-catalog";
import { createState } from "../src/state";
import { NativeToolCallPreflight } from "../src/tool-call-preflight";
import { toolCallFingerprint } from "../src/tool-call-fingerprint";
import { initGitRepo } from "./helpers/background-controller-fixtures";

const executionToolNames = [
  "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue",
  "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels",
];

// Issue #309: the interactive /subtask-steer mode labels.
const STEER_MODE_DEFER = "Steer without interrupting the active turn";
const STEER_MODE_INTERRUPT = "Interrupt the active turn, then steer";

type ExecuteTool = (id: string, params: unknown, signal?: AbortSignal, update?: unknown, ctx?: unknown) => Promise<Record<string, any>>;

function executionTool(tools: Array<Record<string, any>>, name: string): Record<string, any> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `${name} was not registered`);
  return tool;
}

/** Disposable committed repository the harness tasks capture (#1261): the live
 *  checkout holds other test files' temporary entries, which capture may
 *  correctly reject before these tests observe the task. */
let captureWorkspace = "";

before(async () => {
  captureWorkspace = await mkdtemp(join(tmpdir(), "pi-review-tool-batch-source-"));
  await initGitRepo(captureWorkspace);
});

after(async () => {
  if (captureWorkspace) await rm(captureWorkspace, { recursive: true, force: true });
});

function harness(options: {
  /** Explicit isolated source for tests that must keep a task alive through capture. */
  cwd?: string;
  slowExecutor?: boolean;
  expandedView?: boolean;
  researchCapable?: boolean;
  resourceCapacity?: number;
  activeTools?: string[];
  /** Durable-by-reference parent snapshot: tests may mutate the live list mid-run. */
  liveParentTools?: string[];
  omitActiveToolSnapshot?: boolean;
  /** Production wiring: the parent's live deferred-tool authority (index.ts passes DeferredToolManager.authorizedToolNames). */
  authorizedTools?: () => string[] | undefined;
  deferredPiTools?: boolean;
  /** Issue #434 canonical denial config installed on the manager's live config. */
  toolsDeny?: { topLevelDeny?: string[]; executorDeny?: string[] };
  /**
   * Deterministic executor hold for admission-only fixtures: the fake child
   * stays alive while this file exists and exits on its own once the test
   * removes it, so teardown settles children instead of aborting a runtime
   * that may still be mid-launch (#434).
   */
  executorGatePath?: string;
  submittedFingerprintFor?: (toolCallId: string, toolName: string) => string | undefined;
  onNativeToolError?: (toolCallId: string, toolName: string) => void;
} = {}) {
  const tools: Array<Record<string, any>> = [];
  const commands: string[] = [];
  const commandHandlers = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const notices: string[] = [];
  const active: Array<{ name: string; enabled: boolean }> = [];
  const pi: Record<string, any> = {
    registerTool(tool: Record<string, any>) { tools.push(tool); },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.push(name);
      commandHandlers.set(name, options.handler);
    },
    setToolActive(name: string, enabled: boolean) { active.push({ name, enabled }); },
  };
  if (!options.omitActiveToolSnapshot) {
    pi.getActiveTools = options.liveParentTools
      ? () => [...options.liveParentTools!]
      : () => options.activeTools ?? ["read", "bash", ...executionToolNames];
  }
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    ...(options.toolsDeny !== undefined ? { tools: options.toolsDeny } : {}),
    externalAgents: {
      "fake": {
        adapter: options.researchCapable ? "codex-cli" : "run-as-binary",
        command: process.execPath,
        execution: {
          ...(options.researchCapable ? {} : { protocol: "pi-review-executor-jsonl-v1" as const }),
          ...(options.executorGatePath !== undefined
            ? {
                args: ["-e", "const fs=require('node:fs');process.stdin.resume();const gate=process.env.PI_REVIEW_TEST_EXECUTOR_GATE;const timer=setInterval(()=>{if(!gate||!fs.existsSync(gate)){clearInterval(timer);process.exit(0)}},25)"],
                env: { PI_REVIEW_TEST_EXECUTOR_GATE: options.executorGatePath },
              }
            : {
                args: options.slowExecutor
                  ? ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{},30000))"]
                  : undefined,
              }),
        }
      }
    },
    execution: options.resourceCapacity === undefined
      ? {
          deferredPiTools: options.deferredPiTools,
          // A single external executor at the default shared capacity of four.
          workerResources: { "default": { selection: { source: "external", id: "fake" }, maxConcurrent: 4 } },
          routes: {
            execute: [{ resourceId: "default" }],
            research: options.researchCapable ? [{ resourceId: "default" }] : [],
          },
        }
      : {
          workerResources: {
            "fake-shared": {
              selection: { source: "external", id: "fake" },
              maxConcurrent: options.resourceCapacity
            }
          },
          routes: { execute: [{ resourceId: "fake-shared" }], research: [] },
          maxWorkers: 4,
          deferredPiTools: options.deferredPiTools,
        },
    ui: { subtasksViewExpanded: options.expandedView ?? false },
  });
  const manager = new ExecutionToolManager({
    pi,
    config,
    state: createState(),
    cwd: () => options.cwd ?? captureWorkspace,
    submittedFingerprintFor: options.submittedFingerprintFor,
    onNativeToolError: options.onNativeToolError,
    authorizedTools: options.authorizedTools,
    notify: (message) => { notices.push(message); },
    onExpandedViewChanged: (expanded) => { config.ui = { ...config.ui, subtasksViewExpanded: expanded }; },
  });
  manager.sync();
  return { tools, commands, commandHandlers, notices, active, manager, config };
}

test("operation-specific execution tools expose exact durable schemas", () => {
  const { tools, commands, active } = harness();
  assert.deepEqual(tools.map((tool) => tool.name), executionToolNames);
  assert.deepEqual(active, executionToolNames.map((name) => ({ name, enabled: true })));
  assert.deepEqual(commands.sort(), [
    "subtask-add",
    "subtask-force-merge",
    "subtask-inspect",
    "subtask-interrupt",
    "subtask-mark-clean",
    "subtask-steer",
    "subtasks",
    "subtasks-view",
  ]);
  const expectedProperties: Record<string, string[]> = {
    // #25: the optional explicit execution workspace target is a Start-only
    // top-level parameter; every other tool keeps its exact property set.
    SubtasksStart: ["kind", "workspace", "tasks"],
    SubtasksAdd: ["executionId", "tasks"],
    SubtasksInspect: ["executionId", "taskId", "offset", "lines", "evidence"],
    SubtasksWatch: ["executionId", "taskId", "after", "wake_on"],
    SubtasksContinue: ["executionId", "taskId", "bundle", "instructions", "instructionId", "inPlace"],
    SubtasksSteer: ["executionId", "taskId", "taskIds", "all", "instructions", "instructionId", "interrupt"],
    SubtasksInterrupt: ["executionId", "taskId", "interruptMode", "instructionId"],
    SubtasksForceMerge: ["executionId", "taskId", "mergeAnyhow", "instructionId"],
    SubtasksMarkClean: [],
    SubtasksModels: [],
  };
  for (const tool of tools) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    assert.deepEqual(Object.keys(tool.parameters.properties), expectedProperties[tool.name], tool.name);
    assert.equal(tool.parameters.properties.action, undefined, tool.name);
    assert.ok(tool.promptGuidelines.some((guideline: string) => /Steering wins over review/.test(guideline)), tool.name);
    assert.ok(tool.promptGuidelines.some((guideline: string) => /Quiet mode \(the default\)/.test(guideline)), tool.name);
  }
  const start = executionTool(tools, "SubtasksStart").parameters;
  assert.deepEqual(start.required, ["tasks"]);
  assert.equal(start.properties.tasks.minItems, 1);
  assert.equal(start.properties.tasks.maxItems, 128);
  assert.equal(start.properties.tasks.items.properties.wakeOn, undefined);
  assert.equal(start.properties.instructions, undefined);
  // #179: one explicit boolean opt-in; strict continuation stays the default.
  const continueParams = executionTool(tools, "SubtasksContinue").parameters;
  assert.equal(continueParams.properties.inPlace.type, "boolean");
  assert.deepEqual(continueParams.required, ["instructions"]);
  assert.match(continueParams.properties.inPlace.description, /Omitted or false keeps strict checkpoint-verified continuation/);
  const steer = executionTool(tools, "SubtasksSteer").parameters;
  assert.equal(steer.properties.interrupt.type, "boolean");
  assert.deepEqual(steer.required, ["instructions"]);
  const forceMerge = executionTool(tools, "SubtasksForceMerge").parameters;
  assert.equal(forceMerge.properties.bundle, undefined);
  assert.match(forceMerge.properties.mergeAnyhow.description, /manual workspace inspection/i);
  assert.match(executionTool(tools, "SubtasksInterrupt").parameters.properties.interruptMode.description, /must always be inspected afterward/i);
  const watch = executionTool(tools, "SubtasksWatch").parameters;
  // #867: either handle names the target, so neither is required on its own.
  assert.equal(watch.required, undefined);
  assert.match(watch.properties.executionId.description, /Required when taskId is omitted/);
  assert.match(watch.properties.taskId.description, /Watches only this task/);
  assert.match(watch.properties.after.description, /Optional one-shot delay/i);
  const wakeOn = watch.properties.wake_on;
  assert.equal(wakeOn.additionalProperties, false);
  assert.deepEqual(wakeOn.required, ["match"]);
  assert.equal(wakeOn.properties.match.oneOf[0].maxLength, 512);
  assert.equal(wakeOn.properties.match.oneOf[1].maxItems, 16);
  assert.equal(wakeOn.properties.match.oneOf[1].items.maxLength, 512);
  assert.deepEqual(wakeOn.properties.sources.items.enum, ["tool_call", "tool_result", "message"]);
  // #864: the Watch card text native MCP `listTools` shows states the one-shot
  // mechanics as facts and shows a cadence as an ordinary option, never as a
  // limit on how often a checkpoint may be armed.
  const watchTool = executionTool(tools, "SubtasksWatch");
  const watchDescription = String(watchTool.description);
  assert.match(watchDescription, /fires at most once/, "the Watch description keeps the one-shot mechanics");
  assert.match(watchDescription, /replaces any prior watch for that execution and an earlier actionable event cancels it/, "the Watch description keeps replacement and cancellation");
  assert.match(watchDescription, /Call it again after it fires to arm the next checkpoint/, "the Watch description shows rearming as the normal next step");
  assert.match(watchDescription, /checkpoints on a cadence are fine/, "the Watch description plainly allows a cadence");
  assert.doesNotMatch(watchDescription, /not a recurring heartbeat|only when|never/i, "the Watch description states mechanics, not a prohibition");
  const watchSnippet = String(executionTool(tools, "SubtasksWatch").promptSnippet);
  assert.match(watchSnippet, /fires at most once, so call it again after it fires to arm the next one/);
  assert.match(watchSnippet, /checkpoints on a cadence are fine/);
  const inspectSnippet = String(executionTool(tools, "SubtasksInspect").promptSnippet);
  assert.match(inspectSnippet, /purposeful checks are fine, including periodic ones/);
  assert.match(inspectSnippet, /Keep blocking sleeps and waiting loops out of the foreground/);
  assert.doesNotMatch(inspectSnippet, /move repeated monitoring to the background/, "repeat supervision is not framed as something that must leave the foreground");
  const watchGuideline = String((watchTool.promptGuidelines as string[]).find((guideline: string) => guideline.startsWith("SubtasksWatch returns immediately")));
  assert.match(watchGuideline, /fires at most once — so call it again to arm the next checkpoint/);
  assert.match(watchGuideline, /Checking in on a cadence is ordinary supervision/);
  assert.match(watchGuideline, /a check-in alone is never a violation to correct/);
  assert.match(watchGuideline, /blocking foreground sleep or waiting loop/);
  assert.doesNotMatch(watchGuideline, /not a recurring heartbeat|never turn it into|only when a future/, "the watch guideline no longer forbids repeated checks");
  // #53: inspection requires an explicit taskId; the other task-targeted tools
  // keep their optional-ID contract.
  const inspectParams = executionTool(tools, "SubtasksInspect").parameters;
  assert.deepEqual(inspectParams.required, ["taskId"]);
  assert.match(String(inspectParams.properties.taskId.description), /required for inspection/i);
  for (const name of ["SubtasksContinue", "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge"]) {
    const params = executionTool(tools, name).parameters;
    const required = Array.isArray(params.required) ? params.required : [];
    assert.ok(!required.includes("taskId"), name);
    assert.match(String(params.properties.taskId.description), /may be omitted only when the execution contains exactly one task/i, name);
  }
});

test("SubtasksWatch validates live rules and forwards pattern, combined, and time-only calls", async () => {
  const { tools, manager } = harness();
  const watch = executionTool(tools, "SubtasksWatch").execute as ExecuteTool;
  const controller = (manager as unknown as { controller: { watch: (...args: any[]) => any } }).controller;
  const originalWatch = controller.watch;
  const calls: Array<{ executionId?: string; afterMs?: number; rules?: unknown; taskId?: string }> = [];
  controller.watch = (executionId?: string, afterMs?: number, rules?: unknown, taskId?: string) => {
    calls.push({ executionId, afterMs, rules, ...(taskId === undefined ? {} : { taskId }) });
    return {
      executionId,
      afterMs,
      armedAt: "2026-01-01T00:00:00.000Z",
      ...(afterMs === undefined ? {} : { dueAt: "2026-01-01T00:15:00.000Z" }),
      replaced: false,
    };
  };
  try {
    const pattern = await watch("watch-pattern", {
      executionId: "exec-pattern",
      wake_on: { match: "ENOSPC" },
    }, undefined, undefined, {});
    const combined = await watch("watch-combined", {
      executionId: "exec-combined",
      after: "15m",
      wake_on: { match: ["npm run test:run", "EBUSY"], sources: ["tool_call", "message"] },
    }, undefined, undefined, {});
    const timeOnly = await watch("watch-time", { executionId: "exec-time", after: "30s" }, undefined, undefined, {});
    assert.equal(pattern.isError, false);
    assert.equal(combined.isError, false);
    assert.equal(timeOnly.isError, false);
    const oneTask = await watch("watch-task", { taskId: "task-one", after: "30s" }, undefined, undefined, {});
    assert.equal(oneTask.isError, false);
    assert.deepEqual(calls, [
      { executionId: "exec-pattern", afterMs: undefined, rules: { match: ["ENOSPC"] } },
      { executionId: "exec-combined", afterMs: 900_000, rules: { match: ["npm run test:run", "EBUSY"], sources: ["tool_call", "message"] } },
      { executionId: "exec-time", afterMs: 30_000, rules: undefined },
      { executionId: undefined, afterMs: 30_000, rules: undefined, taskId: "task-one" },
    ]);
    assert.match(pattern.content[0].text, /wake_on patterns/);
    assert.match(combined.content[0].text, /whichever comes first/);
    assert.match(timeOnly.content[0].text, /after 30s/);
    assert.equal("match" in pattern.details, false, "raw patterns are not added to the subscription result");

    const invalid: unknown[] = [
      { executionId: "exec-x" },
      { after: "30s" },
      { taskId: "task-x" },
      { taskId: "", after: "30s" },
      { executionId: "exec-x", wake_on: { match: "" } },
      { executionId: "exec-x", wake_on: { match: [] } },
      { executionId: "exec-x", wake_on: { match: ["ok", " "] } },
      { executionId: "exec-x", wake_on: { match: "x".repeat(513) } },
      { executionId: "exec-x", wake_on: { match: Array.from({ length: 17 }, () => "x") } },
      { executionId: "exec-x", wake_on: { match: "x", sources: [] } },
      { executionId: "exec-x", wake_on: { match: "x", sources: ["tool_call", "tool_call"] } },
      { executionId: "exec-x", wake_on: { match: "x", sources: ["process"] } },
      { executionId: "exec-x", wake_on: { match: "x", extra: true } },
    ];
    for (const [index, params] of invalid.entries()) {
      const response = await watch(`watch-invalid-live-${index}`, params, undefined, undefined, {});
      assert.equal(response.isError, true, JSON.stringify(params));
      assert.match(response.content[0].text, /^Invalid SubtasksWatch request: /);
    }
    assert.equal(calls.length, 4, "invalid requests never reach the controller");
  } finally {
    controller.watch = originalWatch;
    await manager.shutdown();
  }
});

test("SubtasksContinue carries one explicit boolean inPlace opt-in to the controller and validates it", async () => {
  const { tools, manager } = harness();
  const continueTool = executionTool(tools, "SubtasksContinue").execute as ExecuteTool;
  const received: Array<Record<string, unknown>> = [];
  (manager as unknown as { controller: { continueTask: (input: Record<string, unknown>) => Promise<never> } }).controller.continueTask =
    async (input) => {
      received.push(input);
      throw new Error("stub controller");
    };
  const invalid = await continueTool("in-place-invalid", { instructions: "go", inPlace: "yes" });
  assert.equal(invalid.isError, true);
  assert.match(String(invalid.content?.[0]?.text), /inPlace must be boolean/);
  const steerWithFlag = await (executionTool(tools, "SubtasksSteer").execute as ExecuteTool)("steer-in-place", {
    executionId: "exec", taskId: "task", instructions: "go", inPlace: true,
  });
  assert.equal(steerWithFlag.isError, true);
  assert.match(String(steerWithFlag.content?.[0]?.text), /inPlace is not valid for action steer/);
  assert.equal(received.length, 0, "invalid requests never reach the controller");
  await continueTool("in-place-true", { executionId: "exec", taskId: "task", instructions: "go", inPlace: true });
  await continueTool("in-place-false", { executionId: "exec", taskId: "task", instructions: "go", inPlace: false });
  await continueTool("in-place-omitted", { executionId: "exec", taskId: "task", instructions: "go" });
  assert.equal(received.length, 3);
  assert.equal(received[0]!.inPlace, true);
  assert.equal("inPlace" in received[1]!, false, "false is the strict default, not a second representation");
  assert.equal("inPlace" in received[2]!, false);
  await manager.shutdown();
});

test("dispatch guidance carries the beneficial-parallelism and bounded-task policy", () => {
  // Policy-presence check on the model-facing dispatch surface: it validates
  // that the shipped wording is wired into the tools, not that any model
  // consistently chooses beneficial parallelism.
  const { tools } = harness();
  for (const name of ["SubtasksStart", "SubtasksAdd"]) {
    const guidelines = executionTool(tools, name).promptGuidelines as string[];
    assert.ok(guidelines.some((guideline) => /opportunity, not a utilization target/.test(guideline)), name);
    assert.ok(guidelines.some((guideline) => /one concrete, coherent outcome per subtask/.test(guideline)), name);
    assert.ok(guidelines.some((guideline) => /shared contracts are settled/.test(guideline)), name);
    assert.ok(guidelines.some((guideline) => /without assuming which model serves the worker/.test(guideline)), name);
    // The policy never mandates concurrency volume, research companions, or
    // timeout-based cancellation.
    for (const guideline of guidelines) {
      assert.doesNotMatch(guideline, /at least \d+ tasks|minimum of \d+ tasks/i, name);
      assert.doesNotMatch(guideline, /mandatory research/i, name);
      assert.doesNotMatch(guideline, /cancels? after \d+/i, name);
    }
  }
});

test("runtime synchronization never widens the orchestrator's native --tools allowlist", () => {
  const { active } = harness({ activeTools: ["read", "bash"] });
  assert.deepEqual(active, executionToolNames.map((name) => ({ name, enabled: false })));
});

test("background task state predicates classify every durable state consistently", () => {
  const active = new Set(["queued", "capturing", "running", "reviewing", "accepted", "waiting_to_land", "landing"]);
  for (const state of BACKGROUND_TASK_STATES) {
    assert.equal(isActiveTaskState(state), active.has(state), state);
    assert.equal(isInterruptibleTaskState(state), active.has(state), state);
    assert.equal(isForceMergeCandidateTaskState(state), !active.has(state), state);
  }
});

test("typed progress phases determine task state independently of display prose", () => {
  assert.equal(stateFromContinuationProgress({ phase: "executing", message: "review accepted; begin landing" }), "running");
  assert.equal(stateFromContinuationProgress({ phase: "correcting", message: "ordinary executor work" }), "running");
  assert.equal(stateFromContinuationProgress({ phase: "confirming", message: "ordinary executor work" }), "running");
  assert.equal(stateFromContinuationProgress({ phase: "reviewing", message: "executor is running" }), "reviewing");
  assert.equal(stateFromContinuationProgress({ phase: "accepted", message: "executor is running" }), "accepted");
  assert.equal(stateFromContinuationProgress({ phase: "integrating", message: "review activity" }), "waiting_to_land");
  assert.equal(stateFromContinuationProgress({ phase: "landing", message: "executor is running" }), "landing");

  assert.equal(stateFromWaveProgress({ phase: "working", message: "landing now", subtask: { phase: "executing", message: "reviewing" } }), "running");
  assert.equal(stateFromWaveProgress({ phase: "working", message: "executor running", subtask: { phase: "reviewing", message: "running" } }), "reviewing");
});

test("subtask launch fails closed when Pi cannot provide its native active-tool allowlist", async () => {
  const observedErrors: Array<[string, string]> = [];
  const { tools, manager } = harness({
    omitActiveToolSnapshot: true,
    onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
  });
  try {
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const response = await start("missing-tool-snapshot", {
      tasks: [{ title: "must not launch", instructions: "do nothing", acceptanceCriteria: ["No worker starts"] }],
    }, undefined, undefined, {});
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /Execution requires an authoritative parent active-tool snapshot/);
    assert.deepEqual(observedErrors, [["missing-tool-snapshot", "SubtasksStart"]]);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

type LivenessGroupFixture = { executionId: string; startCallFingerprint?: string; tasks: Array<{ state: string }> };

function controllerGroups(manager: ExecutionToolManager): Map<string, LivenessGroupFixture> {
  return (manager as unknown as { controller: { groups: Map<string, LivenessGroupFixture> } }).controller.groups;
}

/**
 * Live lifecycle runtimes for one manager. Zero means every admitted worker
 * has settled, so teardown cannot abort a runtime that is still launching.
 */
function controllerRuntimes(manager: ExecutionToolManager): Map<string, { executionId?: string }> {
  return (manager as unknown as { controller: { runtimes: Map<string, { executionId?: string }> } }).controller.runtimes;
}

test("SubtasksStart liveness covers queued/reviewing work, unidentifiable legacy identity, and settled groups", async () => {
  const { manager } = harness();
  const params = {
    tasks: [{ title: "liveness task", instructions: "remain active", acceptanceCriteria: ["eventually settle"] }],
  };
  const fingerprint = toolCallFingerprint("SubtasksStart", params)!;
  const other = toolCallFingerprint("SubtasksStart", { tasks: [{ title: "different", instructions: "different", acceptanceCriteria: ["different"] }] })!;
  const groups = controllerGroups(manager);
  const group: LivenessGroupFixture = {
    executionId: "exec-liveness-fixture",
    startCallFingerprint: fingerprint,
    tasks: [{ state: "queued" }],
  };
  groups.set(group.executionId, group);
  try {
    for (const state of ["queued", "reviewing"]) {
      group.tasks[0]!.state = state;
      assert.deepEqual(manager.startLiveness(fingerprint), { state: "active", identity: group.executionId }, `${state} remains live`);
    }
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" });

    delete group.startCallFingerprint; // #195: legacy/restored active group with no trustworthy identity
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" },
      "an unidentifiable legacy group does not by itself block a new start (accepted duplicate risk)");
    group.tasks[0]!.state = "failed";
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" }, "settled groups do not block nonadjacent starts");
  } finally {
    groups.clear();
    await manager.shutdown();
    await manager.detach();
  }
});

test("unidentifiable legacy active groups alone do not block otherwise admissible SubtasksStart", async () => {
  const { manager } = harness();
  const other = toolCallFingerprint("SubtasksStart", { tasks: [{ title: "fresh", instructions: "fresh work", acceptanceCriteria: ["finish fresh"] }] })!;
  const groups = controllerGroups(manager);
  try {
    // A missing fingerprint (pre-fingerprint build) and a malformed one are
    // both unidentifiable legacy identities, active or not.
    const missing: LivenessGroupFixture = { executionId: "exec-legacy-missing", tasks: [{ state: "running" }] };
    groups.set(missing.executionId, missing);
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" },
      "a legacy active group with no recorded fingerprint alone does not block a new start");

    const malformed: LivenessGroupFixture = {
      executionId: "exec-legacy-malformed",
      startCallFingerprint: "not-a-fingerprint",
      tasks: [{ state: "queued" }],
    };
    groups.set(malformed.executionId, malformed);
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" },
      "unidentifiable legacy groups do not produce unknown and cannot block by themselves");
  } finally {
    groups.clear();
    await manager.shutdown();
    await manager.detach();
  }
});

test("a known matching active group still blocks in the presence of unidentifiable legacy groups", async () => {
  const { manager } = harness();
  const fingerprint = toolCallFingerprint("SubtasksStart", {
    tasks: [{ title: "known identity", instructions: "remain active", acceptanceCriteria: ["eventually settle"] }],
  })!;
  const other = toolCallFingerprint("SubtasksStart", { tasks: [{ title: "different", instructions: "different", acceptanceCriteria: ["different"] }] })!;
  const groups = controllerGroups(manager);
  // Inserted first, so the liveness scan visits the legacy group before the
  // matching one: it must not shadow or short-circuit the known match.
  const legacy: LivenessGroupFixture = { executionId: "exec-legacy-first", tasks: [{ state: "running" }] };
  const known: LivenessGroupFixture = {
    executionId: "exec-known-second",
    startCallFingerprint: fingerprint,
    tasks: [{ state: "queued" }],
  };
  groups.set(legacy.executionId, legacy);
  groups.set(known.executionId, known);
  try {
    assert.deepEqual(manager.startLiveness(fingerprint), { state: "active", identity: known.executionId },
      "a known identical active group blocks across an intervening legacy group");
    assert.deepEqual(manager.startLiveness(other), { state: "inactive" }, "distinct starts remain admissible");
  } finally {
    groups.clear();
    await manager.shutdown();
    await manager.detach();
  }
});

test("unknown liveness from a failing or unavailable controller still fails closed at preflight", async () => {
  const emit = async (
    hooks: Map<string, Array<(...args: unknown[]) => unknown>>,
    name: string,
    ...args: unknown[]
  ): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of hooks.get(name) ?? []) results.push(await handler(...args));
    return results;
  };
  type StartDecision = { block?: boolean; reason?: string } | undefined;
  const makeRuntime = (subtaskStart?: (fingerprint: string) => { state: "active" | "unknown" | "inactive"; identity?: string }) => {
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const preflight = new NativeToolCallPreflight({ subtaskStartLiveness: subtaskStart });
    const pi = {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
    };
    assert.equal(preflight.registerLifecycleHooks(pi), true);
    assert.equal(preflight.registerToolCallHook(pi), true);
    return async (id: string): Promise<StartDecision> => {
      const input = { tasks: [{ title: "Failing liveness", instructions: "remain active", acceptanceCriteria: ["eventually finish"] }] };
      await emit(hooks, "message_end", {
        message: { role: "assistant", content: [{ type: "toolCall", id, name: "SubtasksStart", arguments: input }] },
      });
      await emit(hooks, "tool_execution_start", { toolCallId: id, toolName: "SubtasksStart", args: input });
      const results = await emit(hooks, "tool_call", { toolCallId: id, toolName: "SubtasksStart", input });
      return results.find((value) => value !== undefined) as StartDecision;
    };
  };

  // A throwing liveness lookup fails closed.
  const failing = makeRuntime(() => { throw new Error("liveness service unavailable"); });
  const thrown = await failing("subtask-liveness-throw");
  assert.equal(thrown?.block, true);
  assert.match(thrown?.reason ?? "", /could not verify whether identical work is active/);

  // A missing (unavailable) liveness service fails closed the same way.
  const unavailable = makeRuntime();
  const absent = await unavailable("subtask-liveness-absent");
  assert.equal(absent?.block, true);
  assert.match(absent?.reason ?? "", /could not verify whether identical work is active/);

  // A healthy inactive lookup still admits the start.
  const healthy = makeRuntime(() => ({ state: "inactive" }));
  assert.equal(await healthy("subtask-liveness-healthy"), undefined);
});

test("execution review readiness reports every unfinished task and omits terminal tasks", async () => {
  const { tools, manager } = harness({ slowExecutor: true });
  try {
    const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const started = await execute("readiness-start", {
      tasks: [{ title: "readiness task", instructions: "remain active", acceptanceCriteria: ["eventually finish"] }],
    }, undefined, undefined, {});
    assert.equal(started.isError, false);
    const readiness = manager.reviewReadiness();
    assert.equal(readiness.length, 1);
    assert.equal(readiness[0]?.kind, "execute");
    assert.equal(readiness[0]?.title, "readiness task");
    assert.ok(readiness[0] && isActiveTaskState(readiness[0].state));
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
  assert.deepEqual(manager.reviewReadiness(), []);
});

test("SubtasksWatch replaces an earlier watch and emits one bounded checkpoint while work remains active", async () => {
  // Other tests deliberately retain unsafe symlink fixtures in the checkout.
  // This task must stay active, so capture only a fresh, independently owned source.
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-watch-source-"));
  const { tools, notices, manager } = harness({ slowExecutor: true, cwd });
  try {
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const watch = executionTool(tools, "SubtasksWatch").execute as ExecuteTool;
    const started = await start("watch-start", {
      tasks: [{ title: "watched work", instructions: "remain active", acceptanceCriteria: ["eventually finish"] }],
    }, undefined, undefined, {});
    const executionId = started.details.executionId;

    const first = await watch("watch-first", { executionId, after: "2s" }, undefined, undefined, {});
    assert.equal(first.isError, false);
    assert.equal(first.details.replaced, false);
    const replacement = await watch("watch-replacement", { executionId, after: "1s" }, undefined, undefined, {});
    assert.equal(replacement.isError, false);
    assert.equal(replacement.details.replaced, true);
    assert.match(replacement.content[0].text, /one checkpoint notification/);
    assert.match(replacement.content[0].text, /There is no need to poll while it is armed, and checking in anyway is fine/);
    assert.match(replacement.content[0].text, /Call SubtasksWatch again after it fires to arm the next checkpoint — checkpoints on a cadence are normal supervision/);

    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 1_200));
    const watchNotices = notices.filter((notice) => notice.includes("[pi-review-subtask-watch]"));
    assert.equal(watchNotices.length, 1);
    assert.match(watchNotices[0]!, /watched work · (queued|capturing|running)/);
    assert.match(watchNotices[0]!, /controls: inspect yes, steer yes/);
    assert.match(watchNotices[0]!, /Call SubtasksWatch again to arm the next checkpoint — checkpoints on a cadence are fine/);
    assert.match(watchNotices[0]!, /a check-in alone is never a reason to steer or correct a worker/);

    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 1_050));
    assert.equal(notices.filter((notice) => notice.includes("[pi-review-subtask-watch]")).length, 1);
  } finally {
    await manager.shutdown();
    await manager.detach();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("SubtasksWatch validates its duration and cancels on an earlier task failure", async () => {
  const { tools, notices, manager } = harness({ slowExecutor: true });
  try {
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const watch = executionTool(tools, "SubtasksWatch").execute as ExecuteTool;
    const interrupt = executionTool(tools, "SubtasksInterrupt").execute as ExecuteTool;
    const invalid = await watch("watch-invalid", { executionId: "exec-missing", after: "10ms" }, undefined, undefined, {});
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /duration from 1s through 168h/);

    const started = await start("watch-cancel-start", {
      tasks: [{ title: "cancel watched work", instructions: "remain active", acceptanceCriteria: ["eventually finish"] }],
    }, undefined, undefined, {});
    const executionId = started.details.executionId;
    const taskId = started.details.tasks[0].taskId;
    const armed = await watch("watch-cancel-arm", { executionId, after: "1s" }, undefined, undefined, {});
    assert.equal(armed.isError, false);
    const interrupted = await interrupt("watch-cancel-interrupt", {
      executionId,
      taskId,
      interruptMode: "interrupt_as_failure",
    }, undefined, undefined, {});
    assert.equal(interrupted.isError, false);
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 1_100));
    assert.equal(notices.some((notice) => notice.includes("[pi-review-subtask-watch]")), false);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("saved executor settings govern queued dispatch while existing leases keep running", async () => {
  const tools: Array<Record<string, any>> = [];
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      qwen: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{},30000))"] } },
      deepseek: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{},30000))"] } },
    },
    execution: {
workerResources: {
  "qwen": {
    selection: { source: "external", id: "qwen" }, maxConcurrent: 1
  },
  "deepseek": {
    selection: { source: "external", id: "deepseek" }, maxConcurrent: 1
  }
},
  routes: { execute: [{ resourceId: "qwen" }, { resourceId: "deepseek" }], research: [] },
maxWorkers: 1,
    },
  });
  const manager = new ExecutionToolManager({
    pi: {
      registerTool(tool: Record<string, any>) { tools.push(tool); },
      registerCommand() {},
      setToolActive() {},
      getActiveTools() { return ["read", ...executionToolNames]; },
    },
    config,
    state: createState(),
    cwd: () => captureWorkspace,
  });
  manager.sync();
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const inspectTool = executionTool(tools, "SubtasksInspect").execute as ExecuteTool;
  let executionRoot: string | undefined;
  try {
    const started = await start("live-settings-start", {
      tasks: [
        { title: "existing lease", instructions: "remain active", acceptanceCriteria: ["eventually finish"] },
        { title: "queued dispatch", instructions: "remain queued", acceptanceCriteria: ["eventually finish"] },
      ],
    }, undefined, undefined, {});
    executionRoot = started.details.root as string;
    const executionId = started.details.executionId as string;
    const [firstTaskId, secondTaskId] = started.details.tasks.map((task: { taskId: string }) => task.taskId) as [string, string];
    const inspect = (taskId: string) => inspectTool("live-settings-inspect", { executionId, taskId }, undefined, undefined, {}).then((response: Record<string, any>) => response.details as Record<string, any>);
    await waitUntil(async () => (await inspect(firstTaskId)).tasks[0]?.executorEntryId === "qwen");

    config.execution!.workerResources = {
      deepseek: { selection: { source: "external", id: "deepseek" }, maxConcurrent: 1 },
    };
    config.execution!.maxWorkers = 2;
    manager.sync();

    const inspection = await waitUntil(async () => {
      const current = await inspect(secondTaskId);
      return current.tasks[0]?.executorEntryId === "deepseek" ? current : undefined;
    });
    assert.equal((await inspect(firstTaskId)).tasks[0]?.executorEntryId, "qwen");
    assert.equal(inspection.tasks[0]?.executorEntryId, "deepseek");
  } finally {
    await manager.shutdown();
    await manager.detach();
    if (executionRoot) await rm(executionRoot, { recursive: true, force: true });
  }
});

test("resource capacity is a grand total across independent subtask groups", async () => {
  const { tools, manager } = harness({ slowExecutor: true, resourceCapacity: 1 });
  try {
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const first = await start("capacity-group-one", {
      tasks: [{ title: "First holder", instructions: "Remain active", acceptanceCriteria: ["Eventually finish"] }],
    }, undefined, undefined, {});
    const second = await start("capacity-group-two", {
      tasks: [{ title: "Second waiter", instructions: "Wait for capacity", acceptanceCriteria: ["Eventually finish"] }],
    }, undefined, undefined, {});

    assert.equal(first.details.scheduling.activePoolLeases, 1);
    assert.equal(second.details.tasks[0].dispatchState, "waiting_for_capacity");
    assert.equal(second.details.scheduling.activePoolLeases, 1);
    assert.equal(second.details.scheduling.availablePoolSlots, 0);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("operation-specific execution tools reject malformed and obsolete requests with diagnostics", async () => {
  const { tools } = harness();
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  for (const [id, request] of [
    ["empty", { tasks: [] }],
    ["obsolete", { tasks: [{ title: "T", instructions: "I", acceptanceCriteria: ["A"] }], maxWorkers: 2 }],
    ["unknown-task-key", { tasks: [{ title: "T", instructions: "I", acceptanceCriteria: ["A"], extra: true }] }],
    ["removed-wake-policy", { tasks: [{ title: "T", instructions: "I", acceptanceCriteria: ["A"], wakeOn: { completion: "now" } }] }],
  ] as const) {
    const result = await start(id, request, undefined, undefined, {});
    assert.equal(result.isError, true, id);
    assert.equal(typeof result.details.diagnostic, "string", id);
  }
  const steer = executionTool(tools, "SubtasksSteer").execute as ExecuteTool;
  const missingTarget = await steer("missing-steer-target", { instructions: "change direction" }, undefined, undefined, {});
  assert.equal(missingTarget.isError, true);
  assert.equal(typeof missingTarget.details.diagnostic, "string");
});

test("restoring an unverifiable background group drops it with a visible diagnostic", async () => {
  const notices: string[] = [];
  const manager = new ExecutionToolManager({
    pi: {},
    config: normalizeConfig({ enabled: false }),
    state: createState(),
    cwd: () => process.cwd(),
    notify: (message) => { notices.push(message); },
  });
  await manager.restoreAssociations({
    waveRoots: [],
    bundles: [],
    groupRoots: [join(tmpdir(), `pi-review-missing-execution-${process.pid}`)],
  });
  assert.deepEqual(manager.associations(), { waveRoots: [], bundles: [], groupRoots: [], conflictGate: undefined });
  // #781: a recorded group root verified gone is collected work the shared
  // restore result reports as reconciled — never a failure notice.
  assert.deepEqual(notices, []);
});

test("operation-specific execution tools render operation, task count, and durable task states", () => {
  const { tools } = harness();
  const theme = { bold: (value: string) => value, fg: (_color: string, value: string) => value };
  const start = executionTool(tools, "SubtasksStart");
  const call = start.renderCall({ tasks: [{}, {}, {}] }, theme).render(100).join("\n");
  assert.match(call, /SubtasksStart/);
  assert.match(call, /3 tasks/);
  const rendered = executionTool(tools, "SubtasksInspect").renderResult({
    content: [{ type: "text", text: "inspect: execution exec-1" }],
    details: {
      tasks: [
        { taskId: "task-q", state: "queued", dispatchState: "waiting_for_capacity", definition: { title: "Waiting work" } },
        { taskId: "task-s", state: "queued", dispatchState: "assigned_starting", definition: { title: "Starting work" } },
        { taskId: "task-a", state: "running", definition: { title: "Fast work" } },
        { taskId: "task-b", state: "conflicted", definition: { title: "Needs merge" } },
      ],
    },
  }, {}, theme).render(120).join("\n");
  assert.match(rendered, /task-q · queued \(executor capacity wait\) · Waiting work/);
  assert.match(rendered, /task-s · queued \(executor assigned\/startup\) · Starting work/);
  assert.match(rendered, /task-a · running · Fast work/);
  assert.match(rendered, /task-b · conflicted · Needs merge/);
});

test("compact task rendering discloses bounded inline omissions and archive-only history", () => {
  const { tools } = harness();
  const theme = { bold: (value: string) => value, fg: (_color: string, value: string) => value };
  const rendered = executionTool(tools, "SubtasksInspect").renderResult({
    content: [{ type: "text", text: "inspect: execution exec-1" }],
    details: {
      archivedCount: 12,
      tasks: Array.from({ length: 11 }, (_unused, index) => ({
        taskId: `task-${index}`,
        state: "running",
        definition: { title: `Task ${index}` },
      })),
    },
  }, {}, theme).render(200).join("\n");
  assert.match(rendered, /task-0 · running · Task 0/);
  assert.match(rendered, /task-7 · running · Task 7/);
  assert.doesNotMatch(rendered, /task-8 · running/);
  assert.match(rendered, /… 3 additional inline task\(s\) omitted from this compact rendering\./);
  assert.match(rendered, /… 12 earlier settled task\(s\) are archived; inspect by taskId for exact history\./);
});

test("/subtasks-view toggles a live multiline widget without entering model context", async () => {
  const { commandHandlers, manager, config } = harness();
  const widgetCalls: Array<{ key: string; content: unknown; placement?: string }> = [];
  const ctx = {
    ui: {
      setWidget(key: string, content: unknown, options?: { placement?: string }) {
        widgetCalls.push({ key, content, placement: options?.placement });
      },
    },
  };
  await commandHandlers.get("subtasks-view")!("", ctx);
  assert.equal(widgetCalls.at(-1)?.key, "review-gate-subtasks");
  assert.equal(widgetCalls.at(-1)?.placement, "belowEditor");
  assert.equal(typeof widgetCalls.at(-1)?.content, "function");
  const expanded = renderWidget(widgetCalls.at(-1)?.content).join("\n");
  assert.match(expanded, /expanded live view/);
  assert.match(expanded, /10 newest events across all tasks/);
  assert.equal(config.ui?.subtasksViewExpanded, true);
  assert.equal("subtasksViewExpanded" in manager.associations(), false);
  const restoredHarness = harness({ expandedView: true });
  const restoredWidgets: unknown[] = [];
  restoredHarness.manager.setUiContext({
    ui: { setWidget: (_key: string, content: unknown) => restoredWidgets.push(content) },
  });
  assert.match(renderWidget(restoredWidgets.at(-1)).join("\n"), /expanded live view/);
  await restoredHarness.manager.shutdown();
  await commandHandlers.get("subtasks-view")!("", ctx);
  assert.equal(widgetCalls.at(-1)?.content, undefined);
  assert.equal(config.ui?.subtasksViewExpanded, false);
});

test("SubtasksStart result explains that queued work may have startup delay", async () => {
  const observedErrors: Array<[string, string]> = [];
  const { tools, manager } = harness({
    onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
  });
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const inspect = executionTool(tools, "SubtasksInspect").execute as ExecuteTool;
  const result = await execute("start-delay", {
    tasks: [{ title: "Waiting work", instructions: "Do bounded work", acceptanceCriteria: ["Work is complete"] }],
  }, undefined, undefined, {});
  assert.equal(result.isError, false);
  assert.deepEqual(observedErrors, [], "successful async start is not later task-status evidence");
  assert.match(result.content[0].text, /Queued tasks may wait for executor startup or available pool capacity/);
  assert.match(result.content[0].text, /Scheduler at acceptance: 1 task\(s\) assigned and starting, 0 still pending dispatch/);
  assert.match(result.content[0].text, /Assignment is not proof that executor startup has completed/);
  assert.equal(result.details.scheduling.dispatchPending, 0);
  assert.equal(result.details.scheduling.dispatchAssigned, 1);
  assert.equal(result.details.scheduling.configuredWorkerLimit, 4);
  assert.equal(result.details.scheduling.estimatedImmediatelyAvailableSlots, 3);
  assert.match(result.content[0].text, /Quiet notification mode is active/);
  assert.match(result.content[0].text, /Every task still triggers a turn when it lands/);
  assert.match(result.content[0].text, /Internal progress stays available in SubtasksInspect and \/subtasks-view without triggering turns/);
  assert.match(result.content[0].text, /you don't have to poll for them/);
  assert.match(result.content[0].text, /periodic SubtasksInspect and a background monitor are ordinary supervision, as is SubtasksWatch rearmed for a cadence when SubtasksWatch is available/);
  assert.match(result.content[0].text, /a harmless status check alone is never a violation to correct/);
  assert.match(result.content[0].text, /Keep blocking sleeps and waiting loops out of the foreground/);
  assert.doesNotMatch(result.content[0].text, /DO NOT POLL/);
  assert.doesNotMatch(result.content[0].text, /not a recurring heartbeat|never turn it into|only when a future one-shot/, "acceptance prose keeps no prohibition on repeated checks");
  assert.match(result.content[0].text, new RegExp(result.details.tasks[0].taskId));
  assert.match(result.content[0].text, /Task handles \(retain these for SubtasksSteer, SubtasksInterrupt, and SubtasksInspect\)/);
  assert.match(result.content[0].text, /executor assigned; startup in progress/);
  const activeCatalog = ["read", "bash", ...executionToolNames];
  assert.deepEqual(result.details.tasks[0].definition.executorToolCatalog, {
    allowedToolCatalog: activeCatalog,
    initialActiveTools: ["read", "bash", "SubtasksStart"],
  });
  assert.equal("executorAllowedTools" in result.details.tasks[0].definition, false);
  assert.equal("executorInitialActiveTools" in result.details.tasks[0].definition, false);
  assert.deepEqual(result.details.tasks[0].timing, {
    queueMs: result.details.tasks[0].timing.queueMs,
    captureMs: 0,
    executionMs: 0,
    reviewMs: 0,
    landingMs: 0,
    totalMs: result.details.tasks[0].timing.totalMs,
  });
  const diagnostic = await inspect("start-delay-inspect", { executionId: result.details.executionId, taskId: result.details.tasks[0].taskId }, undefined, undefined, {});
  assert.match(diagnostic.content[0].text, /Execution diagnostics: revision \d+; peak concurrency \d+\./);
  assert.match(diagnostic.content[0].text, /Scheduler: \d+\/4 workers active;/);
  assert.match(diagnostic.content[0].text, /timing \(ms\): total \d+; queued \d+; capture \d+; execution \d+; review \d+; landing \d+/);
  await manager.shutdown();
});

test("every registered Subtasks tool reports explicit returned errors, but not successful returns", async () => {
  const observedErrors: Array<[string, string]> = [];
  const { tools, manager } = harness({
    onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
  });
  try {
    for (const [index, name] of executionToolNames.entries()) {
      const toolCallId = `invalid-${name}`;
      const response = await (executionTool(tools, name).execute as ExecuteTool)(
        toolCallId,
        { unsupported: true },
        undefined,
        undefined,
        {},
      );
      assert.equal(response.isError, true, `${name} returns its explicit structured error`);
      assert.match(response.content[0].text, /unsupported is not valid for action/);
      assert.deepEqual(observedErrors.at(-1), [toolCallId, name], `${name} reports the exact native call identity`);
      assert.equal(observedErrors.length, index + 1);
    }

    const success = await (executionTool(tools, "SubtasksMarkClean").execute as ExecuteTool)(
      "mark-clean-success",
      {},
      undefined,
      undefined,
      {},
    );
    assert.equal(success.isError, false);
    assert.equal(observedErrors.length, executionToolNames.length, "successful results are not reported as returned errors");
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("native SubtasksStart persists only the admitted raw submitted fingerprint and fails closed without it", async () => {
  const rawInput = {
    tasks: [{ title: "Raw identity", instructions: "Remain active", acceptanceCriteria: ["Eventually finish"] }],
    kind: null,
  };
  const validatedInput = { tasks: rawInput.tasks };
  const submittedFingerprint = toolCallFingerprint("SubtasksStart", rawInput)!;
  const validatedFingerprint = toolCallFingerprint("SubtasksStart", validatedInput)!;
  const { tools, manager } = harness({
    slowExecutor: true,
    submittedFingerprintFor: (toolCallId, toolName) =>
      toolCallId === "native-raw-start" && toolName === "SubtasksStart" ? submittedFingerprint : undefined,
  });
  try {
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const started = await start("native-raw-start", validatedInput, undefined, undefined, {});
    assert.equal(started.isError, false);
    assert.equal(manager.startLiveness(submittedFingerprint).state, "active");
    assert.equal(manager.startLiveness(validatedFingerprint).state, "inactive", "normalized callback params are not the persisted identity");
  } finally {
    await manager.shutdown();
    await manager.detach();
  }

  const missing = harness({ submittedFingerprintFor: () => undefined });
  try {
    const start = executionTool(missing.tools, "SubtasksStart").execute as ExecuteTool;
    const result = await start("native-identity-missing", validatedInput, undefined, undefined, {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /identity could not be verified/);
    assert.match(result.content[0].text, /no group or tasks were created/);
    assert.deepEqual(missing.manager.associations().groupRoots, []);
  } finally {
    await missing.manager.shutdown();
    await missing.manager.detach();
  }
});

test("new downstream tasks start full-active when deferred Pi tools are disabled", async () => {
  const { tools, manager } = harness({ deferredPiTools: false });
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const result = await execute("full-active", {
    tasks: [{ title: "Full active", instructions: "Do bounded work", acceptanceCriteria: ["Work is complete"] }],
  }, undefined, undefined, {});
  const catalog = result.details.tasks[0].definition.executorToolCatalog;
  assert.deepEqual(catalog.initialActiveTools, catalog.allowedToolCatalog);
  await manager.shutdown();
});

test("SubtasksStart creates immutable research groups without child-local evidence tools", async () => {
  const { tools, manager } = harness({
    slowExecutor: true,
    researchCapable: true,
    activeTools: [
      "read", "WebSearch", "WebFetch", "BrowserExtract",
      "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
      "BrowserScroll", "BrowserHover", "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
      "BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress", "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard", "EvidenceAdd", "EvidenceGet", "EvidenceList",
    ],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const add = executionTool(tools, "SubtasksAdd").execute as ExecuteTool;
  const started = await start("research-start", {
    kind: "research",
    tasks: [{
      title: "Inspect safely",
      instructions: "Read the repository and report findings",
      acceptanceCriteria: ["Evidence-backed report is returned"],
    }],
  }, undefined, undefined, {});

  assert.equal(started.details.kind, "research");
  assert.match(started.content[0].text, /research group/);
  const researchCatalog = [
    "read", "WebSearch", "WebFetch", "BrowserExtract",
    "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
    "BrowserScroll", "BrowserHover", "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
  ];
  assert.deepEqual(started.details.tasks[0].definition.executorToolCatalog, {
    allowedToolCatalog: researchCatalog,
    initialActiveTools: ["read"],
  });
  for (const forbidden of ["BrowserClick", "BrowserFill", "BrowserType", "BrowserSelect", "BrowserPress", "BrowserUpload", "BrowserDownloadSave", "BrowserClipboard"]) {
    assert.equal(started.details.tasks[0].definition.executorToolCatalog?.allowedToolCatalog.includes(forbidden), false);
  }
  assert.equal(started.details.tasks[0].definition.backgroundKind, "research");
  assert.equal(manager.reviewReadiness()[0]?.kind, "research");

  const added = await add("research-add", {
    executionId: started.details.executionId,
    tasks: [{
      title: "Inspect another area",
      instructions: "Read another area and report findings",
      acceptanceCriteria: ["A second report is returned"],
    }],
  }, undefined, undefined, {});
  assert.equal(added.details.kind, "research");
  assert.equal(added.details.tasks[1].definition.backgroundKind, "research");
  assert.deepEqual(added.details.tasks[1].definition.executorToolCatalog, {
    allowedToolCatalog: researchCatalog,
    initialActiveTools: ["read"],
  });
  await manager.shutdown();
});

test("slash-command task inspection uses an interactive picker when IDs are omitted", async () => {
  const { tools, commandHandlers, notices, manager } = harness();
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await execute("picker-start", {
    tasks: [{ title: "Pick me", instructions: "Do bounded work", acceptanceCriteria: ["Work is complete"] }],
  }, undefined, undefined, {});
  const selectedOptions: string[][] = [];
  await commandHandlers.get("subtask-inspect")!("", {
    ui: {
      select: async (_title: string, options: string[]) => {
        selectedOptions.push(options);
        return options[0];
      },
    },
  });
  assert.match(selectedOptions[0]![0]!, /Pick me/);
  assert.match(selectedOptions[0]![0]!, new RegExp(started.details.tasks[0].taskId));
  assert.match(notices.at(-1) ?? "", new RegExp(started.details.tasks[0].taskId));
  await manager.shutdown();
});

test("slash-command interrupt selects both the task and outcome when IDs are omitted", async () => {
  const { tools, commandHandlers, notices, manager } = harness({ slowExecutor: true });
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await execute("interrupt-picker-start", {
    tasks: [{ title: "Cancel me", instructions: "Wait for interruption", acceptanceCriteria: ["Task is interrupted"] }],
  }, undefined, undefined, {});
  const selections: string[] = [];
  await commandHandlers.get("subtask-interrupt")!("", {
    ui: {
      select: async (title: string, options: string[]) => {
        selections.push(title);
        return title === "Interrupt outcome" ? "Interrupt as failure" : options[0];
      },
    },
  });
  assert.deepEqual(selections, ["Interrupt background subtask", "Interrupt outcome"]);
  assert.match(notices.at(-1) ?? "", new RegExp(started.details.tasks[0].taskId));
  assert.match(notices.at(-1) ?? "", /interrupted/);
  await manager.shutdown();
});

test("/subtask-steer reports immediate acknowledgement or queued status in the live command UI", async () => {
  const { tools, commandHandlers, manager } = harness({ slowExecutor: true });
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await execute("steer-command-start", {
    tasks: [{ title: "Steer me", instructions: "Wait for steering", acceptanceCriteria: ["Steering is applied"] }],
  }, undefined, undefined, {});
  const notifications: Array<{ message: string; level: string }> = [];
  const selections: string[] = [];
  await commandHandlers.get("subtask-steer")!("", {
    ui: {
      select: async (title: string, options: string[]) => {
        selections.push(title);
        return title === "Steering mode" ? STEER_MODE_DEFER : options[0];
      },
      input: async () => "Change direction now",
      notify: async (message: string, level: string) => notifications.push({ message, level }),
    },
  });
  assert.deepEqual(selections, ["Steer background subtask", "Steering mode"]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.level, "info");
  assert.match(notifications[0]?.message ?? "", new RegExp(started.details.tasks[0].taskId));
  assert.match(notifications[0]?.message ?? "", /latest command: steer (queued|acknowledged)/);
  await manager.shutdown();
});

test("/subtask-steer reports malformed syntax and unknown targets as immediate failures", async () => {
  const { commandHandlers, manager } = harness();
  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    ui: {
      select: async () => undefined,
      notify: async (message: string, level: string) => notifications.push({ message, level }),
    },
  };
  await commandHandlers.get("subtask-steer")!("instruction without ids", ctx);
  assert.equal(notifications.at(-1)?.level, "error");
  assert.match(notifications.at(-1)?.message ?? "", /usage: \/subtask-steer <executionId> <taskId> <instruction>/);

  await commandHandlers.get("subtask-steer")!("exec-missing task-missing change direction", ctx);
  assert.equal(notifications.at(-1)?.level, "error");
  assert.match(notifications.at(-1)?.message ?? "", /\/subtask-steer failed:/);
  assert.match(notifications.at(-1)?.message ?? "", /unknown/i);
  await manager.shutdown();
});

// Issue #309: the no-argument /subtask-steer offers an interrupt-or-defer
// choice after task selection and before instruction entry, forwarding the
// choice through the existing controller.steer interrupt flag.
type SteerCall = { executionId?: string; taskId?: string; instructions: string; instructionId: string; actor: string; interrupt?: boolean };

/** Record every controller steer/interrupt call while preserving the real controller behavior. */
function spyOnControl(manager: ExecutionToolManager): { steers: SteerCall[]; interrupts: unknown[] } {
  const controller = (manager as unknown as { controller: Record<string, (input: any) => Promise<unknown>> }).controller;
  const steers: SteerCall[] = [];
  const interrupts: unknown[] = [];
  const steer = controller.steer!.bind(controller);
  const interrupt = controller.interrupt!.bind(controller);
  controller.steer = async (input: SteerCall) => {
    steers.push({ ...input });
    return steer(input);
  };
  controller.interrupt = async (input: unknown) => {
    interrupts.push(input);
    return interrupt(input);
  };
  return { steers, interrupts };
}

async function startSteerTarget(tools: Array<Record<string, any>>, id: string): Promise<{ executionId: string; taskId: string }> {
  const execute = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await execute(id, {
    tasks: [{ title: "Steer target", instructions: "Wait for steering", acceptanceCriteria: ["Steering is applied"] }],
  }, undefined, undefined, {});
  return { executionId: started.details.executionId, taskId: started.details.tasks[0].taskId };
}

for (const [mode, expected] of [[STEER_MODE_DEFER, false], [STEER_MODE_INTERRUPT, true]] as const) {
  test(`/subtask-steer orders task, mode, then instruction and forwards interrupt: ${expected} (#309)`, async () => {
    const { tools, commandHandlers, manager } = harness({ slowExecutor: true });
    const target = await startSteerTarget(tools, `steer-mode-${expected}`);
    const spy = spyOnControl(manager);
    const prompts: string[] = [];
    const modeOptions: string[][] = [];
    const notifications: Array<{ message: string; level: string }> = [];
    await commandHandlers.get("subtask-steer")!("", {
      ui: {
        select: async (title: string, options: string[]) => {
          prompts.push(`select:${title}`);
          if (title === "Steering mode") {
            modeOptions.push(options);
            return mode;
          }
          return options[0];
        },
        input: async (title: string) => {
          prompts.push(`input:${title}`);
          return "Change direction now";
        },
        notify: async (message: string, level: string) => notifications.push({ message, level }),
      },
    });
    assert.deepEqual(prompts, ["select:Steer background subtask", "select:Steering mode", "input:Steering instruction"]);
    assert.deepEqual(modeOptions, [[STEER_MODE_DEFER, STEER_MODE_INTERRUPT]], "non-interrupting steering is listed first");
    assert.equal(spy.steers.length, 1);
    assert.equal(spy.interrupts.length, 0, "interrupt-or-defer steering never calls the terminal interrupt control");
    const [call] = spy.steers;
    assert.equal(call?.executionId, target.executionId);
    assert.equal(call?.taskId, target.taskId, "the same selected task is steered");
    assert.equal(call?.instructions, "Change direction now");
    assert.equal(call?.actor, "user");
    assert.equal(call?.interrupt, expected, "the chosen mode is forwarded through the existing interrupt flag");
    // The command still reports the controller's own durable status.
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]?.message ?? "", new RegExp(target.taskId));
    assert.match(notifications[0]?.message ?? "", /latest command: steer /);
    const inspect = executionTool(tools, "SubtasksInspect").execute as ExecuteTool;
    const after = (await inspect(`steer-mode-after-${expected}`, target, undefined, undefined, {})).details as any;
    const steerCommands = (after.tasks[0]?.commands ?? []).filter((command: any) => command.action === "steer");
    assert.equal(steerCommands.length, 1);
    assert.equal(steerCommands[0]?.instructionId, call?.instructionId);
    assert.equal(steerCommands[0]?.interrupt === true, expected, "the durable command record carries the chosen mode");
    await manager.shutdown();
  });
}

for (const stage of ["task selection", "mode selection", "instruction entry", "blank instruction"] as const) {
  test(`/subtask-steer cancelled at ${stage} performs no steering or interruption (#309)`, async () => {
    const { tools, commandHandlers, manager } = harness({ slowExecutor: true });
    const target = await startSteerTarget(tools, `steer-cancel-${stage.replace(/\s+/g, "-")}`);
    const inspect = executionTool(tools, "SubtasksInspect").execute as ExecuteTool;
    const before = (await inspect("steer-cancel-before", target, undefined, undefined, {})).details as any;
    const spy = spyOnControl(manager);
    const prompts: string[] = [];
    const notifications: Array<{ message: string; level: string }> = [];
    await commandHandlers.get("subtask-steer")!("", {
      ui: {
        select: async (title: string, options: string[]) => {
          prompts.push(`select:${title}`);
          if (title === "Steer background subtask") return stage === "task selection" ? undefined : options[0];
          return stage === "mode selection" ? undefined : STEER_MODE_INTERRUPT;
        },
        input: async (title: string) => {
          prompts.push(`input:${title}`);
          return stage === "blank instruction" ? "   " : undefined;
        },
        editor: async (title: string) => {
          prompts.push(`editor:${title}`);
          return undefined;
        },
        notify: async (message: string, level: string) => notifications.push({ message, level }),
      },
    });
    const expectedPrompts = {
      "task selection": ["select:Steer background subtask"],
      "mode selection": ["select:Steer background subtask", "select:Steering mode"],
      "instruction entry": ["select:Steer background subtask", "select:Steering mode", "input:Steering instruction", "editor:Steering instruction"],
      "blank instruction": ["select:Steer background subtask", "select:Steering mode", "input:Steering instruction"],
    }[stage];
    assert.deepEqual(prompts, expectedPrompts, "no later prompt opens after a cancellation");
    assert.deepEqual(spy.steers, [], "no steering call");
    assert.deepEqual(spy.interrupts, [], "no interruption call");
    assert.deepEqual(notifications, [], "a cancelled command reports nothing");
    const after = (await inspect("steer-cancel-after", target, undefined, undefined, {})).details as any;
    assert.deepEqual(after.tasks[0]?.commands, before.tasks[0]?.commands, "no command was recorded");
    assert.equal(after.tasks[0]?.state, before.tasks[0]?.state, "the task state is unchanged");
    await manager.shutdown();
  });
}

test("/subtask-steer explicit arguments keep the established request without a mode prompt (#309)", async () => {
  const { tools, commandHandlers, manager } = harness({ slowExecutor: true });
  const target = await startSteerTarget(tools, "steer-explicit");
  const spy = spyOnControl(manager);
  const prompts: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  await commandHandlers.get("subtask-steer")!(`${target.executionId} ${target.taskId} Focus on  the docs`, {
    ui: {
      select: async (title: string) => {
        prompts.push(`select:${title}`);
        return undefined;
      },
      input: async (title: string) => {
        prompts.push(`input:${title}`);
        return undefined;
      },
      notify: async (message: string, level: string) => notifications.push({ message, level }),
    },
  });
  assert.deepEqual(prompts, [], "explicit arguments open no picker, mode, or instruction prompt");
  assert.equal(spy.steers.length, 1);
  assert.equal(spy.interrupts.length, 0);
  const [call] = spy.steers;
  assert.equal(call?.executionId, target.executionId);
  assert.equal(call?.taskId, target.taskId);
  assert.equal(call?.instructions, "Focus on  the docs");
  assert.ok(!Object.prototype.hasOwnProperty.call(call, "interrupt"), "explicit syntax forwards no interrupt flag");
  assert.equal(notifications.at(-1)?.level, "info");
  assert.match(notifications.at(-1)?.message ?? "", /latest command: steer /);
  await manager.shutdown();
});

test("research groups inherit authorized native discovery as durable initial-active tools (#71/#72)", async () => {
  const { tools, manager } = harness({
    researchCapable: true,
    activeTools: [
      "read", "grep", "find", "ls", "WebSearch", "WebFetch", "BrowserExtract", "bash", "write",
      ...executionToolNames,
    ],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await start("discovery-research", {
    kind: "research",
    tasks: [{
      title: "Discover and report",
      instructions: "Enumerate Terraform paths and search their contents",
      acceptanceCriteria: ["Report lists matching paths and content"],
    }],
  }, undefined, undefined, {});

  // The read-only research intersection keeps the authorized native discovery
  // tools, and the durable initial-active subset starts them active so Pi
  // workers need no tool_search activation step before the first discovery
  // call. Write-capable tools stay outside the research role.
  assert.deepEqual(started.details.tasks[0].definition.executorToolCatalog, {
    allowedToolCatalog: ["read", "grep", "find", "ls", "WebSearch", "WebFetch", "BrowserExtract"],
    initialActiveTools: ["read", "grep", "find", "ls"],
  });
  await manager.shutdown();
});

test("authorized codemode starts active in new execute catalogs and is always excluded from research (#978)", async () => {
  const { tools, manager } = harness({
    researchCapable: true,
    activeTools: [
      "read", "grep", "find", "ls", "bash", "codemode", "edit", "write", "WebFetch",
      ...executionToolNames,
    ],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const shared = {
    title: "Run tool",
    instructions: "Do bounded work",
    acceptanceCriteria: ["Work is complete"],
  };
  try {
    // Execute kind, deferred tools ON (the default): the parent-authorized
    // ceiling keeps codemode authorized, and the new capture preloads it.
    const execute = await start("codemode-execute", { tasks: [shared] }, undefined, undefined, {});
    assert.equal(execute.isError, false);
    const executeCatalog = execute.details.tasks[0].definition.executorToolCatalog;
    assert.deepEqual(executeCatalog.allowedToolCatalog, [
      "read", "grep", "find", "ls", "bash", "codemode", "edit", "write", "WebFetch", ...executionToolNames,
    ]);
    assert.deepEqual(executeCatalog.initialActiveTools, [
      "read", "grep", "find", "ls", "bash", "edit", "write", "SubtasksStart", "codemode",
    ]);

    // Research kind, both deferred settings: the read-only intersection strips
    // the tool entirely, even though the parent ceiling (or an explicit user
    // tool list) carries it. No researcher transport or exception.
    const research = await start("codemode-research", { kind: "research", tasks: [shared] }, undefined, undefined, {});
    assert.equal(research.isError, false);
    const researchCatalog = research.details.tasks[0].definition.executorToolCatalog as { allowedToolCatalog: string[]; initialActiveTools: string[] };
    assert.deepEqual(researchCatalog, {
      allowedToolCatalog: ["read", "grep", "find", "ls", "WebFetch"],
      initialActiveTools: ["read", "grep", "find", "ls"],
    });
    for (const forbidden of ["codemode", "bash", "write", "edit"]) {
      assert.equal(researchCatalog.allowedToolCatalog.includes(forbidden), false, forbidden);
      assert.equal(researchCatalog.initialActiveTools.includes(forbidden), false, forbidden);
    }
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("codemode absent from the parent ceiling never enters delegated catalogs (#224)", async () => {
  const { tools, manager } = harness({
    researchCapable: true,
    activeTools: ["read", "grep", "find", "ls", "bash", "WebFetch", ...executionToolNames],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const shared = {
    title: "No transport",
    instructions: "Do bounded work",
    acceptanceCriteria: ["Work is complete"],
  };
  try {
    // The durable ceilings are fixed: an excluded transport is never appended
    // to the allowed catalog or to the derived CLI --tools of any kind.
    const execute = await start("codemode-execute-absent", { tasks: [shared] }, undefined, undefined, {});
    assert.equal(execute.isError, false);
    const executeCatalog = execute.details.tasks[0].definition.executorToolCatalog as { allowedToolCatalog: string[]; initialActiveTools: string[] };
    assert.equal(executeCatalog.allowedToolCatalog.includes("codemode"), false);
    assert.equal(executeCatalog.initialActiveTools.includes("codemode"), false);

    const research = await start("codemode-research-absent", { kind: "research", tasks: [shared] }, undefined, undefined, {});
    assert.equal(research.isError, false);
    const researchCatalog = research.details.tasks[0].definition.executorToolCatalog as { allowedToolCatalog: string[]; initialActiveTools: string[] };
    assert.equal(researchCatalog.allowedToolCatalog.includes("codemode"), false);
    assert.equal(researchCatalog.initialActiveTools.includes("codemode"), false);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("SessionSpawn, SessionHosts, SessionPeers, and SessionSend are excluded from delegated executor catalogs even when active in the parent", async () => {
  const { tools, manager } = harness({
    deferredPiTools: false,
    activeTools: ["read", "bash", "SessionSpawn", "SessionHosts", "SessionPeers", "SessionSend", ...executionToolNames],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  try {
    const result = await start("session-spawn-executor-exclusion", {
      tasks: [{
        title: "Bounded execution",
        instructions: "Do bounded work",
        acceptanceCriteria: ["Work is complete"],
      }],
    }, undefined, undefined, {});
    assert.equal(result.isError, false);
    const catalog = result.details.tasks[0].definition.executorToolCatalog as {
      allowedToolCatalog: string[];
      initialActiveTools: string[];
    };
    assert.equal(catalog.allowedToolCatalog.includes("SessionSpawn"), false);
    assert.equal(catalog.initialActiveTools.includes("SessionSpawn"), false);
    assert.equal(catalog.allowedToolCatalog.includes("SessionHosts"), false);
    assert.equal(catalog.initialActiveTools.includes("SessionHosts"), false);
    // #1020: peer messaging is permanently reserved for top-level sessions.
    for (const name of ["SessionPeers", "SessionSend"]) {
      assert.equal(catalog.allowedToolCatalog.includes(name), false, name);
      assert.equal(catalog.initialActiveTools.includes(name), false, name);
    }
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("deferred-off execute catalogs run authorized codemode full-active through the ordinary contract (#224)", async () => {
  // Deferred tools OFF: the pre-existing full-active contract is unchanged —
  // the parent-authorized execute catalog starts with codemode active, with
  // no special exception for or against the tool.
  const { tools, manager } = harness({
    deferredPiTools: false,
    activeTools: ["read", "bash", "codemode", ...executionToolNames],
  });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  try {
    const started = await start("codemode-full-active", {
      tasks: [{
        title: "Full active tool",
        instructions: "Do bounded work",
        acceptanceCriteria: ["Work is complete"],
      }],
    }, undefined, undefined, {});
    assert.equal(started.isError, false);
    const catalog = started.details.tasks[0].definition.executorToolCatalog;
    assert.deepEqual(catalog.initialActiveTools, catalog.allowedToolCatalog);
    assert.equal(catalog.allowedToolCatalog.includes("codemode"), true);
    assert.equal(catalog.initialActiveTools.includes("codemode"), true);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("codemode initial visibility follows the durable ceilings; native catalog smuggling stays fail-closed (#224)", async () => {
  // The parent ceiling stays authoritative at the SubtasksStart surface: a
  // caller-supplied task catalog is rejected at request normalization —
  // neither GitRead (#73) nor codemode (#224) nor any other name can be
  // appended or reshaped through a native request.
  const { tools, manager } = harness({ activeTools: ["read", "codemode", ...executionToolNames] });
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  try {
    const smuggled = await start("codemode-smuggled-catalog", {
      tasks: [{
        title: "Rejected",
        instructions: "Do bounded work",
        acceptanceCriteria: ["No worker starts"],
        executorToolCatalog: { allowedToolCatalog: ["read", "codemode"], initialActiveTools: ["read", "codemode"] },
      }],
    }, undefined, undefined, {});
    assert.equal(smuggled.isError, true);
    assert.match(smuggled.content[0].text, /unsupported tasks\[0\] key executorToolCatalog/);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }

  // Inside the catalog contract the subset invariant still gates internal
  // callers: an explicitly named initial set survives untouched, and naming
  // an unadmitted transport (or GitRead) fails closed instead of widening.
  assert.deepEqual(
    createExecutorToolCatalog(["read", "codemode"], ["read"]),
    { allowedToolCatalog: ["read", "codemode"], initialActiveTools: ["read"] },
  );
  assert.throws(
    () => createExecutorToolCatalog(["read"], ["read", "codemode"]),
    /initial active tools must be a subset of the allowed tool catalog/,
  );
});

/**
 * Research role-intersection tests against codemode and MCP transports. The
 * parent ceilings use native/existing role baseline fixtures: authorized
 * names only, with fabrication limited to the MCP name shape
 * (mcp__<server>__<tool>) that a parent session could carry. These are
 * role-policy checks on the durable catalog capture — no MCP connection or
 * SDK fixture is involved, and no source policy is being added.
 */
const transportTools = [
  "codemode",
  "mcp__fixture__read",
  "mcp__fixture__write",
] as const;

function transportParentTools(): string[] {
  return ["read", "grep", "find", "ls", "GitRead", ...transportTools, ...executionToolNames];
}

const transportExcludedResearchCatalog: ExecutorToolCatalog = {
  allowedToolCatalog: ["read", "grep", "find", "ls", "GitRead"],
  initialActiveTools: ["read", "grep", "find", "ls", "GitRead"],
};

async function startTransportFixtureTask(
  tools: Array<Record<string, any>>,
  toolCallId: string,
  kind: "execute" | "research",
): Promise<Record<string, any>> {
  const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
  const started = await start(toolCallId, {
    ...(kind === "research" ? { kind } : {}),
    tasks: [{ title: "Run bounded work", instructions: "Do bounded work", acceptanceCriteria: ["Work is complete"] }],
  }, undefined, undefined, {});
  assert.equal(started.isError, false);
  return started;
}

test("default research catalogs omit codemode and every parent-authorized MCP tool for both deferred settings", async () => {
  // The research role policy is a whitelist: codemode (#224) and all
  // MCP-transported names are excluded by absence in both deferred settings,
  // with no read-only transport exception.
  for (const deferredPiTools of [undefined, false]) {
    const { tools, manager } = harness({
      slowExecutor: true,
      researchCapable: true,
      activeTools: transportParentTools(),
      deferredPiTools,
    });
    const started = await startTransportFixtureTask(tools, `research-transport-exclusion-${deferredPiTools === undefined ? "default-on" : "off"}`, "research");
    try {
      const catalog = started.details.tasks[0].definition.executorToolCatalog;
      assert.deepEqual(catalog, transportExcludedResearchCatalog, `deferred ${deferredPiTools === undefined ? "default-on" : "off"}`);
      for (const name of transportTools) {
        assert.equal(catalog.allowedToolCatalog.includes(name), false, `allowed/${name}`);
        assert.equal(catalog.initialActiveTools.includes(name), false, `initial/${name}`);
      }
    } finally {
      await manager.shutdown();
      await manager.detach();
    }
  }
});

test("execute ceilings keep the same parent-authorized native tools and follow the ordinary deferred toggle", async () => {
  for (const deferredPiTools of [undefined, false]) {
    const { tools, manager } = harness({
      slowExecutor: true,
      researchCapable: true,
      activeTools: transportParentTools(),
      deferredPiTools,
    });
    const started = await startTransportFixtureTask(tools, `execute-transport-toggle-${deferredPiTools === undefined ? "default-on" : "off"}`, "execute");
    try {
      // Ordinary pass-through: the parent-authorized native names stay in the
      // durable ceiling (GitRead stays execute-excluded per #73); the freshly
      // captured subset preloads authorized codemode through the shared
      // baseline order (#724), while the MCP names keep following the
      // existing toggle.
      const catalog = started.details.tasks[0].definition.executorToolCatalog;
      assert.deepEqual(catalog.allowedToolCatalog, [
        "read", "grep", "find", "ls", ...transportTools, ...executionToolNames,
      ]);
      if (deferredPiTools === undefined) {
        assert.deepEqual(catalog.initialActiveTools, ["read", "grep", "find", "ls", "SubtasksStart", "codemode"]);
      } else {
        assert.deepEqual(catalog.initialActiveTools, catalog.allowedToolCatalog);
      }
    } finally {
      await manager.shutdown();
      await manager.detach();
    }
  }
});

test("late parent MCP authorization never widens a captured research catalog or later research dispatches", async () => {
  const parentTools = transportParentTools();
  const { tools, manager } = harness({
    slowExecutor: true,
    researchCapable: true,
    liveParentTools: parentTools,
  });
  const addTool = executionTool(tools, "SubtasksAdd").execute as ExecuteTool;
  try {
    const first = await startTransportFixtureTask(tools, "late-mcp-first", "research");
    const firstTask = first.details.tasks[0];
    assert.deepEqual(firstTask.definition.executorToolCatalog, transportExcludedResearchCatalog);

    // The parent session later gains a new MCP tool. The capture of the
    // earlier task is durable: its recorded catalog stays exactly the same.
    parentTools.push("mcp__fixture__late");
    assert.deepEqual(firstTask.definition.executorToolCatalog, transportExcludedResearchCatalog);

    // A subsequent dispatch inside the same research group is captured from
    // the later snapshot and is likewise denied the new transport tool.
    const added = await addTool("late-mcp-add", {
      executionId: first.details.executionId,
      tasks: [{ title: "Added research", instructions: "Do bounded work", acceptanceCriteria: ["Work is complete"] }],
    }, undefined, undefined, {});
    assert.equal(added.isError, false);
    assert.equal(added.details.addedTaskIds.length, 1);
    const addedTask = added.details.tasks.find((task: { taskId: string }) => task.taskId === added.details.addedTaskIds[0]);
    assert.deepEqual(addedTask.definition.executorToolCatalog, transportExcludedResearchCatalog);

    // A new research group started after the parent change is subject to the
    // same role policy: still no codemode and no MCP transport of any name.
    const second = await startTransportFixtureTask(tools, "late-mcp-second", "research");
    assert.deepEqual(second.details.tasks[0].definition.executorToolCatalog, transportExcludedResearchCatalog);
    for (const catalog of [
      addedTask.definition.executorToolCatalog,
      second.details.tasks[0].definition.executorToolCatalog,
    ] as Array<Record<string, any>>) {
      for (const name of [...transportTools, "mcp__fixture__late"]) {
        assert.equal(catalog.allowedToolCatalog.includes(name), false, `allowed/${name}`);
        assert.equal(catalog.initialActiveTools.includes(name), false, `initial/${name}`);
      }
    }
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

function renderWidget(content: unknown, width = 240): string[] {
  assert.equal(typeof content, "function");
  const component = (content as () => { render(width: number): string[] })();
  return component.render(width);
}

async function waitUntil<T>(condition: () => Promise<T | undefined | false>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value !== undefined && value !== false) return value;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`condition was not satisfied within ${timeoutMs}ms`);
}

test("#421 delegated catalogs capture the parent's live registry authority once; later primary mode and registry changes never mutate them", async () => {
  // A resumed parent whose restored loadout declared only `read`: every other
  // registered tool is inactive, yet it is live top-level authority.
  const registry = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell", "ApplyPatch", "WebSearch", "WebFetch", ...executionToolNames]
    .map((name) => ({ name, description: `${name} tool.` }));
  const active = ["read"];
  const parentHost = {
    registerTool(definition: { name: string }) {
      const index = registry.findIndex((entry) => entry.name === definition.name);
      if (index >= 0) registry.splice(index, 1, definition as { name: string; description: string });
      else registry.push(definition as { name: string; description: string });
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...registry],
    setActiveTools(names: string[]) { active.splice(0, active.length, ...names); },
  };
  let mode: OperatingMode = "execute";
  const deferred = new DeferredToolManager(parentHost, () => mode);
  deferred.register();
  assert.equal(deferred.sessionStart({}), true);
  const { tools, manager } = harness({
    slowExecutor: true,
    researchCapable: true,
    authorizedTools: () => deferred.authorizedToolNames(),
    // The same live parent host supplies the active snapshot.
    liveParentTools: active,
  });
  try {
    const execute = await startTransportFixtureTask(tools, "live-authority-execute", "execute");
    const research = await startTransportFixtureTask(tools, "live-authority-research", "research");
    const executeCatalog = structuredClone(execute.details.tasks[0].definition.executorToolCatalog);
    const researchCatalog = structuredClone(research.details.tasks[0].definition.executorToolCatalog);
    // Fresh registry-derived parent authority, not the restored loadout.
    for (const name of ["bash", "write", "ApplyPatch", "WebSearch", "WebFetch"]) {
      assert.ok(executeCatalog.allowedToolCatalog.includes(name), `execute ceiling carries ${name}`);
    }
    assert.deepEqual([...researchCatalog.allowedToolCatalog].sort(), ["WebFetch", "WebSearch", "find", "grep", "ls", "read"]);
    // An authorized powershell (no native-builtin provenance here) keeps
    // historical shell parity with bash in the new worker's initial subset.
    assert.ok(executeCatalog.allowedToolCatalog.includes("powershell"));
    assert.ok(executeCatalog.initialActiveTools.includes("powershell"));
    assert.ok(executeCatalog.initialActiveTools.includes("bash"));
    assert.ok(executeCatalog.initialActiveTools.includes("write"));

    // The primary switches to Plan/research, a new tool registers, and an
    // existing one is withdrawn: the parent's live authority changes...
    mode = "plan-research";
    parentHost.registerTool({ name: "late_registered", description: "Late tool." } as { name: string });
    parentHost.registerTool({ name: "WebSearch", description: "Withdrawn.", exposure: "hidden" } as { name: string });
    deferred.reapply();
    assert.ok(deferred.authorizedToolNames()?.includes("late_registered"));
    assert.equal(deferred.authorizedToolNames()?.includes("WebSearch"), false);
    // ...but already-captured worker ceilings are durable and unchanged.
    assert.deepEqual(execute.details.tasks[0].definition.executorToolCatalog, executeCatalog);
    assert.deepEqual(research.details.tasks[0].definition.executorToolCatalog, researchCatalog);
  } finally {
    await manager.shutdown();
    await manager.detach();
  }
});

test("executor denials filter new execute/in-place admissions from the pre-role-deny base, never research, never captured tasks (#434)", { timeout: 90_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-exec-deny-"));
  // Deterministic executor hold for this admission-only fixture: the fake
  // children stay alive through every admission below and exit on their own
  // once the gate is released, so teardown settles them instead of aborting a
  // runtime that may still be mid-launch (which otherwise waits out the
  // default executor deadline).
  const executorGate = join(cwd, "executor-gate");
  const parentTools = ["read", "bash", "edit", "write", "ApplyPatch", "WebSearch", "GitRead", "codemode"];
  let manager: ExecutionToolManager | undefined;
  let bodyError: unknown;
  try {
    await writeFile(executorGate, "");
    // topLevelDeny must NOT cascade: bash is denied only for the primary and
    // stays in the new executor's genuine authoritative base.
    const { tools, config, commandHandlers, manager: admittedManager } = harness({
      cwd,
      executorGatePath: executorGate,
      researchCapable: true,
      activeTools: [...parentTools],
      authorizedTools: () => [...parentTools],
      toolsDeny: { topLevelDeny: ["bash", "WebSearch"], executorDeny: ["WebSearch", "edit", "codemode"] },
    });
    manager = admittedManager;
    const start = executionTool(tools, "SubtasksStart").execute as ExecuteTool;
    const add = executionTool(tools, "SubtasksAdd").execute as ExecuteTool;
    const task = (titleValue: string) => ({
      title: titleValue,
      instructions: "Do bounded work",
      acceptanceCriteria: ["Work is complete"],
    });

    const execute = await start("deny-execute", { tasks: [task("Execute work")] }, undefined, undefined, {});
    assert.equal(execute.isError, false, JSON.stringify(execute));
    const executeCatalog = execute.details.tasks[0].definition.executorToolCatalog as {
      allowedToolCatalog: string[];
      initialActiveTools: string[];
    };
    assert.ok(executeCatalog.allowedToolCatalog.includes("bash"), "a top-level-only denial does not cascade into the executor ceiling");
    assert.ok(executeCatalog.allowedToolCatalog.includes("read"));
    assert.equal(executeCatalog.allowedToolCatalog.includes("WebSearch"), false, "executor-denied WebSearch is omitted");
    assert.equal(executeCatalog.allowedToolCatalog.includes("edit"), false, "executor-denied edit is omitted");
    assert.deepEqual(executeCatalog, {
      allowedToolCatalog: ["read", "bash", "write", "ApplyPatch"],
      initialActiveTools: ["read", "bash", "write", "ApplyPatch"],
    });

    const research = await start("deny-research", {
      kind: "research",
      tasks: [task("Research work")],
    }, undefined, undefined, {});
    assert.equal(research.isError, false, JSON.stringify(research));
    const researchCatalog = research.details.tasks[0].definition.executorToolCatalog as {
      allowedToolCatalog: string[];
    };
    assert.ok(researchCatalog.allowedToolCatalog.includes("WebSearch"), "executor denials never filter research tasks");

    const inplace = await admittedManager.startScheduled(task("In-place work"), "inplace", cwd, { scheduledTaskId: "sched-inplace" });
    const inplaceCatalog = inplace.tasks[0]!.definition.executorToolCatalog as {
      allowedToolCatalog: string[];
      initialActiveTools: string[];
    };
    assert.ok(inplaceCatalog.allowedToolCatalog.includes("bash"));
    assert.equal(inplaceCatalog.allowedToolCatalog.includes("WebSearch"), false);
    assert.equal(inplaceCatalog.allowedToolCatalog.includes("edit"), false);
    assert.equal(inplaceCatalog.allowedToolCatalog.includes("codemode"), false, "the scoped denial wins over the preload in in-place work");
    assert.equal(inplaceCatalog.initialActiveTools.includes("codemode"), false);

    // A new task added to an already-admitted execute group is itself a new
    // admission and takes the executor deny list; the existing task's captured
    // catalog is untouched.
    const added = await add("deny-add", {
      executionId: execute.details.executionId,
      tasks: [task("Added work")],
    }, undefined, undefined, {});
    assert.equal(added.isError, false, JSON.stringify(added));
    const addedCatalog = added.details.tasks[1].definition.executorToolCatalog as {
      allowedToolCatalog: string[];
    };
    assert.equal(addedCatalog.allowedToolCatalog.includes("WebSearch"), false);
    assert.deepEqual(added.details.tasks[0].definition.executorToolCatalog, executeCatalog, "the already-admitted task keeps its captured catalog");

    // Scheduled dispatch goes through the same public admission boundary.
    const scheduled = await admittedManager.startScheduled(task("Scheduled work"), "execute", cwd, { scheduledTaskId: "sched-execute" });
    const scheduledCatalog = scheduled.tasks[0]!.definition.executorToolCatalog as {
      allowedToolCatalog: string[];
    };
    assert.equal(scheduledCatalog.allowedToolCatalog.includes("WebSearch"), false);

    // Human /subtask-add shares the boundary.
    const humanHandler = commandHandlers.get("subtask-add");
    assert.ok(humanHandler);
    await humanHandler!("Plain human task", { cwd, scopedModels: [], ui: { notify() {} } });
    const humanInspection = admittedManager.associations();
    assert.ok((humanInspection.groupRoots ?? []).length >= 1);

    // Applying a changed executor selection never rewrites an admitted task.
    config.tools = { topLevelDeny: [], executorDeny: [] };
    const reopened = await add("deny-add-after-change", {
      executionId: execute.details.executionId,
      tasks: [task("After change")],
    }, undefined, undefined, {});
    const reopenedCatalog = (reopened.details.tasks[2] ?? reopened.details.tasks[1]).definition.executorToolCatalog as {
      allowedToolCatalog: string[];
      initialActiveTools: string[];
    };
    assert.ok(reopenedCatalog.allowedToolCatalog.includes("WebSearch"), "a cleared executor deny list reaches the next NEW admission");
    assert.ok(reopenedCatalog.allowedToolCatalog.includes("codemode"));
    assert.ok(reopenedCatalog.initialActiveTools.includes("codemode"), "clearing the scoped denial restores the default only on new admission");
    assert.deepEqual(added.details.tasks[0].definition.executorToolCatalog, executeCatalog, "the earlier admitted task keeps its captured catalog after the change");
  } catch (error) {
    bodyError = error;
    throw error;
  } finally {
    // On both success and assertion/setup failure, release every held executor
    // and let the lifecycle runtimes drain before shutdown. Teardown then never
    // aborts a runtime that is still inside its launch handshake — the state
    // that would otherwise wait out the default executor deadline. The drain is
    // bounded so a stuck child cannot hang the test; a timeout is reported on
    // the success path instead of silently proceeding, and it never masks a
    // body error.
    await rm(executorGate, { force: true }).catch(() => undefined);
    const ownedManager = manager;
    const drained = ownedManager
      ? await waitUntil(async () => controllerRuntimes(ownedManager).size === 0, 30_000).then(() => true, () => false)
      : true;
    try {
      await ownedManager?.shutdown();
      await ownedManager?.detach();
      await rm(cwd, { recursive: true, force: true });
    } catch (error) {
      // Surface a teardown failure only when the body itself passed; never
      // mask the original assertion or setup error.
      if (bodyError === undefined) throw error;
    }
    if (bodyError === undefined && !drained) {
      throw new Error("executor runtimes did not drain within 30s before shutdown; teardown may abort a still-launching runtime and wait out the executor deadline");
    }
  }
});
