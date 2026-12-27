/**
 * #1337: a restore that newly pauses a task tells its owner once, with the
 * reason and a step that works for that task. A later restore of the paused
 * task stays silent, and a notice nobody received survives a restart.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { activate } from "../src/index";
import { restorePauseNotice } from "../src/execution/subtask-notifications";
import { BackgroundExecutionController, type BackgroundExecutionGroup } from "../src/execution/background-controller";
import { GROUP_VERSION, readGroup, serializeGroupSnapshot, writeGroupSnapshot } from "../src/execution/background-group-store";
import { newTask, transitionTaskState, type BackgroundTaskKind, type BackgroundTaskRecord } from "../src/execution/task-state";
import { SessionStateStore, type ExecutionAssociationsSnapshot } from "../src/session-state";
import { createState } from "../src/state";
import { createSessionRuntime, indexTestConfig, testActivation, trigger } from "./entrypoint-harness";
import { boundedScalingConfig, failureEvents, initGitRepo, type SubtaskEventMessage } from "./helpers/background-controller-fixtures";

async function workspaceFor(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-restore-notice-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initGitRepo(root);
  return root;
}

function taskIn(state: "running" | "stopped_for_application_exit" | "queued" | "paused_recoverable", edit: (task: BackgroundTaskRecord) => void = () => {}): BackgroundTaskRecord {
  const task = newTask({ title: "Interrupted work", instructions: "Finish it", acceptanceCriteria: ["done"] });
  if (state !== "queued") transitionTaskState(task, "running");
  if (state !== "running" && state !== "queued") transitionTaskState(task, state);
  edit(task);
  return task;
}

/** The accepted evidence restore checks before it pauses a stopped task for landing. */
function accept(task: BackgroundTaskRecord): void {
  task.result = { taskResults: [{ acceptedCommitSha: "a".repeat(40) }] } as unknown as BackgroundTaskRecord["result"];
}

async function saveGroup(t: TestContext, workspace: string, kind: BackgroundTaskKind, ...tasks: BackgroundTaskRecord[]): Promise<{ group: BackgroundExecutionGroup; associations: ExecutionAssociationsSnapshot }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-execution-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  // An in-place task's saved evidence scope must match its kind.
  if (kind === "inplace") for (const task of tasks) task.definition.reviewEvidencePolicy = { ...task.definition.reviewEvidencePolicy!, scope: "inplace" };
  const now = new Date().toISOString();
  const group: BackgroundExecutionGroup = {
    version: GROUP_VERSION, revision: 1, integritySha256: "", executionId: `exec-${kind}-notice`, kind, root,
    cwd: workspace, sessionCwd: workspace, createdAt: now, updatedAt: now, tasks,
    peakConcurrency: 1, totalTaskCount: tasks.length, settledArchivedCount: 0,
  };
  await writeGroupSnapshot(root, serializeGroupSnapshot(group, new Map()));
  return { group, associations: { waveRoots: [], bundles: [], groupRoots: [root] } };
}

function owner(t: TestContext, workspace: string) {
  const messages: SubtaskEventMessage[] = [];
  const deliveries: unknown[] = [];
  const notices: string[] = [];
  const config = boundedScalingConfig();
  config.execution!.maxWorkers = 0;
  const controller = new BackgroundExecutionController({
    pi: { sendMessage: (message: SubtaskEventMessage, delivery: unknown) => { messages.push(message); deliveries.push(delivery); } },
    config, state: createState(), cwd: () => workspace, notify: (message) => { notices.push(message); },
  });
  t.after(() => controller.detach().catch(() => undefined));
  return { controller, messages, deliveries, notices };
}

const savedNotice = async (group: BackgroundExecutionGroup): Promise<string | undefined> =>
  (await readGroup(group.root)).group.tasks[0]!.restorePauseNotice?.message;

