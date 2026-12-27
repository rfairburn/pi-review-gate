import assert from "node:assert/strict";
import test from "node:test";
import {
  EFFECT_GUARD_STEER_REVOKED,
  MULTI_STEER_ACKNOWLEDGEMENT_WAIT_MS,
  type BackgroundExecutionController,
  type BackgroundExecutionGroup,
  type BackgroundFaultHooks,
} from "../src/execution/background-controller";
import type { BackgroundTaskRecord } from "../src/execution/task-state";
import { INLINE_SETTLED_TASK_LIMIT, MAX_UNSETTLED_TASKS_PER_EXECUTION } from "../src/execution/background-group-store";
import { renderSubtaskResultCollapsed } from "../src/execution/subtask-result-collapsed";
import { renderSubtaskResultExpanded } from "../src/execution/subtask-result-expanded";
import { codexRelayToolTimeoutMs } from "../src/session-host/native-mcp-relay";
import { projectClaudeManagedToolInput, projectClaudeManagedToolResult } from "../src/session-host/native-review-managed-evidence";
import type { ExecutorInteractionAcknowledgement, ExecutorSteerOptions } from "../src/execution/types";
import { settleOldestUnsettled, waitFor } from "./helpers/background-controller-fixtures";
import { assertManagedEnvelope, managedToolFixture, queuedTask, type ManagedToolFixture } from "./managed-tool-fixtures";

// #1371: one SubtasksSteer call for several tasks of an execution group. The
// manager, controller, persistence, and result shaping are real; tasks never
// dispatch, and live workers are simulated at the executor transport.

type Delivery = { taskId: string; instructions: string; options?: ExecutorSteerOptions };
type Transport = (instructions: string, instructionId: string, options?: ExecutorSteerOptions) => Promise<ExecutorInteractionAcknowledgement>;

async function groupOf(titles: string[]) {
  const fixture = await managedToolFixture();
  const controller = (fixture.manager as unknown as { controller: BackgroundExecutionController }).controller;
  const internals = controller as unknown as { groups: Map<string, BackgroundExecutionGroup>; runtimes: Map<string, unknown> };
  const started = await fixture.piExecute("SubtasksStart")("start", { tasks: titles.map(queuedTask) }, undefined, undefined, {});
  assert.equal(started.isError, false, JSON.stringify(started.content));
  const group = internals.groups.get(started.details.executionId)!;
  const deliveries: Delivery[] = [];
  return {
    fixture, controller, group, deliveries,
    executionId: group.executionId,
    task: (index: number): BackgroundTaskRecord => group.tasks[index]!,
    ids: (...indexes: number[]) => indexes.map((index) => group.tasks[index]!.taskId),
    /** Gives a task a live executor turn whose transport records what it was sent. */
    run(index: number, transport?: Transport, steerable = true) {
      const task = group.tasks[index]!;
      task.state = "running";
      internals.runtimes.set(task.taskId, { control: {
        adapter: "simulated", generation: task.generation, capabilities: { steer: steerable, interrupt: true },
        steer: async (instructions: string, instructionId: string, options?: ExecutorSteerOptions) => {
          deliveries.push({ taskId: task.taskId, instructions, ...(options ? { options } : {}) });
          return transport ? transport(instructions, instructionId, options) : { status: "acknowledged", message: "accepted" };
        },
        interrupt: async () => ({ status: "acknowledged", message: "unused" }),
      } });
      return task;
    },
    steer: (params: Record<string, unknown>, id = "steer-call") => fixture.piExecute("SubtasksSteer")(id, params, undefined, undefined, {}),
    async close() {
      controller.setFaultHooks(undefined);
      for (const task of group.tasks) {
        if (internals.runtimes.delete(task.taskId)) task.state = "queued";
      }
      await fixture.dispose();
    },
  };
}

const steersOf = (task: BackgroundTaskRecord) => task.commands.filter((command) => command.action === "steer");
const statusesOf = (result: Record<string, any>) => result.details.multiSteer.outcomes.map((outcome: { status: string }) => outcome.status);

