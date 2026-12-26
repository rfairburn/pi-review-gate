/**
 * #1209: landed subtask work follows one parent review policy in Pi, hosted
 * Claude Code and hosted Codex.
 *
 * Each case drives a real worker process, wave and landing through the
 * harness's own execution manager, then settles the parent's next ordinary
 * review and reads the paths that review covered. Workers and reviewers are
 * local node scripts; nothing here contacts a provider.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { runReview, type ReviewRunOutput } from "../src/review";
import { captureReviewCheckpoint } from "../src/review-checkpoint";
import { createNativeManagedConversationOwner } from "../src/session-host/native-managed-conversation-owner";
import { attachParentReview, parentReviewForRun } from "../src/session-host/native-parent-review";
import { createNativeReviewCoordinator, type NativeReviewCoordinator } from "../src/session-host/native-review-coordinator";
import type { NativeReviewRequest } from "../src/session-host/native-review-hook-protocol";
import { beginAgentRun, closeReviewWindow, createState, rememberUserRequest, setReviewWindowCheckpointBaseline } from "../src/state";
import { buildOrCopyRepository } from "./helpers/repository-copies";

type Harness = "pi" | "claude" | "codex";
const HARNESSES: readonly Harness[] = ["pi", "claude", "codex"];
const CONVERSATION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER_CONVERSATION = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const TASK = { title: "worker", instructions: "make the change", acceptanceCriteria: ["changed"] };
// Each case is mostly waiting on its own child processes.
const CASES = { concurrency: 4 } as const;

const WORKER = `
const fs = require("node:fs");
const [change, gate] = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const timer = setInterval(() => {
    if (gate && !fs.existsSync(gate)) return;
    clearInterval(timer);
    fs.writeFileSync("worker.txt", "worker\\n");
    // Unchanged on the confirmation turn that follows a passing review.
    if (change === "shared") fs.writeFileSync("parent.txt", "parent\\nworker\\n");
    if (change === "conflict") fs.writeFileSync("parent.txt", "worker\\n");
    console.log(JSON.stringify({ type: "session", sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));
    console.log(JSON.stringify({ type: "assistant", text: "done" }));
  }, 20);
});`;
const REVIEWER = `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({verdict:"pass",summary:"ok",findings:[]})))`;

interface Options {
  /** The subtask layer independently reviews the landing. */
  readonly reviewed: boolean;
  readonly reviewLandedChanges: boolean;
  readonly change?: "shared" | "conflict";
  /** Hold the worker until {@link Parent.release}. */
  readonly held?: boolean;
  /** Hosted rows only: requests carry a proved exact capture scope. */
  readonly scoped?: boolean;
  /** Pi only: a turn qualifies for review only after a parent edit. */
  readonly quiet?: boolean;
  /** No Git repository: raw parent checkpoints. */
  readonly raw?: boolean;
}

interface Parent {
  readonly workspace: string;
  readonly root: string;
  readonly controller: BackgroundExecutionController;
  /** The parent's own pending edit, reported as its tool activity. */
  edit(content?: string): Promise<void>;
  start(workspace?: string): Promise<void>;
  release(): Promise<void>;
  until(state: string): Promise<void>;
  setLandedReview(on: boolean): Promise<void>;
  /** Open a new review window mid-task. Hosted rows turn automatic review Off
   * and On; Pi keeps its window then, so its case replaces the window directly
   * and covers the shared ledger, not Pi's own settlement. */
  reopen(): Promise<void>;
  /** Settle the parent's next ordinary review; undefined when none ran. */
  settle(): Promise<string[] | undefined>;
  /** Hosted rows only. */
  readonly native?: { coordinator: NativeReviewCoordinator; request(event: "UserPromptSubmit" | "Stop", id?: string): Promise<string | undefined>; restart(): Promise<void>; saveSettings(change: { review?: object; reviewCaptureTimeoutMs?: number } | "not json"): Promise<void> };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

async function project(root: string, name: string, raw = false): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir);
  await buildOrCopyRepository(raw ? "raw" : "git", dir, async () => {
    await writeFile(join(dir, "parent.txt"), "base\n");
    if (raw) return;
    git(dir, "init", "-q");
    for (const [key, value] of [["user.email", "test@example.invalid"], ["user.name", "Test"], ["core.autocrlf", "false"]]) git(dir, "config", key!, value!);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
  });
  return dir;
}

