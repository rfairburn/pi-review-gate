/**
 * #821: SubtasksInspect names each task's recorded executor in its text.
 *
 * Pi's registered tool and the shared managed tool behind the native Claude and
 * Codex MCP lane are both driven through the real manager and controller. The
 * label is compared with the watch checkpoint and the live widget for the same
 * task record. Nothing dispatches: the recorded identity is set on the queued
 * task with the same helper live progress updates use.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { BackgroundInspection } from "../src/execution/background-controller";
import { formatWatchEvent } from "../src/execution/subtask-notifications";
import { createSubtaskLiveView, renderSubtaskWidget } from "../src/execution/subtask-widget";
import { applyExecutorIdentity } from "../src/execution/task-lifecycle-helpers";
import type { BackgroundTaskRecord } from "../src/execution/task-state";
import type { ReviewGateConfig } from "../src/config";
import { assertEnvelopeParity, managedToolFixture, queuedTask, type ManagedToolFixture } from "./managed-tool-fixtures";

type Identity = Pick<BackgroundTaskRecord, "executorEntryId" | "executorSelection" | "executorModel">;

async function withQueuedTask(
  body: (fixture: ManagedToolFixture, task: BackgroundTaskRecord, config: ReviewGateConfig) => Promise<void>,
): Promise<void> {
  const fixture = await managedToolFixture();
  try {
    const started = await fixture.piExecute("SubtasksStart")("start", { tasks: [queuedTask("label")] }, undefined, undefined, {});
    assert.equal(started.isError, false, started.content[0].text);
    assert.doesNotMatch(started.content[0].text, /^  executor: /m, "Start output is unchanged");
    const internals = fixture.manager as unknown as {
      controller: { groups: Map<string, { tasks: BackgroundTaskRecord[] }> };
      input: { config: ReviewGateConfig };
    };
    const task = internals.controller.groups.get(started.details.executionId)!.tasks[0]!;
    await body(fixture, task, internals.input.config);
  } finally {
    await fixture.dispose();
  }
}

function setIdentity(task: BackgroundTaskRecord, identity: Identity): void {
  task.executorEntryId = identity.executorEntryId;
  task.executorSelection = identity.executorSelection;
  task.executorModel = identity.executorModel;
}

/** Inspects through both paths and returns the one executor label they print. */
async function inspect(fixture: ManagedToolFixture, taskId: string): Promise<{ label: string; inspection: BackgroundInspection }> {
  const viaPi = await fixture.piExecute("SubtasksInspect")("pi-inspect", { taskId }, undefined, undefined, {});
  fixture.admission.admit("mcp-inspect", "SubtasksInspect", { taskId });
  const viaMcp = await fixture.shared("inspect").invoke({ toolCallId: "mcp-inspect" }) as Record<string, any>;
  assert.equal(viaPi.isError, false, viaPi.content[0].text);
  assertEnvelopeParity(viaPi, viaMcp);
  const labels = (text: string) => text.split("\n").filter((line) => line.startsWith("  executor: ")).map((line) => line.slice("  executor: ".length));
  const [label, ...extra] = labels(viaPi.content[0].text);
  assert.ok(label, viaPi.content[0].text);
  assert.deepEqual(extra, [], "one executor line per task");
  assert.deepEqual(labels(viaMcp.content[0].text), [label]);
  return { label, inspection: viaPi.details as BackgroundInspection };
}

function watchLabel(inspection: BackgroundInspection, config: ReviewGateConfig): string {
  const { taskId } = inspection.tasks[0]!;
  const line = formatWatchEvent([inspection], config).split("\n").find((candidate) => candidate.startsWith(`- ${taskId} · `));
  assert.ok(line);
  return line.split(" · ").at(-1)!;
}

function widgetLabel(inspection: BackgroundInspection, config: ReviewGateConfig): string {
  const task = inspection.tasks[0]!;
  const rendered = renderSubtaskWidget({
    expanded: true,
    tasks: [{
      kind: inspection.kind, taskId: task.taskId, title: task.definition.title, state: task.state,
      createdAt: task.createdAt, updatedAt: task.updatedAt, queuedExecutorAssigned: false,
      executorEntryId: task.executorEntryId, executorSelection: task.executorSelection, executorModel: task.executorModel,
    }],
    recent: [],
  }, config);
  const line = createSubtaskLiveView(rendered.lines).render(400).find((candidate) => candidate.startsWith(`  ${inspection.kind} · `));
  assert.ok(line);
  const [label, runtime] = line.trimEnd().split(" · ").slice(-2);
  assert.match(runtime!, /^runtime /);
  return label!;
}

