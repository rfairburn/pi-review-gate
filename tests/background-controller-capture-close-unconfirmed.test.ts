/*
 * #815: an explicit interrupt whose capture reports an UNCONFIRMED OWNED-CHILD
 * CLOSE must never be acknowledged as writer quiescence.
 *
 * Capture can fail with `WaveChildCloseUnconfirmedError` before any executor
 * operation record exists, so #310's operation-record fallback in
 * `settleInterrupt` cannot see this writer at all. The typed failure is recorded
 * on the exact runtime the interrupt is awaiting and consulted before that
 * fallback, so the interrupt lands on the existing failed-interrupt path: the
 * command stays unacknowledged, the diagnostic survives, and `interrupt_with_merge`
 * cannot proceed to the merge.
 *
 * The runner seam (`BackgroundExecutionController`'s `lifecycleRunner`) replaces
 * only the lifecycle runner, so this exercises the real pump, runtime
 * registration, interruption mode, abort delivery, launch rejection, and durable
 * save. No executor process, no provider call, and no real Git deadline: the
 * held-child production path that produces this error is already covered by
 * tests/wave-enumeration-cleanup.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BackgroundExecutionController,
  type BackgroundExecutionGroup,
  type BackgroundTaskRecord,
} from "../src/execution/background-controller";
import { normalizeConfig } from "../src/config";
import { createState } from "../src/state";
import { transitionTaskState } from "../src/execution/task-state";
import { WaveChildCloseUnconfirmedError } from "../src/execution/wave-repository";
import { initGitRepo, waitFor } from "./helpers/background-controller-fixtures";

const CLOSE_DIAGNOSTIC
  = "git init --quiet was aborted but its close event was not observed within the 10000ms operation deadline; "
    + "the owned process may still be live and may still hold its working directory";

/**
 * One lifecycle runner that enters capture, and rejects with the typed
 * unconfirmed-close failure when the interrupt aborts it. It never dispatches an
 * executor, so no operation record — the fallback's only evidence — ever exists.
 */
function captureCloseUnconfirmedRunner(started: string[]) {
  return (_group: BackgroundExecutionGroup, task: BackgroundTaskRecord, abort: AbortController): Promise<void> => {
    started.push(task.taskId);
    transitionTaskState(task, "capturing");
    return new Promise<void>((_resolve, reject) => {
      abort.signal.addEventListener(
        "abort",
        () => reject(new WaveChildCloseUnconfirmedError(CLOSE_DIAGNOSTIC)),
        { once: true },
      );
    });
  };
}

function interruptConfig() {
  return normalizeConfig({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {
      never: {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "throw new Error('must not run')"] },
      },
    },
    execution: {
      maxWorkers: 1,
      workerResources: { default: { selection: { source: "external", id: "never" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

test("#815 interrupt_with_merge fails and never merges when capture reports an unconfirmed child close", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-capture-close-interrupt-"));
  const started: string[] = [];
  const controller = new BackgroundExecutionController({
    pi: {},
    config: interruptConfig(),
    state: createState(),
    cwd: () => root,
    lifecycleRunner: captureCloseUnconfirmedRunner(started),
  });
  try {
    await initGitRepo(root);
    const group = await controller.start([{
      title: "capture close unconfirmed", instructions: "work", acceptanceCriteria: ["done"],
    }]);
    const taskId = group.tasks[0]!.taskId;
    await waitFor(() => started.includes(taskId));
    assert.equal(controller.inspect(group.executionId, taskId).tasks[0]?.state, "capturing");

    const interrupted = await controller.interrupt({
      executionId: group.executionId,
      taskId,
      mode: "interrupt_with_merge",
      instructionId: "interrupt-close-unconfirmed",
      actor: "model",
    });

    const task = interrupted.tasks.find((candidate) => candidate.taskId === taskId)!;
    const command = task.commands.find((candidate) => candidate.instructionId === "interrupt-close-unconfirmed")!;
    // The existing failed-interrupt path, not an acknowledgement.
    assert.equal(command.action, "interrupt");
    assert.equal(command.mode, "interrupt_with_merge");
    assert.equal(command.status, "failed");
    assert.equal(command.acknowledgedAt, undefined, "quiescence over a possibly live Git writer is never acknowledged");
    // The close diagnostic survives, in the command, the task, and the activity.
    assert.ok(command.error?.includes(CLOSE_DIAGNOSTIC), `diagnostic lost: ${command.error}`);
    assert.match(command.error ?? "", /Writer quiescence was not verified/);
    assert.equal(task.error, command.error);
    assert.equal(task.summary, command.error);
    assert.ok(task.activity.some((event) => event.phase === "interrupt" && event.message.includes(CLOSE_DIAGNOSTIC)));
    assert.doesNotMatch(task.activity.filter((event) => event.phase === "interrupt").map((event) => event.message).join("\n"),
      /writer is quiesced|Writer quiesced/);
    // The task is a real failure, never a settled interruption.
    assert.equal(task.state, "failed");
    // `interrupt_with_merge` cannot proceed: no merge command was recorded.
    assert.equal(task.commands.some((candidate) => candidate.action === "force_merge"), false);
    assert.equal(task.commands.some((candidate) => candidate.instructionId === "interrupt-close-unconfirmed-force-merge"), false);
    assert.equal(task.commands.filter((candidate) => candidate.action === "interrupt").length, 1);

    // And the same truthful outcome is durable, not just in memory.
    const durable = JSON.parse(await readFile(join(group.root, "execution.json"), "utf8")) as {
      tasks?: {
        taskId?: string;
        state?: string;
        error?: string;
        commands?: { action?: string; status?: string; acknowledgedAt?: string; error?: string }[];
      }[];
    };
    const durableTask = durable.tasks?.find((candidate) => candidate.taskId === taskId);
    assert.equal(durableTask?.state, "failed");
    assert.ok(durableTask?.error?.includes(CLOSE_DIAGNOSTIC));
    const durableCommand = durableTask?.commands?.find((candidate) => (candidate.error ?? "").includes(CLOSE_DIAGNOSTIC));
    assert.equal(durableCommand?.status, "failed");
    assert.equal(durableCommand?.acknowledgedAt, undefined);
    assert.equal(durableTask?.commands?.some((candidate) => candidate.action === "force_merge"), false);
  } finally {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