async function until(read: () => boolean, what: string, detail: () => string = () => ""): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (!read()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const reviewedPaths = (output: ReviewRunOutput): string[] | undefined =>
  output.result ? output.changes.map(({ path }) => path).sort() : undefined;

async function openParent(t: TestContext, harness: Harness, options: Options): Promise<Parent> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-parent-landing-")));
  let controller: BackgroundExecutionController | undefined;
  let dispose: (() => Promise<unknown>) | undefined;
  t.after(async () => {
    const owned = controller?.associations();
    await controller?.shutdown();
    await dispose?.();
    for (const dir of [...(owned?.groupRoots ?? []), ...(owned?.waveRoots ?? []), root]) await rm(dir, { recursive: true, force: true });
  });
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { mode: 0o700 });
  const stateRoot = join(root, "state");
  await mkdir(stateRoot, { mode: 0o700 });
  const workspace = await project(root, "workspace", options.raw);
  const script = join(root, "worker.cjs");
  const gate = join(root, "go");
  await writeFile(script, WORKER);
  const settingsFile = join(agentDir, "review-gate.json");
  const saved = {
    enabled: true, executorTimeoutMs: 30_000,
    // Room for a busy machine; the case about the limit sets its own.
    reviewCaptureTimeoutMs: 60_000,
    review: {
      primaryReviewers: [{ source: "external" as const, id: "reviewer" }],
      subtaskReviewers: options.reviewed ? [{ source: "external" as const, id: "reviewer" }] : [],
      // Only this harness's own toggle is on.
      primaryEnabled: harness === "pi", primaryClaudeCodeEnabled: harness === "claude", primaryCodexEnabled: harness === "codex",
      reviewLandedChanges: options.reviewLandedChanges,
    },
    externalAgents: {
      reviewer: { adapter: "generic-cli", command: process.execPath, args: [], review: { args: ["-e", REVIEWER], timeoutMs: 20_000 } },
      worker: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: [script, options.change ?? "own", options.held ? gate : ""] } },
    },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  };
  await writeFile(settingsFile, JSON.stringify(saved));

  const common = {
    workspace, root,
    release: () => writeFile(gate, ""),
    until: async (state: string) => {
      const tasks = () => [...(controller as unknown as { groups: Map<string, { tasks: { state: string; error?: string }[] }> }).groups.values()].flatMap((group) => group.tasks);
      await until(() => {
        const [task] = tasks();
        assert.ok(task?.state !== "failed" || state === "failed", `the task failed: ${task?.error}`);
        return task?.state === state;
      }, state, () => `: ${JSON.stringify(tasks().map(({ state: now, error, ...rest }) => ({ now, error, summary: (rest as { summary?: string }).summary })))}`);
      if (state === "landed") await until(() => controller!.reviewActivityRevision() !== undefined, "the landing to settle");
    },
  };

  if (harness === "pi") {
    const config = normalizeConfig(saved) as ReviewGateConfig;
    const scope = { agentDir, sessionId: "pi-session" };
    const state = Object.assign(createState(), { checkpointScope: scope });
    let edited = false;
    const arm = async (): Promise<void> => {
      rememberUserRequest(state, "make the change");
      beginAgentRun(state);
      const captured = await captureReviewCheckpoint(workspace, `arm-${state.reviewWindow!.id}`, { scope });
      assert.ok(captured.status === "ok");
      setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: captured.value, cwd: workspace, capturedAt: new Date().toISOString() });
    };
    await arm();
    controller = new BackgroundExecutionController({ config, state, cwd: () => workspace, pi: {} });
    return {
      ...common, controller,
      edit: async (content = "parent\n") => { await writeFile(join(workspace, "parent.txt"), content); edited = true; },
      start: async (target) => { await controller!.start([TASK], "execute", target); },
      setLandedReview: async (on) => { config.review = { ...config.review, reviewLandedChanges: on }; },
      reopen: async () => { closeReviewWindow(state); await arm(); },
      async settle() {
        // Pi's own settlement gate.
        if (controller!.reviewReadiness().length > 0) return undefined;
        const window = state.reviewWindow!;
        return reviewedPaths(await runReview({
          cwd: workspace, checkpointScope: scope, request: "review", before: window.baseline!, config,
          evidence: window.evidence, window, requireNewToolActivity: true, qualifyingToolActivity: edited || !options.quiet,
        }));
      },
    };
  }

  const abort = new AbortController();
  const run = Object.freeze({ signal: abort.signal, isCurrent: () => !abort.signal.aborted });
  let output: ReviewRunOutput | undefined;
  const openCoordinator = (): NativeReviewCoordinator => createNativeReviewCoordinator({
    backend: harness, workspace, checkpointAgentDir: join(root, "checkpoints"),
    readConfig: () => normalizeConfig(JSON.parse(readFileSync(settingsFile, "utf8"))) as ReviewGateConfig,
    backgroundState: async () => {
      const count = (controller?.reviewReadiness() ?? []).length;
      return count === 0 ? { state: "idle" } : { state: "running", count };
    },
    subtaskState: async () => {
      const count = (controller?.reviewReadiness() ?? []).length;
      return count === 0 ? { state: "idle" } : { state: "running", count };
    },
    recovery: { agentDir, verified: () => true },
    reviewOutputForTests: (value) => output = value,
  });
  let coordinator = openCoordinator();
  dispose = () => coordinator.dispose();
  let turn = 1;
  const request = async (event: "UserPromptSubmit" | "Stop", sessionId = CONVERSATION): Promise<string | undefined> => {
    const id = { [harness === "claude" ? "promptId" : "turnId"]: `turn-${turn}` };
    const verdict = await coordinator.onReviewRequest({
      backend: harness, event, sessionId, ...id, backgroundTasks: [],
      ...(event === "Stop" ? { lastAssistantMessage: "done" } : { prompt: "make the change" }),
    } as NativeReviewRequest, new AbortController().signal, options.scoped ? true : undefined);
    if (event === "Stop") turn += 1;
    return verdict.userMessage;
  };
  assert.equal(await request("UserPromptSubmit"), undefined, "the parent armed cleanly");
  attachParentReview(run, coordinator.parentReview((id) => id === CONVERSATION));
  const owner = createNativeManagedConversationOwner({
    run, identity: { rowId: "slot", backend: harness, workspace, conversationId: CONVERSATION }, stateRoot,
    settings: { env: {}, agentDir, resolvedHomeDir: root },
    pi: { executable: join(root, "pi"), version: "9.9.9", launchArgs: [] },
    testHooks: { ceiling: {
      loadSdk: () => ({ parseArgs: () => ({}), createReadToolDefinition: () => ({ name: "read", description: "read" }), createBashToolDefinition: () => ({ name: "bash", description: "bash" }) }),
      nativePowerShellSupported: () => false,
    } as never },
  });
  const ready = await owner.prepare();
  assert.ok(ready.status === "ready", JSON.stringify(ready));
  controller = (ready.manager as unknown as { controller: BackgroundExecutionController }).controller;
  return {
    ...common, controller,
    async edit(content = "parent\n") {
      await writeFile(join(workspace, "parent.txt"), content);
      coordinator.noteToolActivity(CONVERSATION, { toolName: "Edit" });
    },
    async start(target) {
      const result = await owner.delegate.callTool({
        rowId: "slot", backend: harness, workspace, conversationId: CONVERSATION, signal: abort.signal, isCurrent: () => true, run,
      }, { name: "SubtasksStart", arguments: { tasks: [TASK], ...(target === undefined ? {} : { workspace: target }) } });
      assert.ok(result && !result.isError, JSON.stringify(result));
    },
    setLandedReview: async (on) => {
      await writeFile(settingsFile, JSON.stringify({ ...saved, review: { ...saved.review, reviewLandedChanges: on } }));
    },
    async reopen() {
      const toggle = harness === "claude" ? "primaryClaudeCodeEnabled" : "primaryCodexEnabled";
      await writeFile(settingsFile, JSON.stringify({ ...saved, review: { ...saved.review, [toggle]: false } }));
      assert.equal(await request("Stop"), undefined, "automatic review is Off");
      await writeFile(settingsFile, JSON.stringify(saved));
      assert.equal(await request("UserPromptSubmit"), undefined);
    },
    async settle() {
      output = undefined;
      await request("Stop");
      return output && reviewedPaths(output);
    },
    native: {
      get coordinator() { return coordinator; },
      request,
      saveSettings: (change) => writeFile(settingsFile, change === "not json" ? change
        : JSON.stringify({ ...saved, ...change, review: { ...saved.review, ...change.review } })),
      async restart() {
        await coordinator.dispose();
        coordinator = openCoordinator();
      },
    },
  };
}

