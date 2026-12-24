/**
 * #682, #1266: trusted native Start and Add settings carried through the
 * canonical queue and dispatch, compared with a Pi settings save.
 *
 * Verified in process against the real manager, shared binding, controller,
 * pump, executor-pool leases, and launch accounting. Only the per-kind
 * lifecycle runner is replaced (the controller's `lifecycleRunner` seam), so
 * no worktree, process, or provider is touched; each launched task records
 * what the controller resolves for it at launch: route, group configuration,
 * and the continuation digest it stamped.
 *
 * - A shared admission may supply `startSettings` or `addSettings`
 *   (configuration plus parent tool ceiling) for that action only. They are
 *   copied once: later edits to the owner's object change nothing.
 * - The configuration becomes the manager's live one, so the new tasks, queued
 *   work, and running work read it exactly as after a Pi settings save.
 * - Each task keeps the tool catalog and evidence policy it was admitted with.
 * - Nothing from the settings reaches durable group state, associations, or
 *   results.
 * - Malformed settings, or settings on any other action, refuse before the
 *   handler and leave the live configuration unchanged.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { effectiveReviewEvidenceSettings, normalizeConfig, resolvedExecutorPool, type ExecutorPoolEntry, type ReviewGateConfig } from "../src/config";
import type {
  BackgroundExecutionController,
  BackgroundExecutionGroup,
  BackgroundTaskRecord,
} from "../src/execution/background-controller";
import type { ExecutorPoolLease, ExecutorPoolScheduler } from "../src/execution/executor-pool";
import { runWaveTaskContinuation, runWaveTaskFresh, type WaveLifecycleDeps } from "../src/execution/wave-task-lifecycle";
import { captureWorkerReviewEvidencePolicy } from "../src/execution/review-evidence-policy";
import { transitionTaskState } from "../src/execution/task-state";
import {
  ExecutionToolManager,
  type ManagedStartSettings,
  type ManagedToolAdmission,
  type ManagedToolAdmittedCall,
} from "../src/execution/tool";
import { configDigest } from "../src/session-state";
import { replaceConfig } from "../src/settings/persistence";
import { createState, type ReviewGateState } from "../src/state";
import { toolCallFingerprint } from "../src/tool-call-fingerprint";
import { waitFor } from "./helpers/background-controller-fixtures";
import { EMPTY_ASSOCIATIONS, SUBTASK_TOOL_NAMES, queuedTask } from "./managed-tool-fixtures";

const SENTINEL = "SNAPSHOT-SENTINEL-7f3c1e9a";

interface SettingsShape {
  resource: string;
  maxCorrectionCycles: number;
  subtaskEnabled: boolean;
  executorDeny: string[];
  worktreeToolOnly: boolean;
  maxWorkers: number;
  /** Shared per-resource cap; defaults to 4. */
  maxConcurrent?: number;
}

function settings(shape: SettingsShape): ReviewGateConfig {
  const config = normalizeConfig({
    enabled: true,
    maxCorrectionCycles: shape.maxCorrectionCycles,
    review: { activeReviewers: [], subtaskEnabled: shape.subtaskEnabled, evidence: { worktreeToolOnly: shape.worktreeToolOnly } },
    externalAgents: {
      [`agent-${shape.resource}`]: {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", ""] },
      },
    },
    execution: {
      deferredPiTools: false,
      workerResources: { [shape.resource]: { selection: { source: "external", id: `agent-${shape.resource}` }, maxConcurrent: shape.maxConcurrent ?? 4 } },
      routes: { execute: [{ resourceId: shape.resource }], research: [] },
    },
    tools: { executorDeny: shape.executorDeny },
  });
  // Set after normalization: 0 (a paused queue) is a test-only value.
  config.execution!.maxWorkers = shape.maxWorkers;
  return config;
}

