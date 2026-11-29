/**
 * Issue #745: a failed `SubtasksForceMerge` reports only its own merge target's
 * conflict context. Before the fix the canonical failure handler built its
 * `Source workspace:` line and structured `sourceWorkspace` details from the
 * session-wide conflict prompt, so a merge that never resolved a target could
 * replay another execution's conflicted paths and instruct the caller to
 * resolve those unrelated files.
 *
 * What must stay true:
 * - an unresolved (unknown or ambiguous) merge target gets no conflict context
 *   at all, while the other execution's gate and its source-workspace block
 *   remain fully in force;
 * - a resolved target keeps only its own execution's gate (single-gate
 *   rendering) and the controller's real blocking refusal, never another
 *   workspace's gate;
 * - `SubtasksMarkClean` keeps validating every owned gate of the session.
 *
 * Issue #834 extends that scoping to the failure's recovery advice: a ForceMerge
 * refused only by another session's gate keeps the controller's retry guidance
 * and `SubtasksInspect`, and never advises resolving markers or calling
 * `SubtasksMarkClean` for a gate this session cannot clear. The advice follows
 * the resolved target's captured scoped conflict prompt, never the diagnostic's
 * wording; every other action keeps its existing heuristic.
 *
 * Everything here is synthetic: durable groups restored through the real
 * controller, exercised only through the registered tool boundary, with a
 * zero-capacity unstarted external agent so nothing ever dispatches.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import type { BackgroundExecutionController } from "../src/execution/background-controller";
import { ConflictGateStore, type ConflictGate } from "../src/execution/conflict-gate-store";
import { sourceMutationCoordinator } from "../src/execution/source-mutation-lease";
import { serializeGroupSnapshot, writeGroupSnapshot, type BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { newTask, type BackgroundTaskKind, type BackgroundTaskRecord, type BackgroundTaskState } from "../src/execution/task-state";
import { ExecutionToolManager } from "../src/execution/tool";
import { createState } from "../src/state";

type ToolExecute = (id: string, params: unknown, signal?: AbortSignal, update?: unknown, ctx?: unknown) => Promise<Record<string, any>>;

/** The unrelated execution whose gate is armed first (execution A). Its gated
 * task carries the conflict summary a real materialized landing leaves behind:
 * the conflicted paths and the instruction to resolve them. */
const GATE_A_EXECUTION = "exec-gate-a-745";
const GATE_A_TASK = "task-gate-a-745";
const GATE_A_PATH = "conflicted/GATE-A-CONFLICTED-PATH-745.txt";
const GATE_A_SECOND_PATH = "conflicted/GATE-A-SECOND-CONFLICTED-PATH-745.txt";
const GATE_A_REASON = "GATE-A-REASON-745: an unrelated execution materialized conflicts";
const GATE_A_SUMMARY = `${GATE_A_TASK}: landing blocked by merge conflicts at ${GATE_A_PATH} and ${GATE_A_SECOND_PATH}; resolve these files, verify the workspace, then call SubtasksMarkClean.`;
/** A second task of the same gated execution, so an omitted task handle is
 * genuinely ambiguous there. */
const GATE_A_SIBLING_TASK = "task-gate-a-2-745";
const GATE_A_SIBLING_SUMMARY = "GATE-A-SIBLING-OUTCOME-745: unrelated work in the same gated execution.";
/** The target execution's own gate (execution B). */
const TARGET_EXECUTION = "exec-target-b-745";
const TARGET_TASK = "task-target-b-745";
const GATE_B_PATH = "conflicted/GATE-B-CONFLICTED-PATH-745.txt";
const GATE_B_REASON = "GATE-B-REASON-745: the merge target's own conflicts";
/** Every fact belonging only to the unrelated gated execution: absent from a
 * failure that does not resolve it as the merge target — gate detail, durable
 * task summaries, and the execution's own record alike. */
const UNRELATED_GATE_MARKERS = [
  GATE_A_PATH,
  GATE_A_SECOND_PATH,
  GATE_A_REASON,
  GATE_A_SUMMARY,
  GATE_A_SIBLING_SUMMARY,
  GATE_A_EXECUTION,
  GATE_A_TASK,
  GATE_A_SIBLING_TASK,
];
/** The conflict prompt's shared resolution instruction: correct only while the
 * request's own target is gated, never for a request that resolved no target. */
const RESOLUTION_INSTRUCTION = "Resolve these files now";

const DIFF3 = "<<<<<<< current workspace\nours\n=======\ntheirs\n>>>>>>> subtask\n";

