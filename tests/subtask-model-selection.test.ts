/**
 * #673: choosing a subtask's model, compared between native Pi and the shared
 * boundary Claude Code and Codex call.
 *
 * Verified in process against the real manager, handler, controller, worker
 * pool, and dispatch. Only the per-kind lifecycle runner is replaced, so no
 * worktree, process, or provider is touched; a launch records which worker the
 * controller gave the task. A real failover is covered in
 * background-controller-watch-widget.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import type { BackgroundExecutionController, BackgroundExecutionGroup, BackgroundTaskRecord } from "../src/execution/background-controller";
import type { ExecutorPoolLease } from "../src/execution/executor-pool";
import { requestedModelStatus } from "../src/execution/model-selection";
import { formatExecutionEvent } from "../src/execution/subtask-notifications";
import { renderSubtaskResultCollapsed } from "../src/execution/subtask-result-collapsed";
import { renderSubtaskResultExpanded } from "../src/execution/subtask-result-expanded";
import { transitionTaskState, type BackgroundTaskState } from "../src/execution/task-state";
import { ExecutionToolManager, sharedManagedToolDescriptor, type ManagedToolAdmittedCall } from "../src/execution/tool";
import { EXECUTION_TOOL_NAMES } from "../src/execution/tool-names";
import { replaceConfig } from "../src/settings/persistence";
import { createState } from "../src/state";
import { toolCallFingerprint } from "../src/tool-call-fingerprint";
import { waitFor } from "./helpers/background-controller-fixtures";
import { EMPTY_ASSOCIATIONS, SUBTASK_TOOL_NAMES, queuedTask } from "./managed-tool-fixtures";

type Caller = "pi" | "native";
const CALLERS: readonly Caller[] = ["pi", "native"];

/** Execute: opus (1), qwen (2), runner (1). Research: qwen only. */
function settings(overrides: { on?: boolean; maxWorkers?: number; execute?: string[] } = {}): ReviewGateConfig {
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      runner: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", ""] } },
    },
    execution: {
      workerResources: {
        "pi-b3B1cw": { selection: { source: "pi", model: "vendor/opus" }, maxConcurrent: 1 },
        "pi-cXdlbg": { selection: { source: "pi", model: "vendor/qwen" }, maxConcurrent: 2 },
        "external-runner": { selection: { source: "external", id: "runner" }, maxConcurrent: 1 },
      },
      routes: {
        execute: (overrides.execute ?? ["pi-b3B1cw", "pi-cXdlbg", "external-runner"]).map((resourceId) => ({ resourceId })),
        research: [{ resourceId: "pi-cXdlbg" }],
      },
      ...(overrides.on === undefined ? {} : { subtaskModelSelection: overrides.on }),
    },
  });
  // Set after normalization: 0 (a paused queue) is a test-only value.
  config.execution!.maxWorkers = overrides.maxWorkers ?? 8;
  return config;
}

const task = (title: string, model?: string) => ({ ...queuedTask(title), ...(model === undefined ? {} : { model }) });

interface Harness {
  controller: BackgroundExecutionController;
  launches: Array<{ taskId: string; title: string; worker: string }>;
  notifications: string[];
  /** Runs before each durable save. */
  onSave: { hook?: () => Promise<void> };
  /** A promise to hold a save with; released by the test, or at the end if an assertion failed. */
  hold(): { held: Promise<void>; release: () => void };
  /** One tool call with `next` as the saved settings: a Pi save first, or the native call's own read. */
  call(action: "start" | "add" | "models" | "inspect" | "interrupt" | "continue", params: unknown, next?: ReviewGateConfig): Promise<Record<string, any>>;
  settle(title: string, state?: BackgroundTaskState): void;
  record(title: string): BackgroundTaskRecord;
  group(): BackgroundExecutionGroup;
  counts(): { groups: number; tasks: number; roots: number; running: number[]; workers: number };
}