test("taskIds steers only the selected tasks with one instruction each", async () => {
  const h = await groupOf(["a", "b", "c"]);
  try {
    for (const index of [0, 1, 2]) h.run(index);
    const [first, third] = h.ids(0, 2);
    const result = await h.steer({ executionId: h.executionId, taskIds: [first, third, first], instructions: "use the new interface", interrupt: true });
    assertManagedEnvelope(result, false);
    assert.deepEqual(h.deliveries, [first, third].map((taskId) => ({ taskId, instructions: "use the new interface", options: { interrupt: true } })));
    assert.deepEqual(statusesOf(result), ["acknowledged", "acknowledged"]);
    assert.equal(result.details.multiSteer.complete, true);
    assert.equal(steersOf(h.task(1)).length, 0, "the unselected task is untouched");
    assert.match(result.content[0].text, /^SubtasksSteer: execution \S+, selected tasks — 2 acknowledged\./);
    assert.doesNotMatch(result.content[0].text, /PARTIAL|Do not resend/);
  } finally {
    await h.close();
  }
});

test("all: true steers live and queued tasks, skips finished and stopped ones, and leaves later tasks alone", async () => {
  const h = await groupOf(["live", "queued", "landed", "stopped"]);
  try {
    h.run(0);
    h.task(2).state = "landed";
    h.task(3).state = "paused_recoverable";
    const result = await h.steer({ executionId: h.executionId, all: true, instructions: "everyone" });
    assertManagedEnvelope(result, false);
    assert.deepEqual(h.deliveries, [{ taskId: h.task(0).taskId, instructions: "everyone" }], "no interrupt unless requested");
    assert.deepEqual(statusesOf(result), ["acknowledged", "queued", "skipped", "skipped"]);
    assert.deepEqual(steersOf(h.task(1)).map(({ text, status }) => ({ text, status })), [{ text: "everyone", status: "queued" }]);
    assert.equal(steersOf(h.task(2)).length + steersOf(h.task(3)).length, 0, "skipped tasks get no command record");
    assert.match(result.content[0].text, /already finished \(landed\)/);
    assert.match(result.content[0].text, /^SubtasksSteer PARTIAL/, "a stopped task missed the instruction");
    assert.match(result.content[0].text, /stopped \(paused_recoverable\): use SubtasksContinue/);
    h.task(3).state = "conflicted";
    const conflicted = await h.steer({ executionId: h.executionId, all: true, instructions: "again" }, "conflicted-call");
    assert.match(conflicted.content[0].text, /stopped \(conflicted\): .*SubtasksMarkClean/);
    h.task(3).state = "landed";
    h.deliveries.length = 0;
    const finished = await h.steer({ executionId: h.executionId, all: true, instructions: "stop and read", interrupt: true }, "finished-call");
    assert.match(finished.content[0].text, /^SubtasksSteer: .*2 skipped/, "finished tasks alone are not a partial delivery");
    assert.deepEqual(h.deliveries, [{ taskId: h.task(0).taskId, instructions: "stop and read", options: { interrupt: true } }]);

    await h.fixture.piExecute("SubtasksAdd")("add", { executionId: h.executionId, tasks: [queuedTask("late")] }, undefined, undefined, {});
    assert.equal(h.group.tasks.length, 5);
    assert.equal(steersOf(h.task(4)).length, 0);
  } finally {
    await h.close();
  }
});

test("one worker's failure neither hides nor withdraws the other deliveries", async () => {
  const h = await groupOf(["refuses", "accepts", "finished"]);
  try {
    h.run(0, async () => ({ status: "failed", message: "turn interruption is unsupported" }));
    h.run(1);
    h.task(2).state = "landed";
    const result = await h.steer({ executionId: h.executionId, taskIds: h.ids(0, 1, 2), instructions: "go", interrupt: true });
    assertManagedEnvelope(result, false, "a partial delivery is not a failed call");
    assert.deepEqual(statusesOf(result), ["failed", "acknowledged", "skipped"]);
    assert.equal(result.details.multiSteer.complete, false);
    const text = result.content[0].text as string;
    assert.match(text, /^SubtasksSteer PARTIAL: .* — 1 acknowledged, 1 failed, 1 skipped\./);
    assert.match(text, /· failed · running\n  turn interruption is unsupported/);
    assert.match(text, /Do not resend to the tasks that took the instructions/);
  } finally {
    await h.close();
  }
});

test("a multi-task steer that no task takes is an error naming every reason", async () => {
  const h = await groupOf(["refuses", "finished"]);
  try {
    h.run(0, async () => { throw new Error("transport lost"); });
    h.task(1).state = "landed";
    const result = await h.steer({ executionId: h.executionId, all: true, instructions: "go" });
    assertManagedEnvelope(result, true);
    assert.deepEqual(statusesOf(result), ["failed", "skipped"]);
    assert.match(result.content[0].text, /^SubtasksSteer failed: no task .*transport lost.*already finished/s);
    assert.match(result.details.diagnostic, /1 failed, 1 skipped/);
  } finally {
    await h.close();
  }
});

