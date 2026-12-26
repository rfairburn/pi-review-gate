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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BackgroundExecutionController,
  type BackgroundExecutionGroup,
  type BackgroundTaskRecord,
} from "../src/execution/background-controller";
import { normalizeConfig } from "../src/config";
import { createState } from "../src/state";
import { transitionTaskState } from "../src/execution/task-state";
import { WaveChildCloseUnconfirmedError } from "../src/execution/wave-repository";
import { killedChildUnconfirmed } from "../src/checkpoint/errors";
import { initExecutorFixtureRepo, initGitRepo, waitFor, waitForAsync } from "./helpers/background-controller-fixtures";
import { hangGit } from "./helpers/stuck-git";

const CLOSE_DIAGNOSTIC
  = "git init --quiet was aborted but its close event was not observed within the 10000ms operation deadline; "
    + "the owned process may still be live and may still hold its working directory";

/**
 * One lifecycle runner that enters capture, and rejects with the typed
 * unconfirmed-close failure when the interrupt aborts it. It never dispatches an
 * executor, so no operation record — the fallback's only evidence — ever exists.
 */
function captureCloseUnconfirmedRunner(started: string[], failure: Error = new WaveChildCloseUnconfirmedError(CLOSE_DIAGNOSTIC)) {
  return (_group: BackgroundExecutionGroup, task: BackgroundTaskRecord, abort: AbortController): Promise<void> => {
    started.push(task.taskId);
    transitionTaskState(task, "capturing");
    return new Promise<void>((_resolve, reject) => {
      abort.signal.addEventListener(
        "abort",
        () => reject(failure),
        { once: true },
      );
    });
  };
}

