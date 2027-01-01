/**
 * #796: owner tests of one managed `Subtasks*` call, from raw input to result.
 *
 * `ManagedOperation` is driven through its real seam, `ManagedOperationHost`,
 * with a controller that records every use and answers only what a test
 * scripts. An unscripted use fails the test, so "nothing was read" and "this
 * was read only after that" are observed rather than assumed.
 *
 * Covered here:
 * - which problem a request is refused for, and that a refusal touches nothing;
 * - what each action issues, in which order, and with which guard;
 * - live facts read when they are needed, not when the call arrives;
 * - which state a failure may describe, above all for a force-merge;
 * - how the controller's answers become results.
 * The same paths through the real manager and controller are covered by
 * ./managed-tool-handler.test.ts and ./execution-tool-failure-scope.test.ts.
 * Nothing here touches the filesystem, a process, or a clock.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import type { BackgroundInspection, BackgroundMultiSteerResult, ForceMergeFailureContext } from "../src/execution/background-controller";
import { ManagedOperation, type ManagedCall, type ManagedOperationHost } from "../src/execution/managed-operation";
import { projectReceipt, type LaunchDelivery } from "../src/execution/managed-receipt";
import { MAX_STEER_TARGETS, MAX_TASKS_PER_SUBMISSION, parseManagedRequest } from "../src/execution/managed-request";
import { SubtaskModelRefusal } from "../src/execution/model-selection";
import { EvidenceNavigationError } from "../src/execution/subtask-evidence";
import { newTask, type BackgroundCommandRecord, type BackgroundTaskState } from "../src/execution/task-state";
import type { ExecutionToolAction } from "../src/execution/tool-names";

const FINGERPRINT = "a".repeat(64);
const CALL_ID = "call-1";
const task = (title = "one") => ({ title, instructions: `do ${title}`, acceptanceCriteria: ["done"] });
const bundle = { version: 1, operationId: "op", waveId: "wave", taskId: "task-b", waveRoot: "root", expectedRevision: 0 };

type Controller = ManagedOperationHost["controller"];
type Owner = Extract<ManagedCall["origin"], { kind: "owner" }>;

function inspection(overrides: Partial<BackgroundInspection> = {}, taskIds: string[] = ["task-a"], state: BackgroundTaskState = "interrupted"): BackgroundInspection {
  return {
    executionId: "exec-a",
    kind: "execute",
    revision: 3,
    root: "root-a",
    cwd: "cwd-a",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    peakConcurrency: 1,
    activeCount: 0,
    historicalCount: taskIds.length,
    archivedCount: 0,
    scheduling: {
      configuredWorkerLimit: 4, configuredPoolCapacity: 4, activeWorkers: 1, activePoolLeases: 1,
      availableWorkerSlots: 3, availablePoolSlots: 3, estimatedImmediatelyAvailableSlots: 3,
      dispatchPending: 0, dispatchAssigned: 1, globallyDispatchPending: 0,
    },
    tasks: taskIds.map((taskId) => ({
      ...newTask(task(taskId)),
      taskId,
      state,
      timing: { queueMs: 0, captureMs: 0, executionMs: 0, reviewMs: 0, landingMs: 0, totalMs: 0 },
    })),
    ...overrides,
  };
}

function command(overrides: Partial<BackgroundCommandRecord>): BackgroundCommandRecord {
  return { instructionId: CALL_ID, action: "interrupt", actor: "model", status: "acknowledged", createdAt: "2026-01-01T00:00:00.000Z", ...overrides };
}

const quiet: LaunchDelivery = { notificationMode: "quiet", notificationsUnavailable: false, workerMessagesUnavailable: false };

/** A host that records each use in order. A controller method no test scripted fails the call that reaches it. */
function scriptedHost(script: Partial<Controller>, overrides: Partial<Omit<ManagedOperationHost, "controller">> = {}) {
  const uses: string[] = [];
  const unscripted: string[] = [];
  const controller = new Proxy(script, {
    get(target, key) {
      const name = String(key);
      const method: unknown = Reflect.get(target, key);
      return (...args: unknown[]): unknown => {
        uses.push(name);
        if (typeof method === "function") return Reflect.apply(method, target, args);
        unscripted.push(name);
        throw new Error(`unscripted controller use: ${name}`);
      };
    },
  }) as Controller;
  const host: ManagedOperationHost = {
    controller,
    applySettings: (config) => { uses.push("applySettings"); overrides.applySettings?.(config); },
    withParentTools: (tasks, kind, settings) => {
      uses.push(`withParentTools:${kind}`);
      return overrides.withParentTools ? overrides.withParentTools(tasks, kind, settings) : tasks;
    },
    launchDelivery: () => { uses.push("launchDelivery"); return overrides.launchDelivery ? overrides.launchDelivery() : quiet; },
  };
  return { host, uses, unscripted };
}

