import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { SubtaskIndicator } from "../src/execution/subtask-indicator";
import { newTask, stateFromContinuationProgress, transitionTaskState } from "../src/execution/task-state";

test("an execute continuation shows its live state and delivery separately from retained review", () => {
  const task = newTask({ title: "Continue review", instructions: "work", acceptanceCriteria: ["done"] });
  const now = task.createdAt;
  const group: BackgroundExecutionGroup = {
    version: 3,
    revision: 0,
    integritySha256: "0".repeat(64),
    executionId: "exec-widget",
    kind: "execute",
    root: "/synthetic/execution",
    cwd: "/synthetic/workspace",
    createdAt: now,
    updatedAt: now,
    tasks: [task],
  };
  const indicator = new SubtaskIndicator({
    config: () => normalizeConfig({}),
    activeTaskEntries: () => [{ group, task }],
    isRuntimeActive: () => true,
    conflictGatePaths: () => undefined,
    recentActivity: () => [],
  }, true);
  let lines: string[] = [];
  indicator.useContext({ ui: { setWidget: (_name: string, content: () => { render(width: number): string[] }) => {
    lines = content().render(400);
  } } });
  const render = () => {
    indicator.render();
    return lines;
  };

  const retainedReview = { phase: "reviewing", reviewers: ["earlier-reviewer"], activity: ["review cycle 1"], updatedAt: now };
  task.generation = 1;
  task.executorModel = "executor-model";
  task.reviewStatus = structuredClone(retainedReview);
  transitionTaskState(task, "reviewing");
  assert.equal(render()[1], "  execute · Continue review [reviewing] · executor-model · reviewers earlier-reviewer (reviewing)");

  transitionTaskState(task, "paused_recoverable");
  assert.equal(render()[1], "  No active background subtasks.");

  // Model the authoritative record immediately after the next generation starts.
  task.generation += 1;
  task.commands.push({ instructionId: "continue-1", action: "continue", actor: "user", status: "delivered", createdAt: now, deliveredAt: now });
  transitionTaskState(task, "running");
  assert.equal(render()[1], "  execute · Continue review [running] · executor-model · continue delivered");

  // The same Continue receipt and retained history stay in place. Only typed
  // continuation progress changes the live phase shown on the next frame.
  transitionTaskState(task, stateFromContinuationProgress({ phase: "reviewing", message: "review cycle 2" }));
  assert.equal(render()[1], "  execute · Continue review [reviewing] · executor-model · continue delivered");
  assert.deepEqual(task.reviewStatus, retainedReview);
});