function interruptConfig(script = "throw new Error('must not run')", reviewed = false, reviewCaptureTimeoutMs = 60_000) {
  return normalizeConfig({
    enabled: true,
    review: { activeReviewers: [], ...(reviewed ? { subtaskReviewers: [{ source: "external", id: "reviewer" }] } : {}) },
    externalAgents: {
      reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e", "throw new Error('must not review')"] } },
      never: {
        adapter: "run-as-binary",
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", script] },
      },
    },
    reviewCaptureTimeoutMs,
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

/** The existing failed-interrupt path: nothing is acknowledged, hidden or merged. */
function assertInterruptUnconfirmed(task: BackgroundTaskRecord, instructionId: string): void {
  const command = task.commands.find((candidate) => candidate.instructionId === instructionId)!;
  assert.equal(command.status, "failed", JSON.stringify(command));
  assert.equal(command.acknowledgedAt, undefined);
  assert.match(command.error ?? "", /^Writer quiescence was not verified: cleanup_unconfirmed: git was killed/);
  assert.equal(task.error, command.error);
  assert.equal(task.summary, command.error);
  assert.doesNotMatch(task.activity.map((event) => event.message).join("\n"), /writer is quiesced|Writer quiesced/);
  assert.equal(task.commands.some((candidate) => candidate.action === "force_merge"), false);
}

test("#1202 an interrupt is not acknowledged when a review capture's Git child never confirms its exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-capture-close-interrupt-"));
  const started: string[] = [];
  const controller = new BackgroundExecutionController({
    pi: {}, config: interruptConfig(), state: createState(), cwd: () => root,
    lifecycleRunner: captureCloseUnconfirmedRunner(started, killedChildUnconfirmed("exit")),
  });
  try {
    await initGitRepo(root);
    const group = await controller.start([{ title: "stuck", instructions: "work", acceptanceCriteria: ["done"] }]);
    const taskId = group.tasks[0]!.taskId;
    await waitFor(() => started.includes(taskId));
    const { tasks } = await controller.interrupt({
      executionId: group.executionId, taskId, mode: "interrupt_with_merge", instructionId: "stop", actor: "model",
    });
    assertInterruptUnconfirmed(tasks[0]!, "stop");
    assert.equal(tasks[0]!.state, "failed");
  } finally {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

const APPEND_DRAFT = "process.stdin.resume();process.stdin.on('end',()=>{require('node:fs').appendFileSync('draft.txt','work\\n');console.log(JSON.stringify({type:'assistant',text:'done'}))})";

/** A real controller and worker whose review evidence hangs in one Git command. */
async function stuckWorker(t: TestContext, word: string, stuck: boolean, script = APPEND_DRAFT, captureTimeoutMs?: number) {
  const base = await mkdtemp(join(tmpdir(), "pi-review-stuck-git-")), root = join(base, "source");
  await mkdir(root);
  await initExecutorFixtureRepo(root);
  const controller = new BackgroundExecutionController({
    pi: {}, state: createState(), cwd: () => root,
    config: interruptConfig(script, true, captureTimeoutMs),
  });
  t.after(async () => {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });
  const hang = () => hangGit(t, base, word, stuck);
  return { root, controller, hang, hung: (pids: () => Promise<number[]>, count: number) => waitForAsync(async () => (await pids()).length === count) };
}
const posixOnly = { skip: process.platform === "win32", timeout: 60_000 };
const work = [{ title: "stuck", instructions: "append to draft.txt", acceptanceCriteria: ["draft.txt grows"] }];

for (const { kind, stage, word } of [
  { kind: "inplace", stage: "launch baseline", word: "-co" },
  { kind: "execute", stage: "base snapshot", word: "-co" },
  { kind: "execute", stage: "review patch", word: "--full-index" },
] as const) {
  test(`#1202 interrupting a real ${kind} worker stuck in its ${stage} is reported as unconfirmed`, posixOnly, async (t) => {
    const { root, controller, hang, hung } = await stuckWorker(t, word, true);
    const { pids, bounds } = await hang();
    const group = await controller.start(work, kind);
    const taskId = group.tasks[0]!.taskId;
    await hung(pids, 1);
    const { tasks } = await controller.interrupt({
      executionId: group.executionId, taskId, instructionId: "stop", actor: "model",
      // In-place work has no checkpoint, so it accepts no merge.
      mode: kind === "inplace" ? "interrupt_as_failure" : "interrupt_with_merge",
    });
    assertInterruptUnconfirmed(tasks[0]!, "stop");
    assert.deepEqual(bounds, [60_000]);
    await assert.rejects(readFile(join(root, "draft.txt")), "nothing landed");
    if (stage !== "review patch") return;
    // A continuation reports its own stuck review the same way.
    await controller.continueTask({ executionId: group.executionId, taskId, instructions: "again", instructionId: "again", actor: "model" });
    await hung(pids, 2);
    const again = await controller.interrupt({
      executionId: group.executionId, taskId, mode: "interrupt_with_merge", instructionId: "stop-again", actor: "model",
    });
    assertInterruptUnconfirmed(again.tasks[0]!, "stop-again");
    await assert.rejects(readFile(join(root, "draft.txt")), "nothing landed");
  });
}

test("#1306 a later ordinary failure does not turn an unconfirmed Git child into a clean interrupt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-capture-close-interrupt-"));
  const started: string[] = [];
  let controller!: BackgroundExecutionController;
  const states: string[] = [];
  const run = captureCloseUnconfirmedRunner(started, new Error("bookkeeping failed"));
  controller = new BackgroundExecutionController({
    pi: {}, config: interruptConfig(), state: createState(), cwd: () => root,
    lifecycleRunner: (group, task, abort) => run(group, task, abort).catch((error: unknown) => {
      // What a worker result with an unconfirmed Git child records on its runtime.
      const { runtimes } = controller as unknown as { runtimes: Map<string, { captureCloseUnconfirmed?: string }> };
      runtimes.get(task.taskId)!.captureCloseUnconfirmed = killedChildUnconfirmed("exit").message;
      setImmediate(() => states.push(task.state));
      throw error;
    }),
  });
  try {
    await initGitRepo(root);
    const group = await controller.start([{ title: "stuck", instructions: "work", acceptanceCriteria: ["done"] }]);
    const taskId = group.tasks[0]!.taskId;
    await waitFor(() => started.includes(taskId));
    const { tasks } = await controller.interrupt({
      executionId: group.executionId, taskId, mode: "interrupt_as_failure", instructionId: "stop", actor: "model",
    });
    assertInterruptUnconfirmed(tasks[0]!, "stop");
    assert.equal(tasks[0]!.state, "failed");
    assert.deepEqual(states, ["failed"], "the task never passes through a clean interrupted state");
  } finally {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("#1202 interrupting a real in-place worker whose Git child exits is still acknowledged", posixOnly, async (t) => {
  const { controller, hang, hung } = await stuckWorker(t, "-co", false);
  const { pids } = await hang();
  const group = await controller.start(work, "inplace");
  const taskId = group.tasks[0]!.taskId;
  await hung(pids, 1);
  const { tasks } = await controller.interrupt({
    executionId: group.executionId, taskId, mode: "interrupt_as_failure", instructionId: "stop", actor: "model",
  });
  assert.equal(tasks[0]!.commands.find((command) => command.instructionId === "stop")!.status, "acknowledged");
  assert.equal(tasks[0]!.state, "interrupted");
  assert.equal(tasks[0]!.error, undefined);
});

for (const stuck of [true, false]) {
  test(`#1202 an in-place turn interrupted before a ${stuck ? "stuck" : "healthy"} final scan is ${stuck ? "unconfirmed" : "acknowledged"}`, posixOnly, async (t) => {
    const { root, controller, hang } = await stuckWorker(t, "-co", stuck,
      "require('node:fs').writeFileSync('draft.txt','work\\n');process.stdin.resume();setInterval(()=>{},1000)", 1_000);
    const group = await controller.start(work, "inplace");
    const taskId = group.tasks[0]!.taskId;
    // The turn is writing, so only the scan after it stops can still hang. That
    // scan outlives the interrupt; its own capture deadline kills Git.
    await waitForAsync(() => readFile(join(root, "draft.txt")).then(() => true, () => false));
    const scan = stuck ? await hang() : undefined;
    const { tasks } = await controller.interrupt({
      executionId: group.executionId, taskId, mode: "interrupt_as_failure", instructionId: "stop", actor: "model",
    });
    if (scan) {
      assert.equal((await scan.pids()).length, 1);
      assert.deepEqual(scan.bounds, [60_000]);
      assertInterruptUnconfirmed(tasks[0]!, "stop");
    } else {
      assert.equal(tasks[0]!.commands.find((command) => command.instructionId === "stop")!.status, "acknowledged");
      assert.equal(tasks[0]!.error, undefined);
    }
    assert.equal(tasks[0]!.state, "interrupted");
  });
}

/** Report each turn's start outside the worktree, then end the turn as asked. */
const turnScript = (log: string, end: string) =>
  `require('node:fs').appendFileSync(${JSON.stringify(log)},'turn\\n');require('node:fs').writeFileSync('draft.txt','work\\n');process.stdin.resume();`
  + `const turn=require('node:fs').readFileSync(${JSON.stringify(log)},'utf8').split('\\n').length-1;`
  + `const finish=()=>console.log(JSON.stringify({type:'assistant',text:'done'})),wait=()=>setInterval(()=>{},1000);${end}`;

for (const { name, kind, mode, end } of [
  { name: "interrupted", kind: "execute", mode: "interrupt_as_failure", end: "wait()" },
  { name: "interrupted", kind: "execute", mode: "interrupt_with_merge", end: "wait()" },
  { name: "interrupted", kind: "research", mode: "interrupt_as_failure", end: "wait()" },
  { name: "finished", kind: "execute", mode: "interrupt_with_merge", end: "finish()" },
  { name: "failed", kind: "execute", mode: "interrupt_with_merge", end: "process.exitCode=1" },
  { name: "resumed", kind: "execute", mode: "interrupt_with_merge", end: "turn===1?wait():finish()" },
] as const) {
  test(`#1202 ${mode} over a stuck checkpoint of ${kind === "research" ? "a research" : "a worktree"} worker's ${name} turn is unconfirmed`, posixOnly, async (t) => {
    const base = await mkdtemp(join(tmpdir(), "pi-review-stuck-checkpoint-")), root = join(base, "source"), log = join(base, "turns");
    await mkdir(root);
    await initExecutorFixtureRepo(root);
    let config = interruptConfig(turnScript(log, end), true);
    if (kind === "research") {
      // Only the managed CLIs run research: a Codex app server whose turn never ends.
      const codex = join(base, "codex.cjs");
      await writeFile(codex, [
        "#!/usr/bin/env node",
        "const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');",
        "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const {id,method}=JSON.parse(line);",
        "if(method==='initialize')send(id,{userAgent:'test-codex'});",
        "if(method==='thread/start')send(id,{thread:{id:'thread-1'}});",
        `if(method==='turn/start'){send(id,{turn:{id:'turn-1'}});require('node:fs').appendFileSync(${JSON.stringify(log)},'turn\\n');}`,
        "});",
      ].join("\n"), { mode: 0o755 });
      config = normalizeConfig({
        ...config,
        externalAgents: { never: { adapter: "codex-cli", command: codex, execution: {} } },
        review: { activeReviewers: [] },
        execution: { ...config.execution, routes: { execute: [], research: [{ resourceId: "default" }] } },
      });
    }
    const controller = new BackgroundExecutionController({
      pi: {}, state: createState(), cwd: () => root, config,
    });
    t.after(async () => {
      await controller.shutdown().catch(() => undefined);
      await controller.detach().catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    });
    const turns = (count: number) => waitForAsync(async () =>
      (await readFile(log, "utf8").catch(() => "")).split("\n").length - 1 === count);
    const interrupt = async (instructionId: string, as: "interrupt_as_failure" | "interrupt_with_merge") => (await controller.interrupt({
      executionId: group.executionId, taskId, mode: as, instructionId, actor: "model",
    })).tasks[0]!;
    const status = (task: BackgroundTaskRecord, id: string) => task.commands.find((command) => command.instructionId === id)!.status;
    // The checkpoint's staged-file listing exceeds its output limit, is killed
    // and stays alive. The bound is long enough to interrupt while it is stuck.
    const hang = () => hangGit(t, base, "ls-files -s -z", true, true, 1_500);

    let stuck = name === "finished" || name === "failed" ? await hang() : undefined;
    const readOnly = { executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] } };
    const group = await controller.start(kind === "research" ? work.map((task) => ({ ...task, ...readOnly })) : work, kind);
    const taskId = group.tasks[0]!.taskId;
    await turns(1);
    if (name === "resumed") {
      assert.equal(status(await interrupt("first", "interrupt_as_failure"), "first"), "acknowledged");
      stuck = await hang();
      await controller.continueTask({ executionId: group.executionId, taskId, instructions: "again", instructionId: "again", actor: "model" });
    }
    if (name === "interrupted") stuck = await hang();
    else await waitForAsync(async () => (await stuck!.pids()).length === 1);
    const task = await interrupt("stop", mode);
    const command = task.commands.find((candidate) => candidate.instructionId === "stop")!;
    assert.equal(command.status, "failed", JSON.stringify({ command, state: task.state, summary: task.summary }));
    assert.equal(command.acknowledgedAt, undefined);
    assert.match(command.error ?? "", /^Writer quiescence was not verified: cleanup_unconfirmed: git was killed/);
    assert.deepEqual(stuck!.bounds, [60_000]);
    assert.notEqual(task.state, "landed");
    assert.equal(task.commands.some((candidate) => candidate.action === "force_merge"), false);
    await assert.rejects(readFile(join(root, "draft.txt")), "nothing landed");

    if (name !== "interrupted" || kind === "research" || mode === "interrupt_with_merge") return;
    // The earlier run's child does not fail a later run's healthy interrupt.
    stuck!.release();
    await controller.continueTask({ executionId: group.executionId, taskId, instructions: "again", instructionId: "again", actor: "model", inPlace: true });
    await turns(2);
    assert.equal(status(await interrupt("later", "interrupt_as_failure"), "later"), "acknowledged");
  });
}

test("#1202 interrupting a worker whose executor cannot start is unconfirmed when its checkpoint is stuck", posixOnly, async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-review-stuck-start-")), root = join(base, "source");
  await mkdir(root);
  await initExecutorFixtureRepo(root);
  const config = interruptConfig("", true);
  const controller = new BackgroundExecutionController({ pi: {}, state: createState(), cwd: () => root, config });
  t.after(async () => {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });
  const stuck = await hangGit(t, base, "ls-files -s -z", true, true, 1_500);
  delete config.externalAgents!.never!.execution;
  const group = await controller.start(work, "execute");
  const taskId = group.tasks[0]!.taskId;
  await waitForAsync(async () => (await stuck.pids()).length === 1);
  const { tasks } = await controller.interrupt({
    executionId: group.executionId, taskId, mode: "interrupt_with_merge", instructionId: "stop", actor: "model",
  });
  assertInterruptUnconfirmed(tasks[0]!, "stop");
});