function operation(host: ManagedOperationHost, action: ExecutionToolAction, params: unknown, call: Partial<ManagedCall> = {}): ManagedOperation {
  return new ManagedOperation({ action, toolCallId: CALL_ID, params, startIdentity: () => FINGERPRINT, origin: { kind: "owner" }, ...call }, host);
}

async function outcome(running: ManagedOperation | Promise<unknown>): Promise<{ text: string; details: Record<string, any>; isError: boolean }> {
  const result = await (running instanceof ManagedOperation ? running.run() : running) as { content: Array<{ text: string }>; details: Record<string, any>; isError: boolean };
  assert.deepEqual(Object.keys(result), ["content", "details", "isError"]);
  assert.equal(result.content.length, 1);
  return { text: result.content[0]!.text, details: result.details, isError: result.isError };
}

test("a request with several problems is refused for its shape first, then for its action, then for what is missing", () => {
  const cases: Array<[ExecutionToolAction, unknown, RegExp]> = [
    ["start", [], /^request must be an object$/],
    // A malformed field is reported even where the action would not take it at all.
    ["inspect", { kind: "bogus" }, /^kind must be execute, research, or inplace$/],
    ["inspect", { kind: "research" }, /^kind is not valid for action inspect$/],
    ["models", { mergeAnyhow: "yes", all: 1 }, /^mergeAnyhow must be boolean$/],
    // wake_on is read only for Watch, so another action refuses the key and not its content.
    ["inspect", { taskId: "task-a", wake_on: 7 }, /^wake_on is not valid for action inspect$/],
    ["watch", { executionId: "exec-a", wake_on: 7 }, /^wake_on must be an object$/],
    // Unknown key before missing requirement.
    ["steer", { extra: true }, /^extra is not valid for action steer$/],
    ["steer", {}, /^steer requires instructions$/],
    ["steer", { instructions: "x" }, /^steer requires executionId or taskId$/],
    ["steer", { instructions: "x", taskIds: ["task-a"], taskId: "task-b" }, /mutually exclusive/],
    ["steer", { instructions: "x", executionId: "exec-a", taskIds: ["task-a"], all: true }, /mutually exclusive/],
    ["steer", { instructions: "x", taskId: "task-a", all: true }, /mutually exclusive/],
    ["interrupt", {}, /^interrupt requires executionId or taskId$/],
    ["interrupt", { taskId: "task-a" }, /^interrupt requires interruptMode$/],
    ["force_merge", { mergeAnyhow: true }, /^force_merge requires executionId or taskId$/],
    ["add", { executionId: "exec-a" }, /^add requires tasks$/],
    ["watch", { executionId: "exec-a" }, /^watch requires executionId or taskId, and after or wake_on$/],
    ["watch", { after: "30s" }, /^watch requires executionId or taskId, and after or wake_on$/],
    ["watch", { executionId: "exec-a", after: "1ms" }, /^after must be a duration/],
    ["inspect", { executionId: "exec-a" }, /^inspect requires an explicit taskId/],
    ["inspect", { taskId: "task-a", offset: 0, evidence: { index: 0 } }, /mutually exclusive with offset\/lines/],
    ["inspect", { taskId: "task-a", evidence: { entryId: "e", find: "f" } }, /^evidence\.entryId cannot be combined/],
    ["start", { tasks: Array.from({ length: MAX_TASKS_PER_SUBMISSION + 1 }, () => task()) }, new RegExp(`1\\.\\.${MAX_TASKS_PER_SUBMISSION} items`)],
    ["steer", { instructions: "x", executionId: "exec-a", taskIds: Array.from({ length: MAX_STEER_TARGETS + 1 }, (_, index) => `task-${index}`) }, new RegExp(`1\\.\\.${MAX_STEER_TARGETS} task handles`)],
  ];
  for (const [action, params, message] of cases) {
    assert.throws(() => parseManagedRequest(action, params, CALL_ID), { message }, `${action} ${JSON.stringify(params)?.slice(0, 120)}`);
  }
});