/** A settings snapshot carrying a credential-like sentinel that must never be persisted or returned. */
function snapshotWithSentinel(shape: SettingsShape): ReviewGateConfig {
  const config = settings(shape);
  (config.externalAgents![`agent-${shape.resource}`] as unknown as Record<string, unknown>).env = { API_TOKEN: SENTINEL };
  return config;
}

interface LaunchRecord {
  taskId: string;
  title: string;
  route: string[];
  routeCaps: number[];
  leaseEntry: string;
  config: ReviewGateConfig;
  digest: string | undefined;
}

class SettingsAdmission implements ManagedToolAdmission {
  private readonly records = new Map<string, { toolName: string; params: unknown; startCallFingerprint?: string; startSettings?: unknown; addSettings?: unknown }>();

  admit(toolCallId: string, toolName: string, params: unknown, startSettings?: unknown, addSettings?: unknown): void {
    const fingerprint = toolCallFingerprint(toolName, params);
    this.records.set(toolCallId, {
      toolName,
      params: structuredClone(params),
      ...(fingerprint ? { startCallFingerprint: fingerprint } : {}),
      ...(startSettings !== undefined ? { startSettings } : {}),
      ...(addSettings !== undefined ? { addSettings } : {}),
    });
  }

  resolveCall(toolCallId: string, toolName: string): ManagedToolAdmittedCall | undefined {
    const record = this.records.get(toolCallId);
    if (!record || record.toolName !== toolName) return undefined;
    return {
      params: structuredClone(record.params),
      startCallFingerprint: record.startCallFingerprint,
      // Deliberately the owner's own object (not a copy): the boundary must copy it.
      ...(record.startSettings !== undefined ? { startSettings: record.startSettings as ManagedStartSettings } : {}),
      ...(record.addSettings !== undefined ? { addSettings: record.addSettings as ManagedStartSettings } : {}),
    };
  }
}

interface Harness {
  live: ReviewGateConfig;
  manager: ExecutionToolManager;
  controller: BackgroundExecutionController;
  admission: SettingsAdmission;
  launches: LaunchRecord[];
  settle(taskId: string): void;
  piStart(id: string, params: unknown): Promise<Record<string, any>>;
  sharedStart(id: string, params: unknown, startSettings?: unknown): Promise<Record<string, any>>;
  piAdd(id: string, params: unknown): Promise<Record<string, any>>;
  sharedAdd(id: string, params: unknown, addSettings?: unknown): Promise<Record<string, any>>;
  notifications: string[];
  dispose(): Promise<void>;
}

const LIVE_TOOLS = ["read", "bash", "grep", ...SUBTASK_TOOL_NAMES];