interface GroupSpec {
  executionId: string;
  cwd: string;
  kind?: BackgroundTaskKind;
  tasks: Array<{ taskId: string; state: BackgroundTaskState; title: string; summary?: string }>;
}

interface ControllerInternals {
  groups: Map<string, BackgroundExecutionGroup & { tasks: BackgroundTaskRecord[] }>;
  setConflictGate: (gate: ConflictGate) => void;
  recoverTaskAssociation: (...args: unknown[]) => Promise<void>;
}
const internalsOf = (controller: BackgroundExecutionController): ControllerInternals =>
  controller as unknown as ControllerInternals;

/** Restores durable v3 groups (one workspace each) through the real controller
 * and registers the production tools against them. Nothing dispatches. */
async function managerWithGroups(
  base: string,
  specs: GroupSpec[],
): Promise<{
  manager: ExecutionToolManager;
  controller: BackgroundExecutionController;
  execute: (name: string) => ToolExecute;
}> {
  const now = new Date().toISOString();
  const sessionRoot = join(base, "session");
  await mkdir(sessionRoot, { recursive: true });
  const tempBase = await realpath(base);
  const groupRoots: string[] = [];
  for (const spec of specs) {
    const groupRoot = join(base, `pi-review-execution-${spec.executionId}`);
    await mkdir(groupRoot, { recursive: true });
    const records = spec.tasks.map((task): BackgroundTaskRecord => {
      const record = newTask({ title: task.title, instructions: `synthetic instructions for ${task.taskId}`, acceptanceCriteria: ["done"] });
      record.taskId = task.taskId;
      record.state = task.state;
      if (task.summary !== undefined) record.summary = task.summary;
      return record;
    });
    const group: BackgroundExecutionGroup = {
      version: 3,
      revision: 1,
      integritySha256: "",
      executionId: spec.executionId,
      kind: spec.kind ?? "execute",
      root: await realpath(groupRoot),
      cwd: spec.cwd,
      // #25 multi-target: one parent session, several selected targets.
      sessionCwd: await realpath(sessionRoot),
      tempBase,
      createdAt: now,
      updatedAt: now,
      peakConcurrency: 1,
      tasks: records,
    };
    await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
    groupRoots.push(group.root);
  }
  const tools: Array<Record<string, any>> = [];
  const pi: Record<string, any> = {
    registerTool(tool: Record<string, any>) { tools.push(tool); },
    registerCommand() {},
    setToolActive() {},
  };
  const config = normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      unstarted: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", ""] } },
    },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "unstarted" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  });
  // Nothing may ever dispatch in these fixtures: settlement is never needed.
  config.execution!.maxWorkers = 0;
  const manager = new ExecutionToolManager({ pi, config, state: createState(), cwd: () => sessionRoot });
  manager.sync();
  const controller = (manager as unknown as { controller: BackgroundExecutionController }).controller;
  await controller.restore({ waveRoots: [], bundles: [], groupRoots });
  const byName: Record<string, Record<string, any>> = {};
  for (const tool of tools) byName[tool.name] = tool;
  return { manager, controller, execute: (name: string) => byName[name].execute as ToolExecute };
}

/** Arms one conflict gate through the controller's own install boundary. */
function installGate(controller: BackgroundExecutionController, gate: ConflictGate): void {
  internalsOf(controller).setConflictGate(gate);
}

async function seedConflict(workspace: string, path: string): Promise<void> {
  const destination = join(workspace, path);
  await mkdir(join(destination, ".."), { recursive: true });
  await writeFile(destination, DIFF3, "utf8");
}

function assertNoGateALeak(label: string, ...haystacks: string[]): void {
  for (const haystack of haystacks) {
    for (const marker of UNRELATED_GATE_MARKERS) {
      assert.ok(!haystack.includes(marker), `${label} must not replay the unrelated gate's context: ${marker}`);
    }
  }
}

/** The structured details minus the caller's own echoed request handles: those
 * two values are the request's input, never replayed durable state, so they are
 * excluded while every other surface (including `executions`) is checked. */
function replayableDetails(response: Record<string, any>): string {
  const { executionId, taskId, ...rest } = response.details ?? {};
  return JSON.stringify(rest);
}

/** #834: the resolve-and-clear recovery entry exactly as the tool renders it. */
const MARK_CLEAN_ADVICE = "resolve_then_SubtasksMarkClean";
const MARK_CLEAN_LINE = "- resolve_then_SubtasksMarkClean: Resolve materialized conflict markers in main immediately, then call SubtasksMarkClean.";