async function harness(caller: Caller, run: (h: Harness) => Promise<void>, live = settings()): Promise<void> {
  const sourceRoot = await mkdtemp(join(tmpdir(), "pi-review-model-selection-"));
  const tools = new Map<string, Record<string, any>>();
  const allowed = ["read", "bash", ...SUBTASK_TOOL_NAMES];
  const pending = new Map<string, { task: BackgroundTaskRecord; resolve: () => void }>();
  const launches: Harness["launches"] = [];
  const notifications: string[] = [];
  const onSave: Harness["onSave"] = {};
  const releases: Array<() => void> = [];
  const input = {
    pi: {
      registerTool(tool: Record<string, any>) { tools.set(tool.name, tool); },
      registerCommand() {},
      setToolActive() {},
      getActiveTools: () => [...allowed],
    },
    config: live,
    state: createState(),
    cwd: () => sourceRoot,
    notify: (message: string) => { notifications.push(message); },
    liveToolCallAllowed: (name: string) => allowed.includes(name),
    faults: { save: async () => { await onSave.hook?.(); } },
    lifecycleRunner: (_group: BackgroundExecutionGroup, launched: BackgroundTaskRecord, _abort: AbortController, lease: ExecutorPoolLease) => {
      const { selection } = lease.entry;
      launches.push({ taskId: launched.taskId, title: launched.definition.title, worker: selection.source === "pi" ? selection.model : selection.id });
      transitionTaskState(launched, "running");
      launched.pendingContinuation = undefined;
      return new Promise<void>((resolve) => { pending.set(launched.definition.title, { task: launched, resolve }); });
    },
  };
  const manager = new ExecutionToolManager(input as unknown as ConstructorParameters<typeof ExecutionToolManager>[0]);
  const controller = (manager as unknown as { controller: BackgroundExecutionController }).controller;
  const groups = (controller as unknown as { groups: Map<string, BackgroundExecutionGroup> }).groups;
  const roots = new Set<string>();
  const collect = () => { for (const root of manager.associations().groupRoots ?? []) roots.add(root); };
  await manager.restoreAssociations(EMPTY_ASSOCIATIONS);
  manager.sync();
  let calls = 0;
  try {
    await run({
      controller,
      launches,
      notifications,
      onSave,
      hold: () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        releases.push(release);
        return { held, release };
      },
      call: async (action, params, next) => {
        const id = `${action}-${calls += 1}`;
        try {
          if (caller === "pi") {
            if (next) {
              // What a /review-settings save does in a Pi session.
              replaceConfig(live, structuredClone(next));
              controller.refreshPool();
            }
            return await tools.get(EXECUTION_TOOL_NAMES[action])!.execute(id, params);
          }
          const read = { config: next ?? structuredClone(live), authorizedTools: ["read", "bash"] };
          const admitted: ManagedToolAdmittedCall = {
            params: structuredClone(params),
            startCallFingerprint: toolCallFingerprint(EXECUTION_TOOL_NAMES[action], params),
            ...(action === "start" ? { startSettings: read } : action === "add" ? { addSettings: read } : action === "models" ? { modelsSettings: read } : {}),
          };
          return await manager.sharedManagedTool(action, { resolveCall: () => admitted }).invoke({ toolCallId: id });
        } finally {
          collect();
        }
      },
      settle: (title, state = "landed") => {
        const entry = pending.get(title);
        assert.ok(entry, `${title} is not running`);
        pending.delete(title);
        transitionTaskState(entry.task, state);
        entry.resolve();
      },
      record: (title) => {
        const found = [...groups.values()].flatMap((group) => group.tasks).find((candidate) => candidate.definition.title === title);
        assert.ok(found, `${title} not found`);
        return found;
      },
      group: () => [...groups.values()][0]!,
      counts: () => {
        const inventory = controller.modelInventory();
        return {
          groups: groups.size,
          tasks: [...groups.values()].reduce((sum, group) => sum + group.tasks.length, 0),
          roots: (manager.associations().groupRoots ?? []).length,
          running: inventory.roles[0]!.models.map((choice) => choice.running),
          workers: inventory.activeWorkers,
        };
      },
    });
  } finally {
    onSave.hook = undefined;
    for (const release of releases) release();
    collect();
    for (const entry of pending.values()) entry.resolve();
    await manager.shutdown();
    await manager.detach();
    for (const root of roots) await rm(root, { recursive: true, force: true });
    await rm(sourceRoot, { recursive: true, force: true });
  }
}