async function harness(live: ReviewGateConfig): Promise<Harness> {
  const sourceRoot = await mkdtemp(join(tmpdir(), "pi-review-start-settings-"));
  const tools: Array<Record<string, any>> = [];
  const pi: Record<string, any> = {
    registerTool(tool: Record<string, any>) { tools.push(tool); },
    registerCommand() {},
    setToolActive() {},
    getActiveTools: () => [...LIVE_TOOLS],
  };
  const launches: LaunchRecord[] = [];
  const pending = new Map<string, () => void>();
  let controller: BackgroundExecutionController | undefined;
  const caps = () => (controller as unknown as {
    caps: {
      config: { forGroup(group: BackgroundExecutionGroup): ReviewGateConfig };
      executor: { routeOf(group: BackgroundExecutionGroup): ExecutorPoolEntry[] };
    };
  }).caps;
  const notifications: string[] = [];
  // Pi managers hand their exact input object to the controller, so the
  // controller's deterministic lifecycle seam can ride on it.
  const input = {
    pi,
    config: live,
    state: createState(),
    cwd: () => sourceRoot,
    notify: (message: string) => { notifications.push(message); },
    liveToolCallAllowed: (name: string) => LIVE_TOOLS.includes(name),
    lifecycleRunner: (group: BackgroundExecutionGroup, task: BackgroundTaskRecord, _abort: AbortController, lease: ExecutorPoolLease) => {
      // Read exactly what the real per-kind runners read at launch.
      launches.push({
        taskId: task.taskId,
        title: task.definition.title,
        route: caps().executor.routeOf(group).map((entry) => entry.entryId),
        routeCaps: caps().executor.routeOf(group).map((entry) => entry.maxConcurrent),
        leaseEntry: lease.entry.entryId,
        config: caps().config.forGroup(group),
        digest: task.lastRuntimeConfigDigest,
      });
      return new Promise<void>((resolve) => { pending.set(task.taskId, resolve); }).then(() => {
        transitionTaskState(task, "landed");
        task.summary = "synthetic settlement";
      });
    },
  };
  const manager = new ExecutionToolManager(input as ConstructorParameters<typeof ExecutionToolManager>[0]);
  controller = (manager as unknown as { controller: BackgroundExecutionController }).controller;
  await manager.restoreAssociations(EMPTY_ASSOCIATIONS);
  manager.sync();
  const admission = new SettingsAdmission();
  const roots = new Set<string>();
  const collect = () => { for (const root of manager.associations().groupRoots ?? []) roots.add(root); };
  return {
    live,
    manager,
    controller,
    admission,
    launches,
    notifications,
    settle: (taskId) => {
      const resolve = pending.get(taskId);
      assert.ok(resolve, `${taskId} is not running`);
      pending.delete(taskId);
      resolve();
    },
    piStart: async (id, params) => {
      const tool = tools.find((candidate) => candidate.name === "SubtasksStart");
      assert.ok(tool);
      const result = await tool.execute(id, params);
      collect();
      return result;
    },
    sharedStart: async (id, params, startSettings) => {
      admission.admit(id, "SubtasksStart", params, startSettings);
      const result = await manager.sharedManagedTool("start", admission).invoke({ toolCallId: id }) as Record<string, any>;
      collect();
      return result;
    },
    piAdd: async (id, params) => {
      const tool = tools.find((candidate) => candidate.name === "SubtasksAdd");
      assert.ok(tool);
      return await tool.execute(id, params);
    },
    sharedAdd: async (id, params, addSettings) => {
      admission.admit(id, "SubtasksAdd", params, undefined, addSettings);
      return await manager.sharedManagedTool("add", admission).invoke({ toolCallId: id }) as Record<string, any>;
    },
    dispose: async () => {
      collect();
      for (const resolve of pending.values()) resolve();
      pending.clear();
      await manager.shutdown();
      await manager.detach();
      for (const root of roots) await rm(root, { recursive: true, force: true });
      await rm(sourceRoot, { recursive: true, force: true });
    },
  };
}

async function readTree(root: string): Promise<string> {
  let text = "";
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    text += await readFile(join(entry.parentPath, entry.name), "utf8");
  }
  return text;
}

function taskByTitle(controller: BackgroundExecutionController, executionId: string, title: string) {
  const task = controller.inspect(executionId).tasks.find((candidate) => candidate.definition.title === title);
  assert.ok(task, `${title} not found`);
  return task;
}

const R1: SettingsShape = { resource: "r1", maxCorrectionCycles: 2, subtaskEnabled: false, executorDeny: ["bash"], worktreeToolOnly: true, maxWorkers: 8 };
const R2: SettingsShape = { resource: "r2", maxCorrectionCycles: 5, subtaskEnabled: true, executorDeny: ["grep"], worktreeToolOnly: false, maxWorkers: 8 };
const LIVE: SettingsShape = { resource: "live", maxCorrectionCycles: 3, subtaskEnabled: true, executorDeny: [], worktreeToolOnly: false, maxWorkers: 0 };

type Caller = "pi" | "native";
const CALLERS: readonly Caller[] = ["pi", "native"];