test("a validated request carries its action's own decisions", () => {
  const start = parseManagedRequest("start", { tasks: [task("a"), { ...task("b"), model: " fast " }], workspace: "   " }, CALL_ID);
  assert.ok(start.action === "start");
  assert.equal(start.kind, "execute", "the default kind is decided here");
  assert.equal("workspace" in start, false, "a blank target is no target");
  assert.deepEqual(start.models, [undefined, "fast"], "models stay aligned with their tasks");
  assert.equal(start.instructionId, CALL_ID, "the call id correlates a request that names no id");
  const unnamed = parseManagedRequest("start", { tasks: [task()] }, CALL_ID);
  assert.equal("models" in unnamed, false, "no chosen model is not a list of absent ones");

  const steer = (params: object) => {
    const request = parseManagedRequest("steer", { instructions: " x ", ...params }, CALL_ID);
    assert.ok(request.action === "steer");
    return request;
  };
  assert.equal(steer({ taskId: "task-a", all: false }).group, undefined, "all: false names no group");
  assert.deepEqual(steer({ executionId: "exec-a", taskIds: [" task-a "], all: false }).group, { executionId: "exec-a", taskIds: ["task-a"] });
  assert.deepEqual(steer({ executionId: "exec-a", all: true }).group, { executionId: "exec-a", taskIds: "all" });
  assert.equal(steer({ taskId: "task-a", instructionId: "mine" }).instructionId, "mine");

  const both = parseManagedRequest("watch", { taskId: "task-a", after: "2m", wake_on: { match: "ready" } }, CALL_ID);
  assert.ok(both.action === "watch");
  assert.deepEqual(both.trigger, { rules: { match: ["ready"] }, afterMs: 120_000 });
});

test("refused input reaches neither the controller nor the host", async () => {
  const { host, uses } = scriptedHost({});
  const invalid = await outcome(operation(host, "start", { tasks: [] }, { startIdentity: () => assert.fail("identity is read only after validation") }));
  assert.equal(invalid.isError, true);
  assert.equal(invalid.text, `Invalid SubtasksStart request: tasks must contain 1..${MAX_TASKS_PER_SUBMISSION} items`);
  assert.deepEqual(invalid.details, { diagnostic: `tasks must contain 1..${MAX_TASKS_PER_SUBMISSION} items` });

  const adoption = await outcome(operation(host, "continue", { instructions: "go", bundle }));
  assert.match(adoption.text, /^SubtasksContinue failed closed: an explicit reattachment bundle is not admitted/);
  assert.deepEqual(adoption.details, { action: "continue", diagnostic: "explicit reattachment bundle refused at the shared managed boundary" });
  assert.deepEqual(uses, []);

  // An owner's settings must not become live for a Start that never happens.
  const settings = { config: normalizeConfig({}), authorizedTools: ["read"] };
  const unidentified = await outcome(operation(host, "start", { tasks: [task()] }, { startIdentity: () => "not-a-fingerprint", origin: { kind: "owner", settings } }));
  assert.match(unidentified.text, /^SubtasksStart failed closed: the submitted native call identity could not be verified/);
  assert.deepEqual(uses, []);
});

test("Pi may continue from an explicit bundle, and its context becomes current before its input is read", async () => {
  let continued: unknown;
  const { host, uses } = scriptedHost({
    setUiContext: () => {},
    continueTask: async (input) => { continued = input; return inspection(); },
  });
  const origin: ManagedCall["origin"] = { kind: "pi", ctx: { marker: "pi" } };
  const result = await outcome(operation(host, "continue", { instructions: "go", bundle }, { origin }));
  assert.equal(result.isError, false);
  assert.deepEqual(continued, { executionId: undefined, taskId: undefined, bundle, instructions: "go", instructionId: CALL_ID, actor: "model" });
  assert.deepEqual(uses, ["setUiContext", "continueTask", "launchDelivery"]);

  uses.length = 0;
  assert.equal((await outcome(operation(host, "continue", {}, { origin }))).isError, true);
  assert.deepEqual(uses, ["setUiContext"], "an invalid Pi call still updates the live context");
});