test("invalid multi-task targets are refused before any task is steered", async () => {
  const h = await groupOf(["a", "b"]);
  try {
    h.run(0);
    h.run(1);
    const { executionId } = h;
    const [first, second] = h.ids(0, 1);
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ executionId, taskIds: [first, "task-missing"] }, /Unknown task\(s\) in execution .*task-missing\. No task was steered/],
      [{ executionId, taskId: first, taskIds: [second] }, /mutually exclusive/],
      [{ executionId, taskId: first, all: true }, /mutually exclusive/],
      [{ executionId, taskIds: [first], all: true }, /mutually exclusive/],
      [{ taskIds: [first] }, /requires? executionId/],
      [{ all: true }, /requires? executionId/],
      [{ executionId: "exec-missing", all: true }, /Unknown execution group/],
      [{ executionId, taskIds: [] }, /taskIds must contain 1\.\.128/],
      [{ executionId, all: "yes" }, /all must be boolean/],
      // Naming no target is still ambiguous, never a broadcast.
      [{ executionId }, /Task target is ambiguous/],
      [{ executionId, all: false }, /Task target is ambiguous/],
    ];
    for (const [target, message] of refused) {
      const result = await h.steer({ ...target, instructions: "go" });
      assert.equal(result.isError, true, JSON.stringify(target));
      assert.match(result.content[0].text, message, JSON.stringify(target));
    }
    assert.equal(h.deliveries.length, 0);
    assert.equal(steersOf(h.task(0)).length + steersOf(h.task(1)).length, 0);
  } finally {
    await h.close();
  }
});

test("single-task steering keeps its result and still fails for a finished task", async () => {
  const h = await groupOf(["a", "b"]);
  try {
    h.run(0);
    h.task(1).state = "landed";
    const [first, second] = h.ids(0, 1);
    const result = await h.steer({ executionId: h.executionId, taskId: first, all: false, instructions: "only you" });
    assertManagedEnvelope(result, false);
    assert.equal(result.details.multiSteer, undefined);
    assert.deepEqual(result.details.tasks.map((task: BackgroundTaskRecord) => task.taskId), [first]);
    assert.deepEqual(h.deliveries, [{ taskId: first, instructions: "only you" }]);
    const finished = await h.steer({ executionId: h.executionId, taskId: second, instructions: "too late" }, "late-call");
    assert.equal(finished.isError, true);
    assert.equal(steersOf(h.task(1))[0]?.status, "failed");
  } finally {
    await h.close();
  }
});

test("repeating a multi-task steer with the same instructionId never resends it", async () => {
  const h = await groupOf(["a", "b"]);
  try {
    h.run(0);
    h.run(1);
    const params = { executionId: h.executionId, all: true, instructions: "once", instructionId: "decision-1" };
    await h.steer(params, "first-call");
    const repeated = await h.steer(params, "second-call");
    assert.deepEqual(statusesOf(repeated), ["acknowledged", "acknowledged"]);
    assert.equal(h.deliveries.length, 2);
    assert.equal(steersOf(h.task(0)).length, 1);

    // An id that already names another kind of command is never reported as this steer.
    h.task(0).commands.push({ instructionId: "continue-1", action: "continue", actor: "model", status: "acknowledged", createdAt: new Date().toISOString() });
    const reused = await h.steer({ ...params, instructionId: "continue-1" }, "reused-call");
    assert.equal(reused.isError, true);
    assert.match(reused.content[0].text, /already names a continue command.*No task was steered/);
    assert.equal(h.deliveries.length, 2);
  } finally {
    await h.close();
  }
});

test("a worker that cannot take live steering stays queued, and one that never answers does not hold back the rest", async () => {
  const h = await groupOf(["answers", "busy", "silent"]);
  let answer!: (acknowledgement: ExecutorInteractionAcknowledgement) => void;
  try {
    h.run(0);
    h.run(1, undefined, false);
    h.run(2, () => new Promise((resolve) => { answer = resolve; }));
    const result = await h.controller.steerMany(
      { executionId: h.executionId, taskIds: "all", instructions: "go", instructionId: "bounded", actor: "model" },
      { acknowledgementWaitMs: 2_000 },
    );
    assert.deepEqual(result.outcomes.map(({ status }) => status), ["acknowledged", "queued", "delivered"]);
    assert.match(result.outcomes[2]!.detail!, /no acknowledgement is recorded yet/);
    assert.equal(result.complete, true);
    // Codex drops a call at its relay limit; the partial result must beat it.
    assert.ok(MULTI_STEER_ACKNOWLEDGEMENT_WAIT_MS <= codexRelayToolTimeoutMs("SubtasksSteer", {}) / 2);
    answer({ status: "acknowledged", message: "finally" });
    await waitFor(() => steersOf(h.task(2))[0]?.status === "acknowledged");
  } finally {
    answer?.({ status: "acknowledged", message: "teardown" });
    await h.close();
  }
});