/** Start or Add with `next` as the current settings: a Pi save before the call, or the native call's own read. */
async function callWith(h: Harness, caller: Caller, action: "start" | "add", id: string, params: unknown, next: ReviewGateConfig) {
  if (caller === "native") {
    const read = { config: next, authorizedTools: ["read", "bash", "grep"] };
    return action === "start" ? await h.sharedStart(id, params, read) : await h.sharedAdd(id, params, read);
  }
  // What a /review-settings save does in a Pi session.
  replaceConfig(h.live, structuredClone(next));
  h.controller.refreshPool();
  return action === "start" ? await h.piStart(id, params) : await h.piAdd(id, params);
}

const settleTurns = () => new Promise((resolve) => setTimeout(resolve, 50));

test("#1266 a settings change reaches an Add, the queue, and running work the same way from Pi and native callers", async () => {
  const before = settings({ ...R1, maxWorkers: 1 });
  const after = settings({ ...R2, maxWorkers: 3 });
  const observed: unknown[] = [];
  for (const caller of CALLERS) {
    const h = await harness(settings(LIVE));
    try {
      const started = await callWith(h, caller, "start", `${caller}-start`, { tasks: [queuedTask("running"), queuedTask("queued")] }, before);
      assert.equal(started.isError, false, started.content[0].text);
      const executionId = started.details.executionId as string;
      await waitFor(() => h.launches.length === 1);
      await settleTurns();
      assert.equal(h.launches.length, 1, `${caller}: maxWorkers = 1 holds the second task`);

      const added = await callWith(h, caller, "add", `${caller}-add`, { executionId, tasks: [queuedTask("added")] }, after);
      assert.equal(added.isError, false, added.content[0].text);
      await waitFor(() => h.launches.length === 3);
      const launches = h.launches.map((launch) => ({ title: launch.title, route: launch.route, worker: launch.leaseEntry, digest: launch.digest }));
      assert.deepEqual(launches, [
        { title: "running", route: ["r1"], worker: "r1", digest: configDigest(before) },
        { title: "queued", route: ["r2"], worker: "r2", digest: configDigest(after) },
        { title: "added", route: ["r2"], worker: "r2", digest: configDigest(after) },
      ], `${caller}: the raised maxWorkers and the new route apply to queued and added work`);
      for (const launch of h.launches) {
        assert.equal(launch.config, h.live, `${caller}: ${launch.title} reads the live configuration`);
        assert.equal(launch.config.review?.subtaskEnabled, true, `${caller}: ${launch.title} reviews under the new settings`);
      }
      const policy = (config: ReviewGateConfig) => captureWorkerReviewEvidencePolicy(effectiveReviewEvidenceSettings(config), "execute");
      const evidenceOf = (title: string) => taskByTitle(h.controller, executionId, title).definition.reviewEvidencePolicy;
      assert.deepEqual([evidenceOf("running"), evidenceOf("queued"), evidenceOf("added")], [policy(before), policy(before), policy(after)],
        `${caller}: each task keeps the evidence policy it was admitted with`);
      observed.push({ launches, live: structuredClone(h.live) });
    } finally {
      await h.dispose();
    }
  }
  assert.deepEqual(observed[1], observed[0], "native callers match Pi");
});