/**
 * #834: pin the recovery advice where a caller reads it — the rendered
 * `Recovery guidance:` block and the structured `details.recovery` — so it
 * follows the resolved target's scoped conflict context instead of the
 * diagnostic's wording. `expected` is whether this session owns a conflict to
 * resolve; the generic `SubtasksInspect` advice is always retained.
 */
function assertRecoveryAdvice(label: string, response: Record<string, any>, expected: boolean): void {
  const recovery = response.details.recovery as Array<{ action: string; instruction: string }>;
  assert.ok(Array.isArray(recovery), `${label}: details.recovery stays an array`);
  const text = String(response.content[0].text);
  assert.ok(
    recovery.some((entry) => entry.action === "SubtasksInspect"),
    `${label}: SubtasksInspect advice stays available: ${JSON.stringify(recovery)}`,
  );
  assert.ok(text.includes("- SubtasksInspect: "), `${label}: the rendered recovery block keeps SubtasksInspect`);
  assert.deepEqual(
    recovery.map((entry) => entry.action),
    expected ? ["SubtasksInspect", MARK_CLEAN_ADVICE] : ["SubtasksInspect"],
    `${label}: structured recovery matches this session's own conflict state`,
  );
  assert.equal(
    text.includes(MARK_CLEAN_LINE),
    expected,
    `${label}: the rendered recovery block matches this session's own conflict state`,
  );
  if (expected) return;
  for (const [surfaceName, surface] of [["failure text", text], ["structured details", JSON.stringify(response.details)]] as const) {
    assert.ok(!surface.includes("SubtasksMarkClean"), `${label}: ${surfaceName} never advises SubtasksMarkClean for a gate this session cannot clear`);
    assert.ok(!surface.includes("Resolve materialized conflict markers"), `${label}: ${surfaceName} never advises resolving markers this session cannot resolve`);
  }
}

/** The standard fixture: the gated unrelated execution A, the target execution
 * B in its own workspace, and (optionally) a duplicate task handle owner. */
async function fixture(base: string, options: { duplicateOwner?: boolean; overlap?: "same" | "nested" } = {}) {
  const workspaceA = join(base, "workspace-a");
  const workspaceB = options.overlap === "same" ? workspaceA
    : options.overlap === "nested" ? join(workspaceA, "nested") : join(base, "workspace-b");
  await mkdir(workspaceB, { recursive: true });
  await seedConflict(workspaceA, GATE_A_PATH);
  const specs: GroupSpec[] = [
    {
      executionId: GATE_A_EXECUTION,
      cwd: workspaceA,
      tasks: [
        { taskId: GATE_A_TASK, state: "conflicted", title: "GATE-A-TITLE-745", summary: GATE_A_SUMMARY },
        { taskId: GATE_A_SIBLING_TASK, state: "paused_recoverable", title: "GATE-A-SIBLING-TITLE-745", summary: GATE_A_SIBLING_SUMMARY },
      ],
    },
    {
      executionId: TARGET_EXECUTION,
      cwd: workspaceB,
      tasks: [{ taskId: TARGET_TASK, state: "paused_recoverable", title: "TARGET-TITLE-745", summary: "TARGET-OUTCOME-745: the checkpoint is retained." }],
    },
  ];
  if (options.duplicateOwner) {
    specs.push({
      executionId: "exec-dup-745",
      cwd: join(base, "workspace-dup"),
      tasks: [{ taskId: TARGET_TASK, state: "interrupted", title: "DUP-OWNER-TITLE-745" }],
    });
  }
  const fixtureParts = await managerWithGroups(base, specs);
  installGate(fixtureParts.controller, {
    executionId: GATE_A_EXECUTION,
    taskId: GATE_A_TASK,
    sourceRoot: workspaceA,
    paths: [GATE_A_PATH],
    activatedAt: new Date(0).toISOString(),
    manifestPath: join(workspaceA, "gate-a-manifest.json"),
    reason: GATE_A_REASON,
  });
  return { ...fixtureParts, workspaceA, workspaceB };
}