const text = (result: Record<string, any>) => result.content[0].text as string;
const settleTurns = () => new Promise((resolve) => setTimeout(resolve, 50));
const THEME = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
const rendered = (component: unknown) => (component as { render(width: number): string[] }).render(400).join("\n");

/** Runs the same scenario for both callers and requires identical observations. */
async function bothCallers(scenario: (h: Harness, caller: Caller) => Promise<unknown>, live?: () => ReviewGateConfig): Promise<void> {
  const observed: unknown[] = [];
  for (const caller of CALLERS) await harness(caller, async (h) => { observed.push(await scenario(h, caller)); }, live?.());
  assert.deepEqual(observed[1], observed[0], "Pi and native callers behave the same");
}

test("the tool, the field, and their wording never depend on the setting", () => {
  const start = sharedManagedToolDescriptor("start").parameters as any;
  const add = sharedManagedToolDescriptor("add").parameters as any;
  assert.equal(start.properties.tasks.items.properties.model.type, "string");
  assert.deepEqual(add.properties.tasks.items.properties.model, start.properties.tasks.items.properties.model);
  assert.ok(!start.properties.tasks.items.required.includes("model"));
  const models = sharedManagedToolDescriptor("models");
  assert.deepEqual(models.parameters, { type: "object", additionalProperties: false, properties: {} });
  for (const wording of [models.description, start.properties.tasks.items.properties.model.description]) assert.match(wording, /turned off/);
});

test("off by default: SubtasksModels says so, naming a model is refused, and calls without one are unchanged", async () => {
  await bothCallers(async (h) => {
    const listed = await h.call("models", {});
    assert.equal(listed.isError, false);
    assert.match(text(listed), /model selection is off.*Omit model/);
    assert.deepEqual(listed.details, { action: "models", enabled: false }, "the choices are not disclosed");

    const refused = await h.call("start", { tasks: [task("plain"), task("chosen", "vendor/qwen")] });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /^SubtasksStart refused: Subtask model selection is off.*Nothing was started or queued\.$/);
    assert.deepEqual(h.counts(), { groups: 0, tasks: 0, roots: 0, running: [0, 0, 0], workers: 0 });

    const started = await h.call("start", { tasks: [task("first"), task("second")] });
    assert.equal(started.isError, false, text(started));
    const refusedAdd = await h.call("add", { executionId: started.details.executionId, tasks: [task("late", "vendor/opus")] });
    assert.equal(refusedAdd.isError, true);
    assert.match(text(refusedAdd), /^SubtasksAdd refused: Subtask model selection is off/);
    await waitFor(() => h.launches.length === 2);
    assert.deepEqual(h.launches.map(({ title, worker }) => [title, worker]), [["first", "vendor/opus"], ["second", "vendor/qwen"]], "priority order");
    assert.equal("requestedModel" in h.record("first"), false);
    assert.doesNotMatch(text(started), /model: requested/);
    return h.counts();
  });
});