test("#1266 a changed per-resource limit applies from the same Add, including to a waiting failover, for Pi and native callers", async () => {
  for (const caller of CALLERS) {
    const shape = { ...R1, resource: "primary", maxConcurrent: 1 };
    const h = await harness(settings(LIVE));
    try {
      const started = await callWith(h, caller, "start", `${caller}-start`, { tasks: [queuedTask("first")] }, withFallback(settings(shape), 2));
      assert.equal(started.isError, false, started.content[0].text);
      const executionId = started.details.executionId as string;
      await waitFor(() => h.launches.length === 1);
      const { pool } = h.controller as unknown as { pool: ExecutorPoolScheduler };
      const fallback = () => resolvedExecutorPool(h.live).filter((entry) => entry.entryId === "fallback");
      const held = [pool.tryAcquireRoute(fallback()), pool.tryAcquireRoute(fallback())];
      assert.ok(held[0] && held[1], "the fallback is full at its limit of 2");

      // The running task fails over exactly as the wave runner does, reading
      // the configuration it was launched with, and waits for a slot.
      const launch = h.launches[0]!;
      const granted: ExecutorPoolLease[] = [];
      const waiting = pool.acquireAfterRoute({ entry: resolvedExecutorPool(launch.config)[0]!, priority: 0 }, () => resolvedExecutorPool(launch.config))
        .then((lease) => { if (lease) granted.push(lease); });

      // The primary stays at its limit, so the added task waits too.
      const added = await callWith(h, caller, "add", `${caller}-lower`, { executionId, tasks: [queuedTask("second")] }, withFallback(settings(shape), 1));
      assert.equal(added.isError, false, added.content[0].text);
      held[0]!.release();
      await settleTurns();
      assert.equal(granted.length, 0, `${caller}: one of two slots is free, but the limit is now 1`);
      held[1]!.release();
      await waiting;
      assert.deepEqual(granted.map((lease) => [lease.entry.entryId, lease.entry.maxConcurrent]), [["fallback", 1]]);
      assert.equal(h.launches.length, 1);

      const raised = await callWith(h, caller, "add", `${caller}-raise`, { executionId, tasks: [queuedTask("third")] }, withFallback(settings({ ...shape, maxConcurrent: 2 }), 1));
      assert.equal(raised.isError, false, raised.content[0].text);
      await waitFor(() => h.launches.length === 2);
      await settleTurns();
      assert.deepEqual(h.launches.map((entry) => [entry.title, entry.leaseEntry]), [["first", "primary"], ["second", "primary"]],
        `${caller}: the raised limit admits exactly one more`);
      granted[0]!.release();
    } finally {
      await h.dispose();
    }
  }
});

test("#1266 Add refuses work the current settings cannot route, and the next Add picks up the fix, for Pi and native callers", async () => {
  for (const caller of CALLERS) {
    const h = await harness(settings(LIVE));
    try {
      const paused = settings({ ...R1, maxWorkers: 0 });
      const started = await callWith(h, caller, "start", `${caller}-start`, { tasks: [queuedTask("A")] }, paused);
      assert.equal(started.isError, false, started.content[0].text);
      const executionId = started.details.executionId as string;
      const unrouted = structuredClone(paused);
      unrouted.execution!.routes!.execute = [];
      const refused = await callWith(h, caller, "add", `${caller}-unrouted`, { executionId, tasks: [queuedTask("B")] }, unrouted);
      assert.equal(refused.isError, true, caller);
      assert.match(refused.content[0].text, /No execute worker route is configured in the current settings; no tasks were added/);
      assert.equal(h.controller.inspect(executionId).tasks.length, 1, `${caller}: nothing was attached`);
      const fixed = await callWith(h, caller, "add", `${caller}-fixed`, { executionId, tasks: [queuedTask("C")] }, settings({ ...R2, maxWorkers: 2 }));
      assert.equal(fixed.isError, false, fixed.content[0].text);
      await waitFor(() => h.launches.length === 2);
      assert.deepEqual(h.launches.map((entry) => [entry.title, entry.leaseEntry]), [["A", "r2"], ["C", "r2"]]);
    } finally {
      await h.dispose();
    }
  }
});