test("#745 an unresolved ForceMerge target never inherits another execution's conflict context", async () => {
  const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
  const { manager, controller, execute, workspaceA } = await fixture(base, { duplicateOwner: true });
  try {
    const forceMerge = execute("SubtasksForceMerge");
    const cases: Array<{ label: string; params: Record<string, unknown> }> = [
      // Unknown execution: nothing owns the request.
      { label: "unknown-execution", params: { executionId: "exec-missing-745", taskId: TARGET_TASK } },
      // Unknown task inside a valid execution: the generic failure target may
      // legitimately keep the named execution in scope, but that is NOT a
      // resolved ForceMerge task, so no conflict context is attached.
      { label: "unknown-task-in-named-execution", params: { executionId: TARGET_EXECUTION, taskId: "task-missing-745" } },
      // The gated execution itself named with an unknown task: the generic
      // fallback would replay this execution's conflict gate and its tasks'
      // conflict summaries; the live merge resolver does not resolve a target.
      { label: "unknown-task-in-gated-execution", params: { executionId: GATE_A_EXECUTION, taskId: "task-missing-745" } },
      // The gated execution named with no task at all: two tasks live there, so
      // the merge target is ambiguous and nothing is guessed.
      { label: "omitted-task-in-gated-execution", params: { executionId: GATE_A_EXECUTION } },
      // A handle owned by two executions: ambiguous, so nothing is guessed.
      { label: "ambiguous-task-handle", params: { taskId: TARGET_TASK } },
    ];
    const problems: string[] = [];
    const check = (caseLabel: string, what: string, ok: boolean, detail?: unknown): void => {
      if (!ok) {
        problems.push(`${caseLabel}: ${ok ? "" : what}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`.slice(0, 900)}`);
      }
    };
    for (const testCase of cases) {
      const response = await forceMerge(`unresolved-${testCase.label}`, testCase.params, undefined, undefined, {});
      const text = String(response.content[0].text);
      check(testCase.label, "the request still fails", response.isError === true, { isError: response.isError });
      check(testCase.label, "reports its own refusal", /^SubtasksForceMerge failed: /.test(text), text.slice(0, 200));
      // No durable snapshot of any execution is replayed: neither its armed
      // conflictGate nor a task summary carrying the conflicted paths.
      check(testCase.label, "replays no execution snapshot", Array.isArray(response.details.executions) && response.details.executions.length === 0, response.details.executions);
      check(testCase.label, "leaves the merge target unresolved", response.details.failureScope?.resolved === false, response.details.failureScope);
      // No conflict context at all: not the unrelated gate's paths, identity,
      // reason, or its resolution instruction — in text or structured details.
      check(testCase.label, "reports no conflicted disposition", response.details.sourceWorkspace?.disposition === "unchanged_or_independently_landed", response.details.sourceWorkspace);
      const surfaces: Array<[string, string]> = [
        ["failure text", text],
        ["structured details", replayableDetails(response)],
        ["sourceWorkspace", JSON.stringify(response.details.sourceWorkspace)],
      ];
      for (const [surfaceName, surface] of surfaces) {
        for (const marker of UNRELATED_GATE_MARKERS) {
          check(testCase.label, `${surfaceName} omits the unrelated gate's ${marker}`, !surface.includes(marker));
        }
      }
      check(testCase.label, "renders no conflict prompt", !text.includes("CRITICAL REVIEW-GATE WORKSPACE CONFLICT"));
      check(testCase.label, "gives no instruction to resolve files this request never targeted", !text.includes(RESOLUTION_INSTRUCTION));
      check(testCase.label, "claims no execution it did not resolve", !/Note: requested task/.test(text));
    }
    assert.deepEqual(problems, [], "every unresolved ForceMerge target stays free of another execution's conflict context");

    // The unrelated gate and its block are untouched by all of this.
    const prompt = controller.criticalPrompt() ?? "";
    assert.match(prompt, /CRITICAL REVIEW-GATE WORKSPACE CONFLICT/);
    assert.ok(prompt.includes(GATE_A_PATH) && prompt.includes(GATE_A_REASON), "the owning gate keeps its full detail");
    assert.deepEqual((controller.associations().conflictGates ?? []).map((gate) => gate.executionId), [GATE_A_EXECUTION]);
    assert.equal(sourceMutationCoordinator.blocked(workspaceA).blocked, true, "the owning gate's source-workspace block stays held");
    const gateATask = controller.inspect(GATE_A_EXECUTION, GATE_A_TASK).tasks[0]!;
    assert.equal(gateATask.state, "conflicted", "the gated task's durable state is unchanged");
    assert.equal(gateATask.summary, GATE_A_SUMMARY, "the gated task's durable conflict summary stays canonical");
  } finally {
    await manager.shutdown();
    await manager.detach();
    await rm(base, { recursive: true, force: true });
  }
});