test("a settings change applies to the next call in an open conversation, starting with SubtasksModels", async () => {
  await bothCallers(async (h) => {
    const listed = await h.call("models", {}, settings({ on: true, maxWorkers: 3 }));
    assert.deepEqual(listed.details, {
      action: "models",
      enabled: true,
      configuredWorkerLimit: 3,
      activeWorkers: 0,
      roles: [
        { kind: "execute", models: [
          { model: "vendor/opus", maxConcurrent: 1, running: 0 },
          { model: "vendor/qwen", maxConcurrent: 2, running: 0 },
          { model: "runner", maxConcurrent: 1, running: 0 },
        ] },
        { kind: "research", models: [{ model: "vendor/qwen", maxConcurrent: 2, running: 0 }] },
      ],
    });
    assert.match(text(listed), /execute and inplace: vendor\/opus \(0 of 1 running\), vendor\/qwen \(0 of 2 running\), runner \(0 of 1 running\)/);
    assert.match(text(listed), /research: vendor\/qwen \(0 of 2 running\)/);
    assert.match(text(listed), /Session workers: 0 of 3 running/);
    for (const internalId of ["pi-b3B1cw", "pi-cXdlbg", "external-runner"]) assert.ok(!JSON.stringify(listed).includes(internalId));
    assert.match(rendered(renderSubtaskResultCollapsed(listed, {}, THEME, { args: {} })), /SubtasksModels · current choices[\s\S]*vendor\/opus \(0 of 1 running\)/);
    assert.match(rendered(renderSubtaskResultExpanded(listed, { expanded: true }, THEME, { args: {} })), /SubtasksModels[\s\S]*Session workers: 0 of 3 running/);

    const started = await h.call("start", { tasks: [task("chosen", "runner")] });
    assert.equal(started.isError, false, text(started));
    assert.match(text(await h.call("models", {})), /runner \(1 of 1 running\).*\n.*\nSession workers: 1 of 3 running/);

    const off = await h.call("add", { executionId: started.details.executionId, tasks: [task("late", "vendor/opus")] }, settings({ on: false }));
    assert.match(text(off), /model selection is off/);
    return h.counts();
  });
});

test("each task starts on its chosen model; tasks without one keep the priority order, for Start and Add", async () => {
  await bothCallers(async (h) => {
    const started = await h.call("start", { tasks: [task("low", "runner"), task("default"), task("mid", "vendor/qwen")] });
    assert.equal(started.isError, false, text(started));
    await waitFor(() => h.launches.length === 3);
    const added = await h.call("add", { executionId: started.details.executionId, tasks: [task("added", "vendor/qwen")] });
    assert.equal(added.isError, false, text(added));
    const workers = Object.fromEntries(h.launches.map(({ title, worker }) => [title, worker]));
    assert.deepEqual(workers, { low: "runner", mid: "vendor/qwen", default: "vendor/opus", added: "vendor/qwen" });
    assert.match(text(started), /low · .*\n {2}model: requested runner\n/);
    assert.doesNotMatch(text(started), /now running on/);
    assert.equal(h.record("low").requestedModel, "runner");
    assert.equal("requestedModel" in h.record("default"), false);
    assert.equal(JSON.stringify(h.record("low").definition).includes("runner"), false, "the worker's own task text is unchanged");
    assert.match(rendered(renderSubtaskResultExpanded(started, { expanded: true }, THEME, { args: {} })), /Model: requested runner/);
    assert.match(rendered(renderSubtaskResultCollapsed(started, {}, THEME, { args: {} })), /model: requested runner/);
    return { workers, counts: h.counts() };
  }, () => settings({ on: true }));
});

test("research tasks choose only from the research list", async () => {
  await bothCallers(async (h) => {
    const refused = await h.call("start", { kind: "research", tasks: [task("find", "vendor/opus")] });
    assert.match(text(refused), /"vendor\/opus" is not a model the current settings offer for research tasks\. Nothing was started or queued\. Current research models: vendor\/qwen \(0 of 2 running\)\./);
    const started = await h.call("start", { kind: "research", tasks: [task("find", "vendor/qwen")] });
    assert.equal(started.isError, false, text(started));
    return h.launches.map(({ worker }) => worker);
  }, () => settings({ on: true }));
});