test("a multi-task steer that cannot be saved is sent to nobody, and an unrecorded acknowledgement is warned about", async () => {
  const h = await groupOf(["a", "b"]);
  try {
    h.run(0);
    h.run(1);
    const failSave = (when: () => boolean): BackgroundFaultHooks => ({ save() { if (when()) throw new Error("ENOSPC writing execution.json"); } });
    h.controller.setFaultHooks(failSave(() => true));
    const unsaved = await h.steer({ executionId: h.executionId, all: true, instructions: "unsaved" }, "unsaved-call");
    assertManagedEnvelope(unsaved, true);
    assert.deepEqual(statusesOf(unsaved), ["failed", "failed"]);
    assert.match(unsaved.content[0].text, /Steering not sent: .*ENOSPC/);
    assert.equal(h.deliveries.length, 0);

    h.controller.setFaultHooks(failSave(() => h.group.tasks.every((task) => task.commands.at(-1)?.status === "acknowledged")));
    const warned = await h.steer({ executionId: h.executionId, all: true, instructions: "delivered" }, "warned-call");
    assertManagedEnvelope(warned, false);
    assert.deepEqual(statusesOf(warned), ["acknowledged", "acknowledged"]);
    assert.match(warned.details.durabilityWarning, /delivered, not durably recorded.*ENOSPC/);
    assert.match(warned.content[0].text, /Do not resend/);
    assert.equal(h.deliveries.length, 2);
  } finally {
    await h.close();
  }
});

test("a selected task that finished long ago is skipped, and a caller revoked during its lookup steers nobody", async () => {
  const h = await groupOf(["live", ...Array.from({ length: INLINE_SETTLED_TASK_LIMIT + 1 }, (_, index) => `old ${index}`)]);
  try {
    // Hold the live task out of the settling helper's reach.
    const live = h.run(0);
    const old = h.task(1).taskId;
    h.group.tasks.push(h.group.tasks.shift()!);
    for (let index = 0; index <= INLINE_SETTLED_TASK_LIMIT; index += 1) await settleOldestUnsettled(h.controller, h.executionId, String(index));
    assert.ok(!h.group.tasks.some((task) => task.taskId === old), "the oldest finished task is held only in the archive");
    const params = { executionId: h.executionId, taskIds: [old, live.taskId], instructions: "go" };

    // The guard is current on entry and revoked by the time the lookup is over.
    let checks = 0;
    const revoked = await h.fixture.shared("steer", {
      resolveCall: () => ({ params, effectGuard: { isCurrent: () => ++checks === 1 } }),
    }).invoke({ toolCallId: "revoked-call" });
    assert.equal(revoked.isError, true);
    assert.ok(revoked.content[0].text.includes(EFFECT_GUARD_STEER_REVOKED));
    assert.equal(checks, 2);
    assert.equal(h.deliveries.length + steersOf(live).length, 0);

    const selected = await h.steer(params);
    assertManagedEnvelope(selected, false);
    assert.deepEqual(statusesOf(selected), ["skipped", "acknowledged"]);
    // A repeated call reports what an archived task recorded, not a fresh skip.
    const recorded = h.group.tasks.find((task) => task.state === "landed")!;
    recorded.commands.push({ instructionId: "earlier", action: "steer", actor: "model", text: "go", status: "acknowledged", createdAt: new Date().toISOString() });
    // Listing the first archived id evicts the second one during its lookup.
    const internals = h.controller as unknown as { loadArchivedTask(group: BackgroundExecutionGroup, taskId: string): Promise<unknown> };
    const load = internals.loadArchivedTask.bind(h.controller);
    internals.loadArchivedTask = async (group, taskId) => {
      const record = await load(group, taskId);
      if (taskId === old && group.tasks.includes(recorded)) {
        recorded.updatedAt = new Date().toISOString();
        await (h.controller as unknown as { save(target: BackgroundExecutionGroup): Promise<unknown> }).save(group);
        group.tasks.splice(group.tasks.indexOf(recorded), 1);
      }
      return record;
    };
    const repeated = await h.steer({ executionId: h.executionId, taskIds: [old, recorded.taskId], instructions: "go", instructionId: "earlier" }, "repeat-call");
    assert.deepEqual(statusesOf(repeated), ["skipped", "acknowledged"]);
    const everyone = await h.steer({ executionId: h.executionId, all: true, instructions: "go" }, "all-call");
    assert.match(everyone.content[0].text, /1 older finished task\(s\) are archived and were not steered/);
  } finally {
    await h.close();
  }
});