test("#745 a resolved ForceMerge target keeps only its own gate and the controller's real refusal", async () => {
  const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
  const { manager, controller, execute, workspaceA, workspaceB } = await fixture(base);
  const internals = internalsOf(controller);
  const originalRecovery = internals.recoverTaskAssociation.bind(controller);
  try {
    // The target's own workspace is gated as well: only this gate may appear.
    await seedConflict(workspaceB, GATE_B_PATH);
    installGate(controller, {
      executionId: TARGET_EXECUTION,
      taskId: TARGET_TASK,
      sourceRoot: workspaceB,
      paths: [GATE_B_PATH],
      activatedAt: new Date(0).toISOString(),
      manifestPath: join(workspaceB, "gate-b-manifest.json"),
      reason: GATE_B_REASON,
    });
    const forceMerge = execute("SubtasksForceMerge");

    // (1) A resolved target that fails before reaching the workspace.
    const noAnchor = await forceMerge("resolved-target-no-anchor", { executionId: TARGET_EXECUTION, taskId: TARGET_TASK }, undefined, undefined, {});
    assert.equal(noAnchor.isError, true);
    let text = String(noAnchor.content[0].text);
    let sourceWorkspace = JSON.stringify(noAnchor.details.sourceWorkspace);
    assert.match(text, /no durable wave ownership anchor/, "the controller's real refusal is reported");
    assert.match(text, /CRITICAL REVIEW-GATE WORKSPACE CONFLICT/);
    assert.ok(text.includes(GATE_B_PATH) && text.includes(GATE_B_REASON), "the target's own conflict context stays");
    assert.ok(text.includes(RESOLUTION_INSTRUCTION), "the target's own gate keeps its resolution instruction");
    assert.ok(text.includes(workspaceB), "the target's own workspace is named");
    // #834: the advice follows the target's own scoped conflict prompt, not the
    // diagnostic's wording — this refusal names no conflict at all, yet this
    // session owns the gate blocking the target's workspace.
    assert.doesNotMatch(String(noAnchor.details.diagnostic), /conflict/i);
    assertRecoveryAdvice("resolved-target-no-anchor", noAnchor, true);
    assertNoGateALeak("resolved-target failure text", text);
    assertNoGateALeak("resolved-target sourceWorkspace details", sourceWorkspace);
    assertNoGateALeak("resolved-target structured details", JSON.stringify(noAnchor.details));
    assert.equal(noAnchor.details.sourceWorkspace.disposition, "conflicted");
    // The snapshot is read for the exact resolved execution and task only.
    assert.deepEqual(noAnchor.details.executions.map((inspection: any) => inspection.executionId), [TARGET_EXECUTION]);
    assert.deepEqual(noAnchor.details.executions[0].tasks.map((task: any) => task.taskId), [TARGET_TASK]);

    // (2) The resolved target's failure is formatted only after a concurrent Add
    // attaches a sibling to the same execution. The request used execution-only
    // handles (one task existed when the controller resolved it), so those
    // handles are genuinely ambiguous afterwards: re-resolving them would drop
    // the target's gate and snapshot. Durable association recovery is stubbed to
    // a bundle the test releases by hand, so the Add provably lands while the
    // merge is inside the controller (the same seam the shared managed fixture
    // uses); nothing lands either way.
    let insideMerge!: () => void;
    const entered = new Promise<void>((resolve) => { insideMerge = resolve; });
    let releaseMerge!: () => void;
    const held = new Promise<void>((resolve) => { releaseMerge = resolve; });
    internals.recoverTaskAssociation = async (...args: unknown[]) => {
      const task = args[1] as BackgroundTaskRecord;
      task.bundle = {
        version: 1,
        operationId: `op-745-${task.taskId}`,
        waveId: "wave-745",
        taskId: task.taskId,
        waveRoot: task.waveRoot ?? join(base, "wave-745"),
        expectedRevision: 1,
      };
      insideMerge();
      await held;
    };
    internals.groups.get(TARGET_EXECUTION)!.tasks[0]!.waveRoot = join(base, "wave-745");
    const pendingMerge = forceMerge("resolved-target-concurrent-sibling", { executionId: TARGET_EXECUTION }, undefined, undefined, {});
    try {
      assert.equal(
        await Promise.race([
          entered.then(() => "entered"),
          pendingMerge.then(() => "settled"),
        ]),
        "entered",
        "ForceMerge must reach the recovery latch before the concurrent Add",
      );
      await controller.add(TARGET_EXECUTION, [{
        title: "Concurrent sibling",
        instructions: "Synthetic task: do not dispatch.",
        acceptanceCriteria: ["done"],
      }]);
    } finally {
      // Whatever happened above (a rejecting Add, a merge that never parked), the
      // latch is released and the merge settles before teardown: shutdown would
      // otherwise wait forever on a pending merge this test is holding.
      releaseMerge();
      await pendingMerge.catch(() => undefined);
    }
    const refused = await pendingMerge;
    assert.equal(refused.isError, true);
    text = String(refused.content[0].text);
    sourceWorkspace = JSON.stringify(refused.details.sourceWorkspace);
    assert.equal(internals.groups.get(TARGET_EXECUTION)!.tasks.length, 2, "the concurrent Add attached a sibling");
    assert.match(text, /Force-merge refused: the source workspace is blocked by an active conflict gate/, "the original task's refusal is reported verbatim");
    assert.match(text, new RegExp(GATE_B_REASON), "and the resolved target keeps its own gate");
    assert.ok(text.includes(GATE_B_PATH) && !text.includes(GATE_A_PATH), "only the target's gate is rendered in the failure");
    assert.ok(text.includes(RESOLUTION_INSTRUCTION), "the target's own gate keeps its resolution instruction");
    // #834: an own-gate refusal keeps the advice in both surfaces.
    assertRecoveryAdvice("resolved-target-concurrent-sibling", refused, true);
    assert.equal(refused.details.sourceWorkspace.disposition, "conflicted");
    assert.equal(refused.details.failureScope.resolved, true, "the resolved target stays resolved");
    assert.equal(refused.details.failureScope.taskId, TARGET_TASK, "the failure stays scoped to the resolved task");
    assert.deepEqual(refused.details.executions[0].tasks.map((task: any) => task.taskId), [TARGET_TASK], "the sibling task is not pulled into the failure");
    assertNoGateALeak("concurrent-sibling failure text", text);
    assertNoGateALeak("concurrent-sibling sourceWorkspace details", sourceWorkspace);
    assertNoGateALeak("concurrent-sibling structured details", JSON.stringify(refused.details));

    // Both gates and both blocks are intact after every failed merge, and no
    // merge landed.
    const prompt = controller.criticalPrompt() ?? "";
    assert.ok(prompt.includes(GATE_A_PATH) && prompt.includes(GATE_B_PATH), "both session gates stay armed");
    assert.equal(sourceMutationCoordinator.blocked(workspaceA).blocked, true);
    assert.equal(sourceMutationCoordinator.blocked(workspaceB).blocked, true);
    const target = controller.inspect(TARGET_EXECUTION, TARGET_TASK).tasks[0]!;
    assert.equal(target.state, "paused_recoverable", "a refused force-merge never claims a landing");
    assert.deepEqual(target.commands.filter((command) => command.action === "force_merge").map((command) => command.status), ["failed"], "the refusal records exactly one failed command; the earlier no-anchor refusal recorded none");
    assert.match(target.commands.find((command) => command.action === "force_merge")!.error ?? "", /blocked by an active conflict gate/);
  } finally {
    internals.recoverTaskAssociation = originalRecovery;
    await manager.shutdown();
    await manager.detach();
    await rm(base, { recursive: true, force: true });
  }
});