test("one choice that cannot start refuses the whole call, which starts and queues nothing, for Start and Add", async () => {
  const cases: Array<{ label: string; tasks: unknown[]; maxWorkers?: number; expected: RegExp }> = [
    { label: "unknown name", tasks: [task("ok", "vendor/qwen"), task("bad", "vendor/nope")],
      expected: /"vendor\/nope" is not a model the current settings offer for execute tasks\. Nothing was started or queued\. Current execute models: vendor\/opus \(1 of 1 running\), vendor\/qwen \(0 of 2 running\), runner \(0 of 1 running\)\./ },
    { label: "internal ID", tasks: [task("bad", "pi-cXdlbg")], expected: /"pi-cXdlbg" is not a model/ },
    { label: "different case", tasks: [task("bad", "Vendor/Qwen")], expected: /"Vendor\/Qwen" is not a model/ },
    { label: "full model", tasks: [task("plain"), task("ok", "runner"), task("full", "vendor/opus")],
      expected: /The model is at capacity: this call names vendor\/opus for 1 task, and it has no room for it\. Nothing was started or queued\..*omit model to follow the priority order and queue/ },
    { label: "too many for one model", tasks: [task("a", "vendor/qwen"), task("b", "vendor/qwen"), task("c", "vendor/qwen")],
      expected: /The model is at capacity: this call names vendor\/qwen for 3 tasks, and it has no room for them\..*vendor\/qwen \(0 of 2 running\)/ },
    { label: "session limit", maxWorkers: 1, tasks: [task("plain"), task("ok", "vendor/qwen")],
      expected: /The session worker limit is full: this call names a model for 1 task, and there is no room for it\..*Session workers: 1 of 1 running\. Choosing a model and queueing are mutually exclusive: only a task without model can queue/ },
    { label: "partial session room", maxWorkers: 2, tasks: [task("a", "vendor/qwen"), task("b", "runner")],
      expected: /The session worker limit is full: this call names a model for 2 tasks, and there is no room for them/ },
  ];
  for (const { label, tasks, maxWorkers, expected } of cases) {
    await bothCallers(async (h, caller) => {
      // One running worker fills opus.
      const started = await h.call("start", { tasks: [task("occupant")] });
      await waitFor(() => h.launches.length === 1);
      const before = h.counts();
      const refusals: string[] = [];
      for (const [action, params] of [["start", { tasks }], ["add", { executionId: started.details.executionId, tasks }]] as const) {
        const refused = await h.call(action, params);
        assert.equal(refused.isError, true, `${caller} ${label} ${action}`);
        assert.match(text(refused), expected, `${caller} ${label} ${action}`);
        assert.deepEqual(refused.details, { action, diagnostic: refused.details.diagnostic, modelRefused: true });
        refusals.push(text(refused));
      }
      await settleTurns();
      assert.deepEqual(h.counts(), before, `${caller} ${label}: nothing attached, queued, or still reserved`);
      assert.equal(h.launches.length, 1, `${caller} ${label}`);
      return refusals;
    }, () => settings({ on: true, ...(maxWorkers === undefined ? {} : { maxWorkers }) }));
  }
});

test("an empty or non-string model is an invalid request", async () => {
  await bothCallers(async (h) => {
    const refusals: string[] = [];
    for (const model of ["", "  ", 7]) {
      const refused = await h.call("start", { tasks: [{ ...queuedTask("bad"), model }] });
      assert.equal(refused.isError, true);
      refusals.push(text(refused));
    }
    assert.match(refusals[0]!, /tasks\[0\]\.model must be a non-empty string/);
    assert.deepEqual(h.counts(), { groups: 0, tasks: 0, roots: 0, running: [0, 0, 0], workers: 0 });
    return refusals;
  }, () => settings({ on: true }));
});

test("a chosen worker is held while its group is saved, so other work can neither take it nor exceed the session limit", async () => {
  await bothCallers(async (h) => {
    const { held, release } = h.hold();
    h.onSave.hook = () => held;
    const chosen = h.call("start", { tasks: [task("chosen", "vendor/opus")] });
    await waitFor(() => h.counts().groups === 1);
    assert.equal(h.launches.length, 0);
    assert.deepEqual([h.counts().running, h.counts().workers], [[1, 0, 0], 1], "the slot is already counted");
    assert.equal(h.controller.inspect().tasks[0]!.dispatchState, "assigned_starting");
    // An ordinary Add dispatches first, but the session has no room left.
    const ordinary = h.call("add", { executionId: h.group().executionId, tasks: [task("ordinary")] });
    const rival = await h.call("start", { tasks: [task("rival", "vendor/qwen")] });
    assert.match(text(rival), /session worker limit is full/);
    await settleTurns();
    assert.equal(h.launches.length, 0);
    release();
    assert.equal((await chosen).isError, false);
    assert.equal((await ordinary).isError, false);
    await settleTurns();
    assert.deepEqual(h.launches.map(({ title, worker }) => [title, worker]), [["chosen", "vendor/opus"]]);
    h.settle("chosen");
    await waitFor(() => h.launches.length === 2);
    assert.deepEqual([h.launches[1]!.title, h.launches[1]!.worker], ["ordinary", "vendor/opus"], "the slot is freed for queued work");
    return h.counts();
  }, () => settings({ on: true, maxWorkers: 1 }));
});