const cases: { name: string; kind: BackgroundTaskKind; task: () => BackgroundTaskRecord; expected: RegExp[]; absent?: RegExp; gated?: boolean }[] = [
  {
    name: "an accepted checkpoint", kind: "execute", task: () => taskIn("stopped_for_application_exit", accept),
    expected: [/its accepted checkpoint has not landed/, /SubtasksInspect to check the accepted checkpoint, then SubtasksForceMerge/],
  },
  {
    name: "an unclean exit before capture", kind: "execute", task: () => taskIn("running"),
    expected: [/without a verified clean shutdown/, /start a replacement with SubtasksAdd/],
    absent: /SubtasksContinue|SubtasksForceMerge/,
  },
  {
    name: "an unclean exit of an in-place worker", kind: "inplace", task: () => taskIn("running"),
    expected: [/without a verified clean shutdown/, /SubtasksContinue to resume in the same workspace\. Earlier writes remain there/],
    absent: /SubtasksForceMerge/,
  },
  {
    name: "a research worker lost before its first report", kind: "research",
    task: () => taskIn("running", (task) => { task.waveRoot = join(tmpdir(), "wave-not-present"); }),
    expected: [/without a verified clean shutdown/, /saved nothing that can be resumed, so start a replacement with SubtasksAdd/],
    absent: /SubtasksContinue|SubtasksForceMerge/,
  },
  {
    name: "a worker lost before its operation was recorded", kind: "execute",
    task: () => taskIn("running", (task) => { task.waveRoot = join(tmpdir(), "wave-not-present"); }),
    expected: [/saved nothing that can be resumed, so start a replacement with SubtasksAdd/],
    absent: /SubtasksContinue|SubtasksForceMerge/,
  },
  {
    name: "a queued continuation that lost its recovery record", kind: "execute",
    task: () => taskIn("queued", (task) => { task.pendingContinuation = { instructions: "Finish it", instructionId: "continue-1" }; }),
    expected: [/saved recovery state could not be verified/, /SubtasksContinue, which verifies recovery again/, /Problem: Recovery task has no durable wave ownership anchor/],
    absent: /SubtasksForceMerge/,
  },
  {
    name: "a follow-up to landed work whose saved state cannot be read", kind: "execute",
    task: () => taskIn("running", (task) => {
      transitionTaskState(task, "landed");
      transitionTaskState(task, "queued");
      task.waveRoot = join(tmpdir(), "wave-not-present");
      task.pendingContinuation = { instructions: "More", instructionId: "more-1" };
    }),
    expected: [/this task landed earlier, and its saved state cannot show whether newer edits remain/, /SubtasksForceMerge, not SubtasksContinue, .* If that is refused, copy what you need from .*workers/, /Problem: /],
    absent: /then use SubtasksContinue|SubtasksContinue to resume|SubtasksContinue \(/,
  },
  {
    name: "a follow-up lost while an earlier conflict was unresolved", kind: "execute", gated: true,
    task: () => taskIn("running", (task) => { task.waveRoot = join(tmpdir(), "wave-not-present"); }),
    expected: [/still has unresolved conflicts\. First use SubtasksInspect and wait until no worker is still writing, then copy any newer edits you need from .*workers.*: clearing the conflict marks this task landed/, /Then resolve the conflict markers, verify the workspace and call SubtasksMarkClean/],
    absent: /SubtasksContinue|SubtasksForceMerge/,
  },
];

for (const { name, kind, task: makeTask, expected, absent, gated } of cases) {
  test(`restore reports ${name} once, with its reason and next step`, async (t) => {
    const workspace = await workspaceFor(t);
    const task = makeTask();
    const { group, associations } = await saveGroup(t, workspace, kind, task);
    if (gated) {
      associations.conflictGates = [{
        executionId: group.executionId, taskId: task.taskId, sourceRoot: workspace, paths: ["base.txt"],
        activatedAt: "2026-01-01T00:00:00.000Z", manifestPath: join(workspace, "conflict-manifest.json"), reason: "conflict",
      }];
    }
    const first = owner(t, workspace);
    await first.controller.restore(associations);
    assert.equal(first.controller.inspect(group.executionId).tasks[0]!.state, "paused_recoverable");
    assert.equal(first.messages.length, 0, "the host decides when it is ready to deliver");

    await Promise.all([first.controller.deliverRestoreNotices(), first.controller.deliverRestoreNotices()]);
    await first.controller.deliverRestoreNotices();
    const events = failureEvents(first.messages);
    assert.equal(events.length, 1);
    assert.equal(first.messages.length, 1);
    assert.deepEqual(first.deliveries, [{ deliverAs: "steer", triggerTurn: true }]);
    assert.match(events[0]!.content, new RegExp(`Task ${task.taskId} requires recovery attention at state PAUSED_RECOVERABLE`));
    for (const pattern of expected) assert.match(events[0]!.content, pattern);
    if (absent) assert.doesNotMatch(events[0]!.content, absent);
    await first.controller.detach();

    const second = owner(t, workspace);
    await second.controller.restore(associations);
    await second.controller.deliverRestoreNotices();
    assert.equal(second.controller.inspect(group.executionId).tasks[0]!.state, "paused_recoverable");
    assert.deepEqual(second.messages, [], "a task that is still paused is not reported again");
  });
}

test("an accepted follow-up that has not landed is never sent to Continue, even with damaged records", () => {
  const task = taskIn("queued", (queued) => { accept(queued); queued.pendingContinuation = { instructions: "More", instructionId: "more-2" }; });
  const { message, step } = restorePauseNotice({ kind: "execute" }, task, { kind: "stopped", route: "accepted_after_landing", unverified: "task.json is not valid JSON" });
  assert.match(message, /fix the problem below if you can, then use SubtasksForceMerge, not SubtasksContinue, to land the accepted checkpoint .* Then repeat the queued follow-up\. Problem: task\.json is not valid JSON$/);
  assert.match(step, /^Use SubtasksInspect and fix the problem/);
});

test("restore reports nothing for a task that was already paused or is queued again", async (t) => {
  const workspace = await workspaceFor(t);
  const { group, associations } = await saveGroup(t, workspace, "execute",
    taskIn("paused_recoverable"), taskIn("stopped_for_application_exit"), taskIn("queued"));
  const { controller, messages } = owner(t, workspace);
  await controller.restore(associations);
  await controller.deliverRestoreNotices();
  assert.deepEqual(controller.inspect(group.executionId).tasks.map((task) => task.state), ["paused_recoverable", "queued", "queued"]);
  assert.deepEqual(messages, []);
});

test("a notice that was never delivered survives a restart, and a state change drops it", async (t) => {
  const workspace = await workspaceFor(t);
  const { group, associations } = await saveGroup(t, workspace, "execute", taskIn("stopped_for_application_exit", accept));
  const closed = owner(t, workspace);
  await closed.controller.restore(associations);
  await closed.controller.detach();
  await closed.controller.deliverRestoreNotices();
  assert.deepEqual(closed.messages, [], "a detached owner sends nothing");
  assert.match((await savedNotice(group))!, /accepted checkpoint/);

  const next = owner(t, workspace);
  await next.controller.restore(associations);
  await next.controller.deliverRestoreNotices();
  assert.equal(failureEvents(next.messages).length, 1);
  assert.equal(await savedNotice(group), undefined);

  const task = taskIn("paused_recoverable", (paused) => { paused.restorePauseNotice = { message: "stale", step: "stale" }; });
  transitionTaskState(task, "queued");
  assert.equal(task.restorePauseNotice, undefined);
});

test("a notice that was sent but could not be recorded says that it may repeat", async (t) => {
  const workspace = await workspaceFor(t);
  const { associations } = await saveGroup(t, workspace, "execute", taskIn("stopped_for_application_exit", accept));
  const { controller, messages, notices } = owner(t, workspace);
  await controller.restore(associations);
  controller.setFaultHooks({ save: () => { throw new Error("disk full"); } });
  await controller.deliverRestoreNotices();
  controller.setFaultHooks(undefined);
  assert.equal(failureEvents(messages).length, 1);
  assert.match(notices.at(-1)!, /could not be recorded, so they may repeat after a restart: .*disk full/);
});

test("a resumed Pi session sends the notice once, after its subtask tools are ready", async (t) => {
  const workspace = await workspaceFor(t);
  const task = taskIn("stopped_for_application_exit", accept);
  const { associations } = await saveGroup(t, workspace, "execute", task);
  const configPath = join(workspace, "review-gate.json");
  const { externalAgents, execution } = boundedScalingConfig();
  await writeFile(configPath, JSON.stringify({ ...indexTestConfig, review: { activeReviewers: [] }, externalAgents, execution }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = configPath;
  delete process.env.PI_REVIEW_GATE_DISABLED;
  const sessionFile = join(workspace, "conversation.jsonl");
  await writeFile(sessionFile, "", "utf8");
  await new SessionStateStore({ sessionId: "conversation", sessionFile, cwd: workspace }).save(createState(), associations);

  const resume = async (): Promise<string[]> => {
    const log: string[] = [];
    const runtime = createSessionRuntime("conversation", sessionFile, workspace);
    Object.assign(runtime.pi, {
      registerTool: (tool: { name: string }) => { log.push(tool.name); },
      sendMessage: (message: SubtaskEventMessage) => { log.push(...failureEvents([message]).map(({ content }) => content)); },
    });
    await activate(runtime.pi, testActivation());
    await trigger(runtime.hooks, "session_start", { type: "session_start", reason: "resume" }, runtime.ctx);
    await trigger(runtime.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, runtime.ctx);
    return log;
  };
  const first = await resume();
  const sent = first.filter((entry) => entry.includes(task.taskId));
  assert.equal(sent.length, 1, first.join("\n"));
  assert.match(sent[0]!, /accepted checkpoint has not landed/);
  assert.ok(first.includes("SubtasksInspect") && first.indexOf("SubtasksInspect") < first.indexOf(sent[0]!));
  assert.match(await readFile(`${sessionFile}.pi-review-gate-state.json`, "utf8"), /groupRoots/);
  assert.deepEqual((await resume()).filter((entry) => entry.includes(task.taskId)), []);
});