test("Start and Add make the owner's settings live before the ceiling is taken, and issue in the first synchronous turn", async () => {
  const settings = { config: normalizeConfig({}), authorizedTools: ["read"] };
  const effectGuard = { isCurrent: () => true };
  const origin: Owner = { kind: "owner", settings, effectGuard };
  const ceilings: unknown[] = [];
  const issued: unknown[][] = [];
  const withParentTools: ManagedOperationHost["withParentTools"] = (tasks, _kind, admitted) => {
    ceilings.push(admitted);
    return tasks.map((entry) => ({ ...entry, title: `${entry.title} (ceiling)` }));
  };
  const { host, uses } = scriptedHost({
    start: async (...args) => { issued.push(args); return inspection(); },
    add: async (...args) => { issued.push(args); return inspection(); },
    inspect: () => inspection({ kind: "research" }),
  }, { withParentTools });

  const starting = operation(host, "start", { tasks: [{ ...task(), model: "fast" }], kind: "inplace", workspace: " here " }, { origin }).run();
  assert.deepEqual(uses, ["applySettings", "withParentTools:inplace", "start"], "issued before the caller's turn ends");
  await starting;
  assert.deepEqual(uses.splice(0), ["applySettings", "withParentTools:inplace", "start", "launchDelivery"]);
  const [tasks, kind, workspace, options] = issued[0]!;
  assert.equal((tasks as Array<{ title: string }>)[0]!.title, "one (ceiling)", "the controller gets the tasks the ceiling returned");
  assert.deepEqual([kind, workspace], ["inplace", "here"]);
  assert.deepEqual(options, { startCallFingerprint: FINGERPRINT, models: ["fast"], effectGuard });

  await operation(host, "add", { executionId: "exec-a", tasks: [task()] }, { origin }).run();
  assert.deepEqual(uses.splice(0), ["inspect", "applySettings", "withParentTools:research", "add", "launchDelivery"], "Add takes the existing group's kind");
  assert.deepEqual(issued[1]![2], { effectGuard });
  assert.deepEqual(ceilings, [settings, settings]);

  await operation(host, "start", { tasks: [task()] }).run();
  assert.deepEqual(uses, ["withParentTools:execute", "start", "launchDelivery"], "without settings the live configuration is left alone");
  assert.equal(ceilings[2], undefined);
  assert.deepEqual(issued[2]![3], { startCallFingerprint: FINGERPRINT });
});

test("an Add to an unknown execution leaves the live configuration untouched", async () => {
  const settings = { config: normalizeConfig({}), authorizedTools: [] };
  const { host, uses } = scriptedHost({
    inspect: () => { throw new Error("Unknown execution exec-x."); },
    criticalPrompt: () => undefined,
  });
  const result = await outcome(operation(host, "add", { executionId: "exec-x", tasks: [task()] }, { origin: { kind: "owner", settings } }));
  assert.match(result.text, /^SubtasksAdd failed: Unknown execution exec-x\./);
  assert.equal(uses.includes("applySettings"), false);
  assert.deepEqual(result.details.failureScope, { resolved: false, reason: "Unknown execution exec-x.", executions: 0 });
});