const each = (name: string, harnesses: readonly Harness[], run: (t: TestContext, harness: Harness) => Promise<void>): void => {
  test(name, CASES, async (t) => {
    await Promise.all(harnesses.map((harness) => t.test(harness, (child) => run(child, harness))));
  });
};

test("landed work follows one parent review policy in every harness", CASES, async (t) => {
  const cases = HARNESSES.flatMap((harness) => [true, false].flatMap((reviewed) => [true, false].map((reviewLandedChanges) => ({ harness, reviewed, reviewLandedChanges }))));
  await Promise.all(cases.map(({ harness, reviewed, reviewLandedChanges }) => {
    // Every harness runs the one combination whose landing stays in the review,
    // plus one of the three that take it out. Codex also runs the one where only the
    // subtask's own review does so.
    const kept = !reviewed && reviewLandedChanges;
    const other = harness === "pi" ? reviewed && reviewLandedChanges : harness === "claude" ? reviewed && !reviewLandedChanges : reviewed === reviewLandedChanges;
    if (!kept && !other) return undefined;
    return t.test(`${harness}: subtask review ${reviewed ? "passed" : "absent"}, landed review ${reviewLandedChanges ? "On" : "Off"}`, async (child) => {
      const parent = await openParent(child, harness, { reviewed, reviewLandedChanges });
      await parent.edit();
      await parent.start();
      await parent.until("landed");
      assert.equal(await readFile(join(parent.workspace, "worker.txt"), "utf8"), "worker\n");
      assert.deepEqual(await parent.settle(), !reviewed && reviewLandedChanges ? ["parent.txt", "worker.txt"] : ["parent.txt"]);
    });
  }));
});