test("a queued task being dispatched keeps its slot while its warning is saved, so a chosen task cannot exceed the session limit", async () => {
  await bothCallers(async (h) => {
    const started = await h.call("start", { kind: "inplace", tasks: [task("moved", "runner")] });
    h.settle("moved", "failed");
    await waitFor(() => h.counts().workers === 0);
    await h.call("models", {}, settings({ on: true, maxWorkers: 1, execute: ["pi-b3B1cw", "pi-cXdlbg"] }));
    // The continuation's own save passes; the changed-worker warning's save waits.
    const { held, release } = h.hold();
    let saves = 0;
    h.onSave.hook = async () => { if ((saves += 1) === 2) await held; };
    await h.call("continue", { executionId: started.details.executionId, taskId: h.record("moved").taskId, instructions: "finish" });
    await waitFor(() => saves === 2);
    assert.equal(h.launches.length, 1, "not launched yet");
    const rival = await h.call("start", { tasks: [task("rival", "vendor/qwen")] });
    assert.match(text(rival), /session worker limit is full.*Session workers: 1 of 1 running/);
    release();
    await waitFor(() => h.launches.length === 2);
    assert.deepEqual([h.launches[1]!.title, h.counts().workers], ["moved", 1]);
  }, () => settings({ on: true }));
});

test("a task stopped while its group is saved never launches and gives its worker back", async () => {
  await bothCallers(async (h) => {
    const { held, release } = h.hold();
    h.onSave.hook = () => held;
    const chosen = h.call("start", { tasks: [task("chosen", "vendor/opus")] });
    await waitFor(() => h.counts().groups === 1);
    const stopping = h.call("interrupt", { executionId: h.group().executionId, taskId: h.record("chosen").taskId, interruptMode: "interrupt_as_failure" });
    await waitFor(() => h.record("chosen").state === "interrupted");
    release();
    await Promise.all([chosen, stopping]);
    await settleTurns();
    assert.equal(h.launches.length, 0);
    assert.deepEqual([h.counts().running, h.counts().workers], [[0, 0, 0], 0]);
  }, () => settings({ on: true }));
});

test("a failed save still starts the admitted task, as it does for queued work", async () => {
  await bothCallers(async (h) => {
    let failures = 1;
    h.onSave.hook = async () => { if (failures-- > 0) throw new Error("disk full"); };
    const failed = await h.call("start", { tasks: [task("chosen", "vendor/opus")] });
    assert.match(text(failed), /disk full/);
    await waitFor(() => h.launches.length === 1);
    h.settle("chosen");
    await waitFor(() => h.counts().workers === 0);
    return h.counts().running;
  }, () => settings({ on: true }));
});

test("a task whose worker was removed continues on the best available one and reports both models", async () => {
  await bothCallers(async (h) => {
    const started = await h.call("start", { kind: "inplace", tasks: [task("moved", "runner")] });
    assert.equal(started.isError, false, text(started));
    const executionId = started.details.executionId as string;
    const { taskId } = h.record("moved");
    h.settle("moved", "failed");
    await waitFor(() => h.counts().workers === 0);

    // Settings no longer offer runner; its first two choices do not matter to a continuation.
    const next = settings({ on: true, execute: ["pi-b3B1cw", "pi-cXdlbg"] });
    await h.call("models", {}, next);
    const continued = await h.call("continue", { executionId, taskId, instructions: "finish" });
    assert.equal(continued.isError, false, text(continued));
    await waitFor(() => h.launches.length === 2);
    assert.equal(h.launches[1]!.worker, "vendor/opus");
    const record = h.record("moved");
    assert.equal(requestedModelStatus(record), "requested runner, now running on vendor/opus");
    const inspected = await h.call("inspect", { executionId, taskId });
    assert.match(text(inspected), /model: requested runner, now running on vendor\/opus/);
    assert.match(rendered(renderSubtaskResultExpanded(inspected, { expanded: true }, THEME, { args: { taskId } })), /model: requested runner, now running on vendor\/opus/);
    assert.match(rendered(renderSubtaskResultCollapsed(inspected, {}, THEME, { args: { taskId } })), /model: requested runner, now running on vendor\/opus/);
    h.settle("moved");
    await waitFor(() => h.counts().workers === 0);
    assert.match(formatExecutionEvent(h.group(), record, "completion", "done"), /\nModel: requested runner, last ran on vendor\/opus\n/);
  }, () => settings({ on: true }));
});