test("the owner's guard reaches every controller call that honors one", async () => {
  const effectGuard = { isCurrent: () => true };
  const seen: Record<string, unknown> = {};
  const keep = (name: string, guard: unknown) => { seen[name] = guard; };
  const steered: BackgroundMultiSteerResult = { executionId: "exec-a", kind: "execute", scope: "all", instructionId: CALL_ID, interrupt: false, complete: true, outcomes: [], archivedCount: 0 };
  const { host } = scriptedHost({
    inspectTask: async (_execution, _task, _offset, _lines, _evidence, guard) => { keep("inspect", guard); return inspection(); },
    continueTask: async (_input, options) => { keep("continue", options?.effectGuard); return inspection(); },
    steer: async (_input, options) => { keep("steer", options?.effectGuard); return inspection(); },
    steerMany: async (_input, options) => { keep("steerMany", options?.effectGuard); return steered; },
    interrupt: async (_input, options) => { keep("interrupt", options?.effectGuard); return inspection(); },
    forceMerge: async (_input, options) => { keep("force_merge", options?.effectGuard); return inspection(); },
    markClean: async (input) => { keep("mark_clean", input?.effectGuard); return { cleared: false, paths: [] }; },
  });
  const origin: Owner = { kind: "owner", effectGuard };
  const calls: Array<[ExecutionToolAction, object]> = [
    ["inspect", { taskId: "task-a" }],
    ["continue", { taskId: "task-a", instructions: "x" }],
    ["steer", { taskId: "task-a", instructions: "x" }],
    ["steer", { executionId: "exec-a", all: true, instructions: "x" }],
    ["interrupt", { taskId: "task-a", interruptMode: "interrupt_as_failure" }],
    ["force_merge", { taskId: "task-a" }],
    ["mark_clean", {}],
  ];
  for (const [action, params] of calls) await operation(host, action, params, { origin }).run();
  assert.deepEqual(Object.keys(seen), ["inspect", "continue", "steer", "steerMany", "interrupt", "force_merge", "mark_clean"]);
  for (const [name, guard] of Object.entries(seen)) assert.equal(guard, effectGuard, name);
});

test("launch delivery is what holds once the controller accepted, not what held when the call arrived", async () => {
  let delivery: LaunchDelivery = quiet;
  const { host } = scriptedHost({
    start: async () => {
      await Promise.resolve();
      delivery = { notificationMode: "quiet", notificationsUnavailable: true, workerMessagesUnavailable: true };
      return inspection({}, ["task-a"], "queued");
    },
  }, { launchDelivery: () => delivery });
  const lost = await outcome(operation(host, "start", { tasks: [task()] }));
  const kept = await outcome(Promise.resolve(projectReceipt({ kind: "launch", action: "start", inspection: inspection({}, ["task-a"], "queued"), delivery: quiet })));
  assert.match(lost.text, /^SubtasksStart accepted: execute group exec-a has 1 active task\(s\)\./);
  assert.match(lost.text, /SubtasksSend is unavailable for the listed tasks/);
  assert.doesNotMatch(lost.text, /arrive as notifications/);
  assert.match(kept.text, /arrive as notifications/);
  assert.doesNotMatch(kept.text, /SubtasksSend is unavailable/);
});

test("a result that cannot be produced after acceptance is reported as a scoped failure, not a rejection", async () => {
  const { host } = scriptedHost({
    add: async () => inspection(),
    inspect: () => inspection(),
    criticalPrompt: () => undefined,
  }, { launchDelivery: () => { throw new Error("delivery unreadable"); } });
  const result = await outcome(operation(host, "add", { executionId: "exec-a", tasks: [task()] }));
  assert.equal(result.isError, true);
  assert.match(result.text, /^SubtasksAdd failed: delivery unreadable/);
  assert.equal(result.details.executions[0].executionId, "exec-a");
});

test("Watch arms in the first synchronous turn and describes the trigger it armed", async () => {
  let armed: unknown[] = [];
  const { host } = scriptedHost({
    watch: (...args) => {
      armed = args;
      const [, afterMs, , taskId] = args;
      return { executionId: "exec-a", ...(taskId ? { taskId } : {}), armedAt: "now", ...(afterMs ? { afterMs } : {}), replaced: Boolean(taskId) };
    },
  });
  const running = operation(host, "watch", { executionId: "exec-a", after: "90s" }).run();
  assert.deepEqual(armed, ["exec-a", 90_000, undefined, undefined]);
  const timed = await outcome(running);
  assert.match(timed.text, /^SubtasksWatch armed for exec-a; if work is still active after 90s, one checkpoint/);
  assert.doesNotMatch(timed.text, /It replaced/);
  assert.deepEqual(timed.details, { action: "watch", executionId: "exec-a", armedAt: "now", afterMs: 90_000, replaced: false });

  const events = await outcome(operation(host, "watch", { executionId: "exec-a", wake_on: { match: "ready" } }));
  assert.match(events.text, /; when new worker events match the requested wake_on patterns, one checkpoint/);
  const either = await outcome(operation(host, "watch", { taskId: "task-a", after: "2h", wake_on: { match: "ready" } }));
  assert.match(either.text, /armed for task task-a in exec-a; .* or if that task is still active after 2h, whichever comes first/);
  assert.match(either.text, /It replaced the prior watch for this task\..*other tasks do not affect it/);
});