each("a landing in another workspace never enters the parent's review", HARNESSES, async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: false, reviewLandedChanges: true });
  const other = await project(parent.root, "other");
  await parent.edit();
  await parent.start(other);
  await parent.until("landed");
  assert.ok(existsSync(join(other, "worker.txt")));
  assert.deepEqual(await parent.settle(), ["parent.txt"]);
});

each("a reviewed landing never checkpoints away a parent edit to the same file", HARNESSES, async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: true, reviewLandedChanges: false, change: "shared" });
  await parent.edit();
  await parent.start();
  await parent.until("landed");
  assert.equal(await readFile(join(parent.workspace, "parent.txt"), "utf8"), "parent\nworker\n");
  assert.deepEqual(await parent.settle(), ["parent.txt"], "only the landing's own file leaves the review");
});

each("the setting in force when work lands decides, not the one at start", HARNESSES, async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: false, reviewLandedChanges: false, held: true });
  await parent.edit();
  await parent.start();
  await parent.until("running");
  assert.equal(await parent.settle(), undefined, "active work still defers the parent review");
  await parent.setLandedReview(true);
  await parent.release();
  await parent.until("landed");
  assert.deepEqual(await parent.settle(), ["parent.txt", "worker.txt"]);
});

test("an unresolved landing conflict holds the parent review only while landed review is On", CASES, async (t) => {
  await Promise.all(HARNESSES.flatMap((harness) => [true, false].map((on) => {
    // Every harness runs On, the side that holds the review. Claude and Codex share
    // one gate, so only one of them repeats Off.
    if (harness === "claude" && !on) return undefined;
    return t.test(`${harness}: ${on ? "On" : "Off"}`, async (child) => {
    const parent = await openParent(child, harness, { reviewed: false, reviewLandedChanges: on, change: "conflict", held: true });
    await parent.start();
    await parent.until("running");
    await parent.edit("parent\n");
    await parent.release();
    await parent.until("conflicted");
    await until(() => parent.controller.reviewActivityRevision() !== undefined, "the conflict to settle");
    assert.equal(parent.controller.reviewReadiness().length, on ? 1 : 0);
    if (harness !== "pi") {
      const census = parent.controller.hostActivityCensus()!;
      assert.equal(census.reviewConflicts!().length, on ? 1 : 0);
      let read = await census.read();
      for (let attempt = 0; attempt < 200 && read.status !== "complete"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        read = await census.read();
      }
      assert.ok(read.status === "complete" && read.count === 0, `a conflict is not running work: ${JSON.stringify(read)}`);
    }
    if (!on) {
      assert.deepEqual(await parent.settle(), ["parent.txt"], "the parent's own conflicted edit stays reviewable");
      return;
    }
    assert.equal(await parent.settle(), undefined);
    await parent.edit("parent and worker\n");
    await parent.controller.markClean();
    assert.deepEqual(await parent.settle(), ["parent.txt", "worker.txt"], "the resolved result is reviewed");
    });
  })));
});