for (const overlap of ["same", "nested"] as const) {
  test(`#745 ForceMerge reports another execution's owned gate on the ${overlap} workspace`, async () => {
    const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
    const { manager, controller, execute, workspaceA, workspaceB } = await fixture(base, { overlap });
    const internals = internalsOf(controller);
    const originalRecovery = internals.recoverTaskAssociation;
    const foreign = new ConflictGateStore();
    try {
      // Use a sibling with a shared prefix to catch string-prefix matching.
      const separateRoot = join(base, "workspace-a-separate");
      const separatePath = "separate-745.txt";
      const foreignPath = "foreign-745.txt";
      await seedConflict(separateRoot, separatePath);
      await seedConflict(workspaceB, foreignPath);
      const separateGate = {
        executionId: "exec-separate-745", taskId: "task-separate-745", sourceRoot: separateRoot,
        paths: [separatePath], activatedAt: new Date(0).toISOString(),
        manifestPath: join(separateRoot, "manifest.json"), reason: "separate-gate-reason-745",
      };
      installGate(controller, separateGate);
      foreign.install({
        ...separateGate, sourceRoot: workspaceB, paths: [foreignPath],
        executionId: "exec-foreign-745", taskId: "task-foreign-745", reason: "foreign-gate-reason-745",
      });

      // Reach the real workspace gate check without creating a worker or checkpoint.
      const target = internals.groups.get(TARGET_EXECUTION)!.tasks[0]!;
      target.waveRoot = join(base, "wave-745");
      internals.recoverTaskAssociation = async () => {
        target.bundle = {
          version: 1, operationId: "op-745", waveId: "wave-745", taskId: TARGET_TASK,
          waveRoot: target.waveRoot!, expectedRevision: 1,
        };
      };
      const ownedBefore = controller.associations().conflictGates;
      const refused = await execute("SubtasksForceMerge")(`overlap-${overlap}`, {
        executionId: TARGET_EXECUTION, taskId: TARGET_TASK,
      });
      assert.equal(refused.isError, true);
      const text = String(refused.content[0].text);
      assert.match(text, /Force-merge refused: the source workspace is blocked by an active conflict gate/);
      // #834: a foreign gate is present too, but this session owns a gate on the
      // same workspace, so the scoped prompt still carries the advice.
      assertRecoveryAdvice(`overlap-${overlap}`, refused, true);
      assert.equal(refused.details.sourceWorkspace.disposition, "conflicted");
      for (const surface of [text, refused.details.sourceWorkspace.instruction as string]) {
        for (const relevant of [GATE_A_EXECUTION, GATE_A_PATH, GATE_A_REASON, RESOLUTION_INSTRUCTION]) {
          assert.ok(surface.includes(relevant), `reports blocking gate context: ${relevant}`);
        }
      }
      for (const surface of [text, JSON.stringify(refused.details)]) {
        assert.doesNotMatch(surface, /(?:separate|foreign)(?:-gate-reason)?-745/);
      }
      assert.deepEqual(refused.details.executions.map((inspection: any) => inspection.executionId), [TARGET_EXECUTION]);
      assert.deepEqual(controller.associations().conflictGates, ownedBefore);
      assert.equal(sourceMutationCoordinator.blocked(workspaceA).blocked, true);
      assert.equal(sourceMutationCoordinator.blocked(separateRoot).blocked, true);
      assert.equal(foreign.size, 1);
    } finally {
      internals.recoverTaskAssociation = originalRecovery;
      foreign.clear();
      await manager.shutdown();
      await manager.detach();
      await rm(base, { recursive: true, force: true });
    }
  });
}