test("a continuation waits for its busy worker instead of being refused or moved", async () => {
  await bothCallers(async (h) => {
    const started = await h.call("start", { kind: "inplace", tasks: [task("again", "vendor/opus")] });
    const executionId = started.details.executionId as string;
    h.settle("again", "failed");
    await waitFor(() => h.counts().workers === 0);
    await h.call("add", { executionId, tasks: [task("occupant", "vendor/opus")] });
    const continued = await h.call("continue", { executionId, taskId: h.record("again").taskId, instructions: "finish" });
    assert.equal(continued.isError, false, text(continued));
    await settleTurns();
    assert.equal(h.record("again").state, "queued");
    h.settle("occupant");
    await waitFor(() => h.launches.length === 3);
    assert.deepEqual([h.launches[2]!.title, h.launches[2]!.worker], ["again", "vendor/opus"]);
    assert.equal(requestedModelStatus(h.record("again")), "requested vendor/opus");
  }, () => settings({ on: true }));
});

test("a chosen task whose launch an application exit cut short waits for its own model after a restart", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "pi-review-model-selection-restart-"));
  const { BackgroundExecutionController: Controller } = await import("../src/execution/background-controller");
  const launches: string[] = [];
  let release!: () => void;
  const saved = new Promise<void>((resolve) => { release = resolve; });
  let hold: Promise<void> | undefined = saved;
  const create = (config: ReviewGateConfig) => new Controller({
    pi: undefined,
    config,
    state: createState(),
    cwd: () => sourceRoot,
    faults: { save: async () => { await hold; } },
    lifecycleRunner: async (_group: BackgroundExecutionGroup, launched: BackgroundTaskRecord, _abort: AbortController, lease: ExecutorPoolLease) => {
      launches.push(`${launched.definition.title}:${lease.entry.entryId}`);
      transitionTaskState(launched, "landed");
    },
  } as unknown as ConstructorParameters<typeof Controller>[0]);
  let groupRoot: string | undefined;
  const first = create(settings({ on: true }));
  let second: BackgroundExecutionController | undefined;
  try {
    const starting = first.start([{ title: "chosen", instructions: "do it", acceptanceCriteria: ["done"] }], "inplace", undefined, { models: ["runner"] });
    const { groups } = first as unknown as { groups: Map<string, BackgroundExecutionGroup> };
    await waitFor(() => groups.size === 1);
    groupRoot = [...groups.values()][0]!.root;
    const stopping = first.shutdown();
    release();
    hold = undefined;
    await Promise.allSettled([starting, stopping]);
    const associations = first.associations();
    await first.detach();
    assert.deepEqual(launches, [], "nothing launched during shutdown");

    // The restarted session has no room, then room: the task keeps its choice.
    second = create(settings({ on: true, maxWorkers: 0 }));
    await second.restore(associations);
    const restored = second.inspect().tasks[0]!;
    assert.deepEqual([restored.state, restored.requestedModel], ["queued", "runner"]);
    (second as unknown as { input: { config: ReviewGateConfig } }).input.config.execution!.maxWorkers = 4;
    second.refreshPool();
    await waitFor(() => launches.length === 1);
    assert.deepEqual(launches, ["chosen:external-runner"], "not the first model in priority order");
  } finally {
    release();
    await first.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await second?.detach().catch(() => undefined);
    if (groupRoot) await rm(groupRoot, { recursive: true, force: true });
    await rm(sourceRoot, { recursive: true, force: true });
  }
});