each("conflict markers are held even when the parent's evidence method changed while the task ran", ["claude", "codex"], async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: false, reviewLandedChanges: false, change: "conflict", held: true, scoped: true });
  await parent.start();
  await parent.until("running");
  await parent.edit("parent\n");
  await parent.native!.saveSettings({ review: { evidence: { primaryToolOnly: true } } });
  await parent.settle();
  await parent.release();
  await parent.until("conflicted");
  assert.match(await readFile(join(parent.workspace, "parent.txt"), "utf8"), /<<<<<<</);
  await parent.edit("parent and worker\n");
  await parent.controller.markClean();
  await parent.until("landed");
});

test("a landing is reviewed after a turn without tool calls, in a review opened while its task ran", CASES, async (t) => {
  const cases = HARNESSES.flatMap((harness) => [
    { harness, reviewed: false, scoped: false, reviewLandedChanges: true },
    { harness, reviewed: false, scoped: false, reviewLandedChanges: false },
    { harness, reviewed: true, scoped: false, reviewLandedChanges: true },
    ...(harness === "pi" ? [] : [{ harness, reviewed: false, scoped: true, reviewLandedChanges: true }]),
  ]);
  await Promise.all(cases.map(({ harness, reviewed, scoped, reviewLandedChanges }) => {
    // Each harness runs one landing that starts a review by itself and one that does not.
    const starts = reviewLandedChanges && !reviewed;
    if (starts ? scoped !== (harness === "claude") : reviewed !== (harness === "claude")) return undefined;
    return t.test(`${harness}: subtask review ${reviewed ? "passed" : "absent"}, landed review ${reviewLandedChanges ? "On" : "Off"}${scoped ? ", exact capture scope" : ""}`, async (child) => {
      const parent = await openParent(child, harness, { reviewed, reviewLandedChanges, held: true, scoped, quiet: true });
      await parent.start();
      await parent.until("running");
      await parent.reopen();
      assert.equal(await parent.settle(), undefined, "the running subtask holds the review");
      await parent.release();
      await parent.until("landed");
      // Only an unreviewed landing with the option On starts a review by itself.
      assert.deepEqual(await parent.settle(), reviewLandedChanges && !reviewed ? ["worker.txt"] : undefined);
      if (reviewLandedChanges && !reviewed) return;
      await parent.edit();
      assert.deepEqual(await parent.settle(), ["parent.txt", "worker.txt"], "the parent's edits were not provable, so the landing stays in the diff");
    });
  }));
});

test("a failed checkpoint advance skips at most one hosted review", CASES, async (t) => {
  const cases = [
    { snapshotFailureFallback: true, scoped: false },
    { snapshotFailureFallback: false, scoped: false },
    { snapshotFailureFallback: false, scoped: true },
  ];
  await Promise.all((["claude", "codex"] as const).flatMap((harness) => cases.map(({ snapshotFailureFallback, scoped }) => {
    // The exact capture scope runs under Codex, the other two rows under Claude.
    if (scoped !== (harness === "codex")) return undefined;
    return t.test(`${harness}: snapshot fallback ${snapshotFailureFallback ? "On" : "Off"}${scoped ? ", exact capture scope" : ""}`, async (child) => {
      const parent = await openParent(child, harness, { reviewed: true, reviewLandedChanges: false, held: true, scoped });
      const review = { evidence: { snapshotFailureFallback } };
      await parent.edit();
      await parent.start();
      await parent.until("running");
      await parent.native!.saveSettings({ review, reviewCaptureTimeoutMs: 1 });
      await parent.release();
      await parent.until("landed");
      await parent.native!.saveSettings({ review });
      if (snapshotFailureFallback) {
        // The shared fallback reviews from tool evidence, which carries no diff.
        assert.deepEqual(await parent.settle(), []);
        return;
      }
      assert.equal(await parent.settle(), undefined, "the failed snapshot is reported, not reviewed");
      assert.deepEqual(await parent.settle(), ["parent.txt", "worker.txt"], "the landing it could not checkpoint stays in review");
    });
  })));
});