test("#745 SubtasksMarkClean keeps validating every owned gate of the session", async () => {
  const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
  const { manager, controller, execute, workspaceA, workspaceB } = await fixture(base);
  try {
    await seedConflict(workspaceB, GATE_B_PATH);
    installGate(controller, {
      executionId: TARGET_EXECUTION,
      taskId: TARGET_TASK,
      sourceRoot: workspaceB,
      paths: [GATE_B_PATH],
      activatedAt: new Date(0).toISOString(),
      manifestPath: join(workspaceB, "gate-b-manifest.json"),
      reason: GATE_B_REASON,
    });

    // One unresolved target keeps the whole clearance blocked, and every dirty
    // workspace stays named: MarkClean is still session-wide.
    await writeFile(join(workspaceA, GATE_A_PATH), DIFF3, "utf8");
    const blocked = await execute("SubtasksMarkClean")("mark-clean-session-wide", {}, undefined, undefined, {});
    assert.equal(blocked.isError, true);
    const refusal = String(blocked.content[0].text);
    assert.ok(refusal.includes(workspaceA) && refusal.includes(workspaceB), `both dirty roots stay actionable: ${refusal}`);
    assert.equal((controller.associations().conflictGates ?? []).length, 2, "nothing was cleared");

    // With both targets actually resolved, the same call clears both gates.
    await writeFile(join(workspaceA, GATE_A_PATH), "resolved\n", "utf8");
    await writeFile(join(workspaceB, GATE_B_PATH), "resolved\n", "utf8");
    const cleared = await execute("SubtasksMarkClean")("mark-clean-both", {}, undefined, undefined, {});
    assert.equal(cleared.isError, false, JSON.stringify(cleared.content));
    assert.deepEqual(
      [...(cleared.details.paths as string[])].sort(),
      [GATE_A_PATH, GATE_B_PATH].sort(),
      "both owned gates cleared in one session-wide call",
    );
    assert.equal((controller.associations().conflictGates ?? []).length, 0);
    assert.equal(controller.criticalPrompt(), undefined);
    assert.equal(sourceMutationCoordinator.blocked(workspaceA).blocked, false);
    assert.equal(sourceMutationCoordinator.blocked(workspaceB).blocked, false);
  } finally {
    await manager.shutdown();
    await manager.detach();
    await rm(base, { recursive: true, force: true });
  }
});