test("Pi and the shared managed boundary give the same multi-task steering schema and results", async () => {
  const h = await groupOf(["a", "b", "c"]);
  try {
    h.run(0);
    h.run(1, async () => ({ status: "failed", message: "no" }));
    const shared = h.fixture.shared("steer");
    const pi = h.fixture.piTool("SubtasksSteer");
    assert.deepEqual(shared.parameters, pi.parameters);
    assert.deepEqual(Object.keys(pi.parameters.properties), ["executionId", "taskId", "taskIds", "all", "instructions", "instructionId", "interrupt"]);
    assert.equal(pi.parameters.properties.taskIds.maxItems, MAX_UNSETTLED_TASKS_PER_EXECUTION);
    for (const target of [{ all: true }, { taskIds: h.ids(0, 1) }, { taskIds: ["task-missing"] }]) {
      const viaBoundary = async (id: string) => {
        h.fixture.admission.admit(id, "SubtasksSteer", { executionId: h.executionId, ...target, instructions: "same", instructionId: id });
        return shared.invoke({ toolCallId: id });
      };
      const kind = Object.keys(target)[0]! + String(Object.values(target)[0]).length;
      const left = await h.steer({ executionId: h.executionId, ...target, instructions: "same", instructionId: `pi-${kind}` });
      const right = await viaBoundary(`owner-${kind}`);
      assert.equal(left.isError, right.isError);
      assert.deepEqual(left.details.multiSteer, right.details.multiSteer);
      assert.equal(left.content[0].text.split("\n")[0], right.content[0].text.split("\n")[0]);
    }
  } finally {
    await h.close();
  }
});

test("review evidence keeps a multi-task steer's targets and each steered task's state", async () => {
  const h = await groupOf(["live", "done"]);
  try {
    h.run(0);
    h.task(1).state = "landed";
    const args = { executionId: h.executionId, taskIds: h.ids(0, 1), instructions: "go" };
    const result = await h.steer(args);
    const summary = projectClaudeManagedToolResult("SubtasksSteer", result.content, false, () => {}) as Record<string, unknown>;
    assert.match(String(summary.outcome), /PARTIAL.*1 acknowledged, 1 skipped/);
    assert.deepEqual(summary.tasks, [{ taskId: args.taskIds[0], state: "running" }, { taskId: args.taskIds[1], state: "landed" }]);
    assert.deepEqual(projectClaudeManagedToolInput("SubtasksSteer", args, () => assert.fail("no target is dropped")), args);
  } finally {
    await h.close();
  }
});

test("both result cards show each task's outcome, with misses first in the compact card", async () => {
  const h: Awaited<ReturnType<typeof groupOf>> = await groupOf([...Array.from({ length: 9 }, (_, index) => `ok ${index}`), "bad", "done"]);
  try {
    for (let index = 0; index < 9; index += 1) h.run(index);
    h.run(9, async () => ({ status: "failed", message: "worker said no" }));
    h.task(10).state = "landed";
    const args = { executionId: h.executionId, all: true, instructions: "first line\nsecond line" };
    const result = await h.steer(args);
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const render = (renderer: typeof renderSubtaskResultCollapsed, expanded: boolean) =>
      (renderer(result, { expanded, isPartial: false }, theme as never, { args } as never) as { render(width: number): string[] }).render(200).join("\n");
    const collapsed = render(renderSubtaskResultCollapsed, false);
    assert.match(collapsed, /SubtasksSteer · whole group · partial · 9 acknowledged, 1 failed, 1 skipped/);
    assert.ok(collapsed.indexOf("worker said no") > 0 && collapsed.indexOf("worker said no") < collapsed.indexOf("· acknowledged"));
    assert.match(collapsed, /… and 3 more task\(s\)/);
    const expanded = render(renderSubtaskResultExpanded as typeof renderSubtaskResultCollapsed, true);
    assert.match(expanded, /second line/);
    for (const task of h.group.tasks) assert.ok(expanded.includes(task.taskId), "every task is listed");
  } finally {
    await h.close();
  }
});