test("native Start and Add settings are copied once; each task keeps its admitted catalog and evidence policy, and nothing is persisted", async () => {
  const h = await harness(settings(LIVE));
  try {
    const r1 = snapshotWithSentinel({ ...R1, maxWorkers: 0 });
    const r1Tools = ["read", "bash", "edit"];
    const started = await h.sharedStart("start-a", { tasks: [queuedTask("A")] }, { config: r1, authorizedTools: r1Tools });
    assert.equal(started.isError, false, started.content[0].text);
    const executionId = started.details.executionId as string;
    const r2 = snapshotWithSentinel({ ...R2, maxWorkers: 0 });
    const r2Expected = structuredClone(r2);
    const added = await h.sharedAdd("add-n", { executionId, tasks: [queuedTask("N")] }, { config: r2, authorizedTools: ["read", "grep", "write"] });
    assert.equal(added.isError, false, added.content[0].text);
    assert.deepEqual(added.details.addedTaskIds, [taskByTitle(h.controller, executionId, "N").taskId], "the new task id is reported");
    const piAdded = await h.piAdd("pi-add-p", { executionId, tasks: [queuedTask("P")] });
    assert.equal(piAdded.isError, false, piAdded.content[0].text);
    assert.equal(h.launches.length, 0, "the queue is paused");

    // Later edits to the owner's objects change nothing.
    r1Tools.push("tampered-tool");
    r2.maxCorrectionCycles = 99;
    r2.execution!.routes!.execute = [{ resourceId: "tampered" }];
    assert.deepEqual(h.live, r2Expected);

    const catalogOf = (title: string) => taskByTitle(h.controller, executionId, title).definition.executorToolCatalog?.allowedToolCatalog;
    assert.deepEqual(catalogOf("A"), ["read", "edit"], "Start: R1 ceiling minus R1 executor deny");
    assert.deepEqual(catalogOf("N"), ["read", "write"], "native Add: R2 ceiling minus R2 executor deny");
    assert.deepEqual(catalogOf("P"), ["read", "bash", ...SUBTASK_TOOL_NAMES], "Pi Add: Pi's own tools minus the live executor deny");
    const policy = (shape: SettingsShape) => captureWorkerReviewEvidencePolicy(effectiveReviewEvidenceSettings(settings(shape)), "execute");
    const evidenceOf = (title: string) => taskByTitle(h.controller, executionId, title).definition.reviewEvidencePolicy;
    assert.deepEqual([evidenceOf("A"), evidenceOf("N"), evidenceOf("P")], [policy(R1), policy(R2), policy(R2)]);

    h.live.execution!.maxWorkers = 3;
    h.controller.refreshPool();
    await waitFor(() => h.launches.length === 3);
    assert.deepEqual(h.launches.map((launch) => [launch.title, launch.leaseEntry]), [["A", "r2"], ["N", "r2"], ["P", "r2"]]);
    for (const launch of h.launches) h.settle(launch.taskId);
    await waitFor(() => h.controller.inspect(executionId).tasks.every((task) => task.state === "landed"));

    // No settings content (sentinel or its key) leaves memory.
    const durable = await Promise.all((h.manager.associations().groupRoots ?? []).map(readTree));
    for (const text of durable) assert.equal(text.includes(SENTINEL), false, "durable group state");
    const surfaces = JSON.stringify([started, added, piAdded, h.manager.associations(), h.controller.inspect(executionId), h.notifications]);
    assert.equal(surfaces.includes(SENTINEL), false, "results, associations, inspection, notifications");
    assert.equal(surfaces.includes("API_TOKEN"), false);
  } finally {
    await h.dispose();
  }
});

/** Adds a second, lower-priority resource to a single-resource settings fixture. */
function withFallback(config: ReviewGateConfig, fallbackCap: number): ReviewGateConfig {
  const primary = Object.keys(config.execution!.workerResources!)[0]!;
  const agent = `agent-${primary}`;
  config.execution!.workerResources!.fallback = { selection: { source: "external", id: agent }, maxConcurrent: fallbackCap };
  config.execution!.routes!.execute = [{ resourceId: primary }, { resourceId: "fallback" }];
  return config;
}

interface ControllerInternals {
  groups: Map<string, BackgroundExecutionGroup>;
  waveDeps: WaveLifecycleDeps;
}

const internals = (controller: BackgroundExecutionController) => controller as unknown as ControllerInternals;