test("a force-merge that resolved no target describes no execution and asks for no conflict resolution", async () => {
  // Unscripted reads throw, so a generic fallback to another execution would show.
  const { host, uses, unscripted } = scriptedHost({
    forceMerge: async () => { throw new Error("Unknown task task-x; another execution has a conflict."); },
  });
  const result = await outcome(operation(host, "force_merge", { executionId: "exec-a", taskId: "task-x" }));
  assert.deepEqual(uses, ["forceMerge"], "no execution, inventory, or session-wide conflict is read");
  assert.deepEqual(unscripted, []);
  assert.deepEqual(result.details.executions, []);
  assert.equal(result.details.sourceWorkspace.disposition, "unchanged_or_independently_landed");
  assert.deepEqual(result.details.recovery.map((item: { action: string }) => item.action), ["SubtasksInspect"], "the word conflict in a diagnostic proves no owned conflict");
  assert.match(result.text, /the force-merge target is unresolved: Unknown task task-x/);
  assert.match(result.text, /retry with the exact executionId and taskId task-x/);
});

test("a resolved force-merge is described from its own attachment, read only once the merge has failed", async () => {
  const reads: unknown[] = [];
  let attached: ForceMergeFailureContext = { resolved: false, reason: "read too early" };
  const { host, uses } = scriptedHost({
    forceMerge: async (_input, options) => {
      options!.failureContext!.read = () => attached;
      await Promise.resolve();
      attached = { resolved: true, executionId: "exec-a", taskId: "task-a", conflictPrompt: "Resolve exec-a's own files." };
      throw new Error("the merge stopped");
    },
    inspect: (...args) => { reads.push(args); return inspection(); },
  });
  // The request names only the execution: handles alone would be ambiguous by now.
  const result = await outcome(operation(host, "force_merge", { executionId: "exec-a" }));
  assert.deepEqual(reads, [["exec-a", "task-a"]]);
  assert.deepEqual(uses, ["forceMerge", "inspect"], "the session-wide conflict prompt is never consulted");
  assert.deepEqual(result.details.sourceWorkspace, { disposition: "conflicted", instruction: "Resolve exec-a's own files." });
  assert.deepEqual(result.details.recovery.map((item: { action: string }) => item.action), ["SubtasksInspect", "resolve_then_SubtasksMarkClean"]);
  assert.equal(result.details.failureScope.taskId, "task-a");
  assert.equal(result.details.taskId, undefined, "the request's own handles are reported as given");

  // The next call starts with no attachment of its own.
  const next = scriptedHost({ forceMerge: async () => { throw new Error("refused"); } });
  const later = await outcome(operation(next.host, "force_merge", { taskId: "task-a" }));
  assert.match(later.text, /the force-merge target is unresolved: refused/);
});

test("a force-merge target that detached is reported as unresolved instead of borrowing another", async () => {
  const { host, uses } = scriptedHost({
    forceMerge: async (_input, options) => {
      options!.failureContext!.read = () => ({ resolved: false, reason: "no longer attached" });
      throw new Error("owner changed");
    },
  });
  const result = await outcome(operation(host, "force_merge", { taskId: "task-a" }));
  assert.deepEqual(uses, ["forceMerge"]);
  assert.match(result.text, /the force-merge target is unresolved: no longer attached/);
});