test("#834 a ForceMerge blocked only by another session's gate keeps retry advice without SubtasksMarkClean", async () => {
  const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
  const { manager, controller, execute, workspaceA, workspaceB } = await fixture(base);
  const internals = internalsOf(controller);
  const originalRecovery = internals.recoverTaskAssociation;
  const foreign = new ConflictGateStore();
  const FOREIGN = {
    executionId: "exec-foreign-834",
    taskId: "task-foreign-834",
    path: "conflicted/FOREIGN-834-CONFLICTED-PATH.txt",
    reason: "FOREIGN-834-REASON: another session's gate blocks this workspace",
  };
  try {
    // Another session arms the only gate on the target's workspace. This session
    // owns no gate there: its gate A blocks a different workspace.
    await seedConflict(workspaceB, FOREIGN.path);
    foreign.install({
      executionId: FOREIGN.executionId,
      taskId: FOREIGN.taskId,
      sourceRoot: workspaceB,
      paths: [FOREIGN.path],
      activatedAt: new Date(0).toISOString(),
      manifestPath: join(workspaceB, "foreign-834-manifest.json"),
      reason: FOREIGN.reason,
    });
    // Reach the real source-workspace gate check without a worker or checkpoint.
    const target = internals.groups.get(TARGET_EXECUTION)!.tasks[0]!;
    target.waveRoot = join(base, "wave-834");
    internals.recoverTaskAssociation = async () => {
      target.bundle = {
        version: 1, operationId: "op-834", waveId: "wave-834", taskId: TARGET_TASK,
        waveRoot: target.waveRoot!, expectedRevision: 1,
      };
    };
    const ownedBefore = controller.associations().conflictGates;
    const refused = await execute("SubtasksForceMerge")("foreign-only-834", {
      executionId: TARGET_EXECUTION, taskId: TARGET_TASK,
    });
    assert.equal(refused.isError, true);
    const text = String(refused.content[0].text);
    // The controller's own refusal, including its retry guidance, is reported.
    assert.match(text, /Force-merge refused: the source workspace is blocked by an active conflict gate held outside this session/);
    assert.match(text, /Retry after that gate is cleared\./);
    assert.match(text, /Recovery guidance:/);
    // That retry is the whole recovery: no resolve-and-clear advice in the
    // rendered block or in `details.recovery`, only the generic Inspect advice.
    assertRecoveryAdvice("foreign-only-834", refused, false);
    assert.equal(refused.details.sourceWorkspace.disposition, "unchanged_or_independently_landed");
    assert.ok(!text.includes("CRITICAL REVIEW-GATE WORKSPACE CONFLICT"), "no conflict prompt is rendered for a gate this session does not own");
    // Disclosure boundary: the refusal stays generic — no foreign gate detail,
    // and no other execution's owned conflict context either.
    for (const surface of [text, JSON.stringify(refused.details)]) {
      for (const marker of [FOREIGN.executionId, FOREIGN.taskId, FOREIGN.path, FOREIGN.reason]) {
        assert.ok(!surface.includes(marker), `the foreign gate's ${marker} stays undisclosed`);
      }
      assertNoGateALeak("foreign-only failure surface", surface);
    }
    // Every gate and block is intact, and nothing landed.
    assert.equal(foreign.size, 1, "the other session's gate is still installed");
    assert.equal(sourceMutationCoordinator.blocked(workspaceB).blocked, true, "the other session's workspace block is still held");
    assert.deepEqual(controller.associations().conflictGates, ownedBefore, "this session's owned gates are untouched");
    assert.equal(sourceMutationCoordinator.blocked(workspaceA).blocked, true, "this session's own gate keeps its block");
    const inspected = controller.inspect(TARGET_EXECUTION, TARGET_TASK).tasks[0]!;
    assert.equal(inspected.state, "paused_recoverable", "a refused force-merge never claims a landing");
    assert.deepEqual(inspected.commands.filter((command) => command.action === "force_merge").map((command) => command.status), ["failed"]);
    assert.match(inspected.commands.find((command) => command.action === "force_merge")!.error ?? "", /held outside this session/);
  } finally {
    internals.recoverTaskAssociation = originalRecovery;
    foreign.clear();
    await manager.shutdown();
    await manager.detach();
    await rm(base, { recursive: true, force: true });
  }
});

test("#834 another action's conflict-bearing refusal keeps its existing recovery advice", async () => {
  const base = await mkdtemp(join(tmpdir(), "prg-force-merge-context-"));
  const { manager, execute } = await fixture(base);
  try {
    // The gated execution A's task is durable-conflicted, so an explicit
    // in-place continuation is refused by its outstanding gate. #834 changes no
    // other action's advice: the diagnostic still yields resolve-and-clear.
    const refused = await execute("SubtasksContinue")("other-action-834", {
      executionId: GATE_A_EXECUTION,
      taskId: GATE_A_TASK,
      inPlace: true,
      instructions: "Synthetic continuation: must be refused by the outstanding gate.",
    });
    assert.equal(refused.isError, true);
    assert.match(String(refused.content[0].text), /has an outstanding landing conflict gate/);
    assertRecoveryAdvice("other-action-834", refused, true);
  } finally {
    await manager.shutdown();
    await manager.detach();
    await rm(base, { recursive: true, force: true });
  }
});