each("unreadable settings never drop an unreviewed landing", ["claude", "codex"], async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: false, reviewLandedChanges: false, held: true });
  await parent.edit();
  await parent.start();
  await parent.until("running");
  await parent.native!.saveSettings("not json");
  await parent.release();
  await parent.until("landed");
  await parent.setLandedReview(true);
  assert.deepEqual(await parent.settle(), ["parent.txt", "worker.txt"]);
});

each("a restart keeps a landing's checkpoint", ["claude", "codex"], async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: true, reviewLandedChanges: false });
  await parent.edit();
  await parent.start();
  await parent.until("landed");
  await parent.native!.restart();
  await parent.native!.request("UserPromptSubmit");
  assert.deepEqual(await parent.settle(), ["parent.txt"]);
});

each("a landing replaces the parent's stored checkpoint and leaves no superseded copy", ["claude", "codex"], async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: true, reviewLandedChanges: false, raw: true });
  const records = () => readdirSync(join(parent.root, "agent"), { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith("record.json"));
  const armed = records();
  assert.equal(armed.length, 1);
  await parent.edit();
  await parent.start();
  await parent.until("landed");
  const landed = records();
  assert.equal(landed.length, 1);
  assert.notDeepEqual(landed, armed);
  assert.deepEqual(await parent.settle(), ["parent.txt"]);
});

each("a landing never reaches a conversation that replaced its parent", ["claude", "codex"], async (t, harness) => {
  const parent = await openParent(t, harness, { reviewed: true, reviewLandedChanges: false, held: true });
  const { coordinator, request } = parent.native!;
  const host = coordinator.parentReview((id) => id === CONVERSATION);
  const before = host.state()?.reviewWindow;
  await parent.start();
  await parent.until("running");
  await request("UserPromptSubmit", OTHER_CONVERSATION);
  assert.equal(host.state(), undefined);
  assert.equal(await host.save(), false, "nothing is acknowledged for a closed conversation");
  const other = coordinator.parentReview((id) => id === OTHER_CONVERSATION).state()!.reviewWindow!;
  assert.notEqual(other.id, before?.id, "a later window never reuses the closed window's id");
  const baseline = other.baseline;
  await parent.release();
  await parent.until("landed");
  assert.equal(other.baseline, baseline);
});

test("a checkpoint step waits for the parent's settlement already in progress", async (t) => {
  const parent = await openParent(t, "claude", { reviewed: true, reviewLandedChanges: false });
  await parent.edit();
  const host = parent.native!.coordinator.parentReview((id) => id === CONVERSATION);
  const settled = parent.settle();
  const step = host.serialize(async () => host.state()?.reviewWindow);
  assert.deepEqual(await settled, ["parent.txt"]);
  assert.equal((await step)?.reviewHistory.length, 1, "the step sees the recorded review, not one in progress");
  await assert.rejects(host.serialize(async () => { throw new Error("synthetic"); }), /synthetic/);
  let finish!: () => void;
  const held = host.serialize(() => new Promise<void>((resolve) => { finish = resolve; }));
  const interrupt = new AbortController();
  let ran = false;
  const queued = host.serialize(async () => { ran = true; }, interrupt.signal);
  interrupt.abort(new Error("interrupted"));
  await assert.rejects(queued, /interrupted/, "an interrupted task stops waiting while the parent is busy");
  await assert.rejects(host.serialize(async () => { ran = true; }, interrupt.signal), /interrupted/, "nor does it start waiting");
  finish();
  await held;
  assert.equal(await host.serialize(async () => "next"), "next", "a failed step never blocks the conversation");
  assert.equal(ran, false);
});

test("a run without a review lane has no parent review", () => {
  const run = { signal: new AbortController().signal, isCurrent: () => true };
  attachParentReview(run, undefined);
  assert.equal(parentReviewForRun(run), undefined);
});