test("pre-task parent snapshots of fresh and continued waves use the current capture budgets", async () => {
  const live = settings(LIVE);
  live.maxFileBytes = 9_001;
  live.maxSnapshotBytes = 90_001;
  const h = await harness(live);
  const captureModule = require("../src/capture") as typeof import("../src/capture");
  const original = captureModule.createWorkspaceSnapshot;
  const calls: Array<{ cwd: string; maxFileBytes: number; maxSnapshotBytes: number }> = [];
  try {
    const r1 = settings({ ...R1, maxWorkers: 0 });
    r1.maxFileBytes = 111;
    r1.maxSnapshotBytes = 2_222;
    const native = await h.sharedStart("call-capture", { tasks: [queuedTask("native")] }, { config: r1, authorizedTools: ["read"] });
    assert.equal(native.isError, false, native.content[0].text);
    const plain = await h.piStart("pi-capture", { tasks: [queuedTask("plain")] });
    assert.equal(plain.isError, false, plain.content[0].text);
    const controller = internals(h.controller);
    const nativeGroup = controller.groups.get(native.details.executionId)!;
    const plainGroup = controller.groups.get(plain.details.executionId)!;

    // An Add reads changed settings while both groups wait in the paused queue.
    const changed = settings({ ...R2, maxWorkers: 0 });
    changed.maxFileBytes = 7_777;
    changed.maxSnapshotBytes = 77_777;
    const added = await h.sharedAdd("add-capture", { executionId: native.details.executionId, tasks: [queuedTask("added")] }, { config: changed, authorizedTools: ["read"] });
    assert.equal(added.isError, false, added.content[0].text);

    captureModule.createWorkspaceSnapshot = (async (cwd: string, options: { maxFileBytes: number; maxSnapshotBytes: number }) => {
      calls.push({ cwd, maxFileBytes: options.maxFileBytes, maxSnapshotBytes: options.maxSnapshotBytes });
      return { files: new Map() };
    }) as unknown as typeof original;
    const state = { reviewWindow: { id: 1, activeExchange: { baseline: { kind: "snapshot", snapshot: { files: new Map() } } } } } as unknown as ReviewGateState;
    const stop = new Error("stop after the pre-task snapshot");
    const deps: WaveLifecycleDeps = {
      ...controller.waveDeps,
      state: () => state,
      steering: { ...controller.waveDeps.steering, prestart: async () => { throw stop; } },
    };
    const lease = { entry: { entryId: "unused", selection: { source: "external", id: "unused" }, maxConcurrent: 1 }, priority: 0, release() {} } as ExecutorPoolLease;
    for (const group of [nativeGroup, plainGroup]) {
      const task = group.tasks[0]!;
      await assert.rejects(runWaveTaskFresh(group, task, new AbortController(), lease, deps), stop);
      // The task has no pending continuation, so the continuation stops right after its snapshot.
      await assert.rejects(runWaveTaskContinuation(group, task, new AbortController(), lease, deps), /Continuation was interrupted/);
      assert.equal(task.state, "queued", "nothing past the snapshot ran");
    }
    assert.deepEqual(calls.map(({ maxFileBytes, maxSnapshotBytes }) => [maxFileBytes, maxSnapshotBytes]), [
      [7_777, 77_777], [7_777, 77_777],
      [7_777, 77_777], [7_777, 77_777],
    ], "both groups read the live budgets for fresh and continued waves");
  } finally {
    captureModule.createWorkspaceSnapshot = original;
    await h.dispose();
  }
});