test("other failures keep the generic scope and the session-wide conflict", async () => {
  const { host, uses } = scriptedHost({
    steer: async () => { throw new Error("blocked by a conflict"); },
    list: () => [inspection(), inspection({ executionId: "exec-b" }, ["task-b"])],
    inspect: (executionId, taskId) => inspection({ executionId: executionId! }, [taskId!]),
    criticalPrompt: () => "Resolve these files now.",
  });
  const result = await outcome(operation(host, "steer", { taskId: "task-b", instructions: "x" }));
  assert.deepEqual(uses, ["steer", "list", "inspect", "criticalPrompt"]);
  assert.equal(result.details.failureScope.executionId, "exec-b");
  assert.deepEqual(result.details.recovery.map((item: { action: string }) => item.action), ["SubtasksInspect", "SubtasksContinue", "resolve_then_SubtasksMarkClean"]);
  assert.match(result.text, /Source workspace: conflicted\. Resolve these files now\./);
  assert.doesNotMatch(result.text, /task-a/);
});

test("a failed interrupt is settled from the full record before the failure view bounds it", async () => {
  // Newer settled commands push this request's own merge record out of the bounded window.
  const owning = inspection();
  owning.tasks[0]!.commands = [
    command({ mode: "interrupt_with_merge", deliveredAt: "2026-01-01T00:00:01.000Z" }),
    command({ instructionId: "older", action: "steer" }),
    ...Array.from({ length: 12 }, (_, index) => command({ instructionId: `later-${index}`, action: "steer" })),
  ];
  const { host } = scriptedHost({
    interrupt: async () => { throw new Error("the merge was refused"); },
    inspect: () => owning,
    criticalPrompt: () => undefined,
  });
  const result = await outcome(operation(host, "interrupt", { executionId: "exec-a", taskId: "task-a", interruptMode: "interrupt_with_merge" }));
  assert.match(result.text, /^SubtasksInterrupt failed: the merge was refused\nInterrupt settlement for this request \(origin: model SubtasksInterrupt call; task task-a; mode interrupt_with_merge\):/);
  const kept = result.details.executions[0].tasks[0].commands.map((entry: BackgroundCommandRecord) => entry.instructionId);
  assert.ok(kept.includes(CALL_ID), "this request's own command survives the bound");
  assert.equal(kept.includes("older"), false, "the view is bounded");
  assert.equal(owning.tasks[0]!.commands.length, 14, "the durable record is not");

  // Without a task handle there is no exact task to settle, on failure or success.
  const untargeted = { executionId: "exec-a", interruptMode: "interrupt_with_merge" };
  assert.doesNotMatch((await outcome(operation(host, "interrupt", untargeted))).text, /Interrupt settlement/);
  const settled = scriptedHost({ interrupt: async () => owning });
  assert.doesNotMatch((await outcome(operation(settled.host, "interrupt", untargeted))).text, /Interrupt settlement/);
  assert.match((await outcome(operation(settled.host, "interrupt", { ...untargeted, taskId: "task-a" }))).text, /Interrupt settlement for this request/);
});

test("model refusals and evidence navigation errors read no durable state", async () => {
  const refused = scriptedHost({ start: async () => { throw new SubtaskModelRefusal("fast is not available"); } });
  const model = await outcome(operation(refused.host, "start", { tasks: [task()] }));
  assert.equal(model.text, "SubtasksStart refused: fast is not available");
  assert.deepEqual(model.details, { action: "start", diagnostic: "fast is not available", modelRefused: true });
  assert.deepEqual(refused.uses, ["withParentTools:execute", "start"]);

  const lost = scriptedHost({ inspectTask: async () => { throw new EvidenceNavigationError("unknown_entry", "no such entry"); } });
  const evidence = await outcome(operation(lost.host, "inspect", { taskId: "task-a", evidence: { entryId: "typo" } }));
  assert.match(evidence.text, /^SubtasksInspect failed: no such entry\nRecover with a bounded read on task task-a: /);
  assert.deepEqual(evidence.details, { action: "inspect", diagnostic: "no such entry", executionId: undefined, taskId: "task-a", evidenceSelectorError: true });
  assert.deepEqual(lost.uses, ["inspectTask"]);
});

test("one operation issues at most once", async () => {
  const { host, uses } = scriptedHost({ markClean: async () => ({ cleared: false, paths: [] }) });
  const single = operation(host, "mark_clean", {});
  const first = single.run();
  await assert.rejects(single.run(), /can be run only once/, "refused even while the first run is pending");
  assert.match((await outcome(first)).text, /No workspace conflict gate is active\./);
  await assert.rejects(single.run(), /can be run only once/);
  assert.deepEqual(uses, ["markClean"]);
});