test("SubtasksInspect names the recorded executor with the watch and widget precedence", async () => {
  await withQueuedTask(async (fixture, task, config) => {
    const external = { source: "external" as const, id: "unstarted" };
    const cases: Array<[string, Identity, string]> = [
      ["no recorded identity", {}, "executor pending"],
      ["reported model wins", { executorEntryId: "default", executorSelection: external, executorModel: "actual-model" }, "actual-model"],
      ["pi selection", { executorEntryId: "default", executorSelection: { source: "pi", model: "selected-model" } }, "selected-model"],
      ["external selection", { executorEntryId: "other", executorSelection: external }, "unstarted"],
      ["external selection without an id", { executorEntryId: "default", executorSelection: { source: "external", id: "" } }, "unknown"],
      ["entry id not in settings", { executorEntryId: "retired-entry" }, "retired-entry"],
    ];
    for (const [name, identity, expected] of cases) {
      setIdentity(task, identity);
      const { label, inspection } = await inspect(fixture, task.taskId);
      assert.equal(label, expected, name);
      assert.equal(watchLabel(inspection, config), expected, `${name}: watch`);
      assert.equal(widgetLabel(inspection, config), expected, `${name}: widget`);
    }
  });
});

test("SubtasksInspect follows a failover, including to a worker that reports no model", async () => {
  await withQueuedTask(async (fixture, task, config) => {
    const steps: Array<[Parameters<typeof applyExecutorIdentity>[1], string]> = [
      [{ executorEntryId: "first", executorSelection: { source: "pi", model: "first-model" }, model: "first-model" }, "first-model"],
      [{ executorEntryId: "second", executorSelection: { source: "external", id: "second-agent" } }, "second-agent"],
      [{ model: "second-model" }, "second-model"],
    ];
    for (const [update, expected] of steps) {
      applyExecutorIdentity(task, update);
      const { label, inspection } = await inspect(fixture, task.taskId);
      assert.equal(label, expected);
      assert.equal(watchLabel(inspection, config), expected);
      assert.equal(widgetLabel(inspection, config), expected);
    }
  });
});

test("SubtasksInspect prints a legacy entry id as recorded, not the model settings now give it", async () => {
  await withQueuedTask(async (fixture, task, config) => {
    // "default" is a configured resource that currently resolves to "unstarted".
    setIdentity(task, { executorEntryId: "default" });
    const { label, inspection } = await inspect(fixture, task.taskId);
    assert.equal(label, "default");
    assert.equal(watchLabel(inspection, config), "unstarted", "the watch still resolves a legacy id against settings");
  });
});

test("SubtasksInspect keeps the executor label to one bounded line", async () => {
  await withQueuedTask(async (fixture, task, config) => {
    const longest = "m".repeat(200);
    setIdentity(task, { executorModel: longest });
    const exact = await inspect(fixture, task.taskId);
    assert.equal(exact.label, longest, "a label at the limit is not cut");
    assert.equal(watchLabel(exact.inspection, config), longest);

    setIdentity(task, { executorModel: `${longest}m` });
    const cut = await inspect(fixture, task.taskId);
    assert.equal(cut.label, `${watchLabel(cut.inspection, config).slice(0, 199)}…`, "only the end of the shared label is cut");

    setIdentity(task, { executorModel: `model\n  executor: forged ${"x".repeat(5_000)}` });
    const { label } = await inspect(fixture, task.taskId);
    assert.equal(label.length, 200);
    assert.ok(label.startsWith("model executor: forged xxx"), label);
    assert.ok(label.endsWith("…"), label);
  });
});

test("a failed call to another subtask tool keeps its snapshot without the executor line", async () => {
  await withQueuedTask(async (fixture, task) => {
    setIdentity(task, { executorModel: "actual-model" });
    const failed = await fixture.piExecute("SubtasksContinue")("continue", { taskId: task.taskId, instructions: "go on" }, undefined, undefined, {});
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, new RegExp(`^- ${task.taskId} · `, "m"), "the failure still shows the scoped task");
    assert.doesNotMatch(failed.content[0].text, /^  executor: /m);
  });
});

test("a failed SubtasksInspect names the executor of every task in its snapshot", async () => {
  await withQueuedTask(async (fixture, task) => {
    const { executionId } = (await inspect(fixture, task.taskId)).inspection;
    const added = await fixture.piExecute("SubtasksAdd")("add", { executionId, tasks: [queuedTask("second")] }, undefined, undefined, {});
    assert.equal(added.isError, false, added.content[0].text);
    setIdentity(task, { executorModel: "actual-model" });
    const failed = await fixture.piExecute("SubtasksInspect")("inspect", { executionId, taskId: "task-missing" }, undefined, undefined, {});
    assert.equal(failed.isError, true);
    const lines = (failed.content[0].text as string).split("\n");
    const labels = lines.flatMap((line, index) => line.startsWith("- task-") ? [[line.split(" · ")[1], lines[index + 1]]] : []);
    assert.deepEqual(labels.sort(), [["label", "  executor: actual-model"], ["second", "  executor: executor pending"]]);
  });
});