test("Start settings are refused when malformed or supplied for any action but Start", async () => {
  const live = settings(LIVE);
  const h = await harness(live);
  try {
    const params = { tasks: [queuedTask("refused")] };
    const liveBefore = structuredClone(live);
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const malformed: unknown[] = [
      null,
      { config: settings(R1) },
      // Cloneable (structuredClone keeps cycles) but not digestible by the dispatch pump.
      { config: { ...settings(R1), circular }, authorizedTools: ["read"] },
      { authorizedTools: ["read"] },
      { config: "not a record", authorizedTools: ["read"] },
      { config: settings(R1), authorizedTools: ["read", 7] },
      { config: settings(R1), authorizedTools: "read" },
      { config: { fn: () => 1 }, authorizedTools: ["read"] },
      { config: settings(R1), authorizedTools: ["read"], launchToolRule: { withheld: [], ordinary: "any" } },
      { get config(): never { throw new Error("accessor"); }, authorizedTools: ["read"] },
    ];
    let index = 0;
    for (const raw of malformed) {
      const result = await h.sharedStart(`malformed-${index++}`, params, raw);
      assert.equal(result.isError, true, `malformed ${index}`);
      assert.match(result.content[0].text, /Start settings snapshot is invalid/);
    }
    // The admitted call's own startSettings accessor throws owner data.
    const throwingAdmission: ManagedToolAdmission = {
      resolveCall: (toolCallId, toolName) => toolCallId === "getter-call" && toolName === "SubtasksStart"
        ? Object.defineProperty(
          { params: structuredClone(params), startCallFingerprint: toolCallFingerprint("SubtasksStart", params) },
          "startSettings",
          { enumerable: true, get: () => { throw new Error(`owner accessor ${SENTINEL}`); } },
        ) as ManagedToolAdmittedCall
        : undefined,
    };
    const thrown = await h.manager.sharedManagedTool("start", throwingAdmission).invoke({ toolCallId: "getter-call" }) as Record<string, any>;
    assert.equal(thrown.isError, true);
    assert.match(thrown.content[0].text, /Start settings snapshot is invalid/);
    assert.equal(JSON.stringify(thrown).includes(SENTINEL), false, "the accessor's error never leaks");
    assert.equal(h.manager.associations().groupRoots?.length ?? 0, 0, "no group was created");
    assert.deepEqual(live, liveBefore, "refused settings never become live");

    const started = await h.sharedStart("valid", params, { config: settings(R1), authorizedTools: ["read"] });
    assert.equal(started.isError, false, started.content[0].text);
    const executionId = started.details.executionId as string;
    h.admission.admit("inspect-call", "SubtasksInspect", { executionId }, { config: settings(R1), authorizedTools: ["read"] });
    const inspected = await h.manager.sharedManagedTool("inspect", h.admission).invoke({ toolCallId: "inspect-call" }) as Record<string, any>;
    assert.equal(inspected.isError, true);
    assert.match(inspected.content[0].text, /cannot be honored by this action/);
  } finally {
    await h.dispose();
  }
});

test("#1208 the shared role filters and executor deny list narrow a launch tool rule; research never receives one", async () => {
  const h = await harness(settings(LIVE));
  try {
    const config = settings({ ...R1, executorDeny: ["bash", "mcp__a__denied"] });
    config.execution!.workerResources!.pi = { selection: { source: "pi", model: "provider/model" }, maxConcurrent: 1 };
    config.execution!.routes!.research = [{ resourceId: "pi" }];
    const snapshot = {
      config,
      authorizedTools: ["read", "bash", "GitRead", "SubtasksInspect"],
      launchToolRule: { withheld: ["AskUserQuestion"], ordinary: "any", mcp: "any" },
    };
    const catalogFor = async (kind: string) => {
      const started = await h.sharedStart(`rule-${kind}`, { kind, tasks: [queuedTask(kind)] }, snapshot);
      assert.equal(started.isError, false, started.content[0].text);
      return taskByTitle(h.controller, started.details.executionId as string, kind).definition.executorToolCatalog!;
    };
    assert.deepEqual((await catalogFor("execute")).launchToolRule, {
      withheld: ["AskUserQuestion", "bash", "GitRead", "mcp__a__denied"], ordinary: "any", mcp: "any", initialActive: "all",
    });
    assert.deepEqual((await catalogFor("inplace")).launchToolRule?.withheld, ["AskUserQuestion", "bash", "GitRead", "SubtasksInspect", "mcp__a__denied"]);
    const research = await catalogFor("research");
    assert.deepEqual(research.allowedToolCatalog, ["read", "GitRead"]);
    assert.equal(research.launchToolRule, undefined);
  } finally {
    await h.dispose();
  }
});