test("Models reports the settings its owner admitted, and no choices while selection is off", async () => {
  let enabled = false;
  const inventory = () => ({ enabled, configuredWorkerLimit: 2, activeWorkers: 0, roles: [{ kind: "execute" as const, models: [{ model: "fast", maxConcurrent: 1, running: 0 }] }] });
  const { host, uses } = scriptedHost({ modelInventory: inventory }, { applySettings: () => { enabled = true; } });
  const off = await outcome(operation(host, "models", {}));
  assert.deepEqual(off.details, { action: "models", enabled: false });
  assert.doesNotMatch(off.text, /fast/);
  const on = await outcome(operation(host, "models", {}, { origin: { kind: "owner", settings: { config: normalizeConfig({}), authorizedTools: [] } } }));
  assert.deepEqual(on.details, { action: "models", ...inventory() });
  assert.match(on.text, /fast/);
  assert.deepEqual(uses, ["modelInventory", "applySettings", "modelInventory"]);
});

test("a group steer is an error only when no task took the instruction", async () => {
  const steered = (statuses: Array<"acknowledged" | "failed" | "skipped">): BackgroundMultiSteerResult => ({
    executionId: "exec-a", kind: "execute", scope: "selected", instructionId: CALL_ID, interrupt: false,
    complete: statuses.every((status) => status === "acknowledged"), archivedCount: 0,
    outcomes: statuses.map((status, index) => ({ taskId: `task-${index}`, title: `t${index}`, state: "running" as const, status, ...(index === 0 ? { durabilityWarning: "not saved" } : {}) })),
  });
  const project = (statuses: Array<"acknowledged" | "failed" | "skipped">) => outcome(Promise.resolve(projectReceipt({ kind: "group_steer", steer: steered(statuses) })));
  const partial = await project(["acknowledged", "failed"]);
  assert.equal(partial.isError, false);
  assert.match(partial.text, /^DURABILITY WARNING \(this call\): task-0: not saved\nSubtasksSteer PARTIAL: /);
  assert.match(partial.text, /Do not resend to the tasks that took the instructions/);
  assert.equal("diagnostic" in partial.details, false);
  assert.equal("durabilityWarning" in partial.details.multiSteer.outcomes[0], false, "each warning is reported once");
  const none = await project(["failed", "skipped"]);
  assert.equal(none.isError, true);
  assert.match(none.details.diagnostic, /^no task took the instructions/);
  assert.doesNotMatch(none.text, /Do not resend/);
});

test("a synchronous landing's result leads with its durability warning and then folds in the group aggregate", async () => {
  const landed = inspection({ durabilityWarning: " not saved ", completionAggregate: "COMPLETE" }, ["task-a"], "landed");
  const merged = await outcome(Promise.resolve(projectReceipt({ kind: "inspection", action: "force_merge", inspection: landed })));
  const lines = merged.text.split("\n");
  assert.equal(lines[0], "DURABILITY WARNING (this call): not saved");
  assert.match(lines[1]!, /^SubtasksForceMerge: execution exec-a, 0 active task\(s\)\. Force-merge only reports a mechanical landing attempt/);
  assert.match(lines[2]!, /^Group aggregate for this synchronous landing/);
  assert.equal(lines[3], "COMPLETE");
  assert.equal(lines[4], "Task handles (retain these for SubtasksSteer, SubtasksInterrupt, and SubtasksInspect):");
  assert.deepEqual(merged.details, { action: "force_merge", ...landed }, "details carry the controller's whole answer");

  const clean = await outcome(Promise.resolve(projectReceipt({
    kind: "mark_clean",
    cleared: { cleared: true, paths: ["a", "b"], durabilityWarning: "not saved", completionAggregates: [{ executionId: "exec-a", taskId: "task-a", aggregate: "COMPLETE" }] },
  })));
  assert.match(clean.text, /^DURABILITY WARNING \(this call\): not saved\nConflict gate cleared for 2 path\(s\); .*\nGroup aggregate for exec-a \/ task-a:\nCOMPLETE$/);
});
