import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureWaveBase, WaveCaptureResult } from "../src/execution/wave-repository";
import { createWorkerWorktree, removeWorktree } from "../src/execution/wave-worktrees";
import { createTaskInstructionEvidenceRecorder, runWaveWorker, resumeWaveWorker, buildWaveWorkerPrompt, type WaveWorkerTask, type WaveWorkerResult, type WaveWorkerContinuationInput } from "../src/execution/wave-worker";
import { normalizeConfig, resolvedWorkerResources, type ReviewGateConfig } from "../src/config";
import { resolve } from "node:path";
import { createCommittedRepository } from "./helpers/repository-copies";
import { afterExecutorPrompt } from "./helpers/worker-executor-script";

// Node reports writeability bits rather than the ACL on Windows. This checks
// the host's file-mode observation, not Windows access control.
const EXPECTED_PUBLISHED_MODE = process.platform === "win32" ? 0o666 : 0o600;

// ── helpers ──────────────────────────────────────────────────────────────────

async function mkTmp(prefix: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("acknowledged live steering is durable and appears in the effective executor task", async () => {
  const root = await mkTmp("pi-ww-steering-evidence-");
  try {
    const task = testTask();
    await writeFile(join(root, "task.json"), JSON.stringify({ version: 1, taskId: "task-live-steer", task }), "utf8");
    const evidence = createTaskInstructionEvidenceRecorder(task, root);
    let lastSteerOptions: { interrupt?: boolean } | undefined;
    const control = evidence.wrap({
      adapter: "test",
      generation: 1,
      capabilities: { steer: true, interrupt: true },
      steer: async (_instruction, _instructionId, options) => {
        lastSteerOptions = options;
        return { status: "acknowledged" as const, message: "delivered" };
      },
      interrupt: async () => ({ status: "acknowledged", message: "stopped" }),
    });

    assert.equal((await control!.steer("Write false instead.", "live-steer-1")).status, "acknowledged");
    assert.equal(lastSteerOptions, undefined);
    // The turn-interrupt option is forwarded to the underlying transport and
    // recorded durably like any acknowledged steer (issue #63).
    assert.equal((await control!.steer("Interrupt and write false.", "live-steer-2", { interrupt: true })).status, "acknowledged");
    assert.deepEqual(lastSteerOptions, { interrupt: true });
    await evidence.flush();

    const persisted = JSON.parse(await readFile(join(root, "task.json"), "utf8"));
    assert.deepEqual(persisted.task.authoritativeUpdates[0], {
      instructionId: "live-steer-1",
      action: "steer",
      instruction: "Write false instead.",
      acknowledgedAt: persisted.task.authoritativeUpdates[0].acknowledgedAt,
    });
    assert.deepEqual(
      persisted.task.authoritativeUpdates.map((item: { instructionId: string }) => item.instructionId),
      ["live-steer-1", "live-steer-2"],
    );
    assert.match(buildWaveWorkerPrompt(task, "/source", "/worker"), /\[steer:live-steer-1\] Write false instead\./);
    assert.match(buildWaveWorkerPrompt(task, "/source", "/worker"), /\[steer:live-steer-2\] Interrupt and write false\./);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Create a committed source repo and capture it. */
async function setupCapture(artifactDir: string): Promise<{ sourceDir: string; capture: WaveCaptureResult }> {
  const sourceDir = await mkTmp("pi-ww-src-");
  await createCommittedRepository(sourceDir, { "readme.md": "# hello\n", "app.js": "console.log('hi');\n" });
  const capture = await captureWaveBase({
    cwd: sourceDir,
    maxSnapshotBytes: 1_000_000,
    waveId: "test-wave",
    artifactDir,
  });
  return { sourceDir, capture };
}

async function git(args: string[], cwd: string): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const GIT_ENV = {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@test.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@test.com",
  };
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout.trim();
}

/** Create a fake executor that writes a file and returns a response. */
async function createFakeExecutor(root: string, artifactDir = root): Promise<{ command: string; capture: string }> {
  const command = join(root, "fake-executor.cjs");
  const capture = join(artifactDir, "executor-capture.json");
  await writeFile(command, afterExecutorPrompt([
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const capture = process.env.CAPTURE_PATH || ${JSON.stringify(capture)};`,
    "fs.writeFileSync(capture, JSON.stringify({",
    "  cwd: process.cwd(),",
    "  argv: process.argv.slice(2),",
    "}));",
    "// Write a file to simulate work",
    "fs.writeFileSync(path.join(process.cwd(), 'worker-output.txt'), 'worker done\\n');",
    "// Output in run-as-binary protocol format",
    "console.log(JSON.stringify({ type: 'session', sessionId: 'test-session-id' }));",
    "console.log(JSON.stringify({ type: 'assistant', text: 'Implemented the change.' }));",
  ]), "utf8");
  await chmod(command, 0o755);
  return { command, capture };
}

/** Create a fake executor that fails with a non-zero exit code. */
async function createFailingExecutor(root: string): Promise<{ command: string }> {
  const command = join(root, "failing-executor.cjs");
  await writeFile(command, [
    "console.log(JSON.stringify({ type: 'session', sessionId: 'fail-session' }));",
    "console.log(JSON.stringify({ type: 'assistant', text: '' }));",
    "process.exit(1);",
  ].join("\n"), "utf8");
  await chmod(command, 0o755);
  return { command };
}

/** Create a fake executor that times out. */
async function createTimeoutExecutor(root: string): Promise<{ command: string }> {
  const command = join(root, "timeout-executor.cjs");
  await writeFile(command, [
    "setTimeout(() => {",
    "  console.log(JSON.stringify({ type: 'session', sessionId: 'to-session' }));",
    "  console.log(JSON.stringify({ type: 'assistant', text: 'done' }));",
    "}, 60000);",
  ].join("\n"), "utf8");
  await chmod(command, 0o755);
  return { command };
}

/** Create a fake executor that produces no output. */
async function createEmptyExecutor(root: string): Promise<{ command: string }> {
  const command = join(root, "empty-executor.cjs");
  await writeFile(command, [
    "// Produces no output",
  ].join("\n"), "utf8");
  await chmod(command, 0o755);
  return { command };
}

function testTask(): WaveWorkerTask {
  return {
    title: "Test wave worker task",
    instructions: "Create worker-output.txt with the requested content.",
    acceptanceCriteria: ["worker-output.txt exists with content"],
  };
}

const NO_RETRY = {
  maxRetries: 0,
  baseDelayMs: 0,
  maxDelayMs: 0,
  jitter: false,
  maxSameIncidentRepeats: 0,
};

// ── tests ────────────────────────────────────────────────────────────────────

test("wave-worker prompt discloses snapshot contents and enforces mapped isolation", () => {
  const prompt = buildWaveWorkerPrompt({
    ...testTask(),
    instructions: "Edit /source/root/worker-output.txt.",
    acceptanceCriteria: ["/source/root/worker-output.txt exists"],
    relevantContext: "Inspect /source/root/app.js.",
  }, "/source/root", "/worker/root");

  // Prompt should disclose snapshot contents.
  assert.ok(
    prompt.includes("non-ignored untracked files"),
    "prompt should mention non-ignored untracked files",
  );
  assert.ok(
    prompt.includes("Git-ignored files are not present"),
    "prompt should state Git-ignored files are absent",
  );

  // Prompt should tell model not to manage commits.
  assert.ok(
    prompt.includes("Do not manage Git commits"),
    "prompt should tell model not to manage commits",
  );

  // Prompt should pin the detached-worktree ownership contract.
  assert.ok(
    prompt.includes("Workspace ownership contract (authoritative)"),
    "prompt should include the workspace ownership contract",
  );
  assert.ok(
    prompt.includes("detached-HEAD managed worktree at a synthetic captured base commit"),
    "prompt should distinguish the managed worktree from the source/target checkout",
  );
  assert.ok(
    prompt.includes("synthetic captured base commits the target workspace's uncommitted content into its tree"),
    "prompt should disclose that the base carries the target's uncommitted content",
  );
  assert.ok(
    prompt.includes("checking out any other commit resets this tree to that commit"),
    "prompt should describe the actual checkout risk without overclaiming",
  );
  assert.ok(
    prompt.includes("Creating a branch at the current commit only changes HEAD attachment"),
    "prompt should be accurate about same-commit branch creation",
  );
  assert.ok(
    prompt.includes("belongs to the target capture/landing checkout"),
    "prompt should place the named issue branch in the target checkout",
  );
  assert.ok(
    prompt.includes("Never check out, create, switch, or delete Git branches"),
    "prompt should forbid branch checkout and creation",
  );
  assert.ok(
    prompt.includes("The harness owns capture, checkpointing, and landing"),
    "prompt should assign checkpointing and landing to the harness",
  );

  // Prompt should include task info.
  assert.ok(
    prompt.includes("Test wave worker task"),
    "prompt should include task title",
  );
  assert.ok(
    prompt.includes("Acceptance criteria:"),
    "prompt should include acceptance criteria header",
  );
  assert.ok(prompt.includes("/worker/root/worker-output.txt exists"));
  assert.ok(prompt.includes("Inspect /worker/root/app.js."));
  assert.ok(!prompt.includes("/source/root"));
  assert.ok(
    prompt.lastIndexOf("Workspace isolation (authoritative)") > prompt.lastIndexOf("Acceptance criteria:"),
    "the final isolation directive must follow task-controlled text",
  );
  assert.ok(
    prompt.lastIndexOf("Workspace isolation (authoritative)") > prompt.lastIndexOf("Workspace ownership contract (authoritative)"),
    "the trailing isolation directive must carry the ownership rules after task text",
  );
  assert.ok(
    prompt.includes("never check out, create, switch, or delete Git branches"),
    "the trailing isolation directive must repeat the no-branch rule",
  );
  assert.ok(
    prompt.includes("treat it as context, not a checkout instruction"),
    "the trailing isolation directive must reframe branch mentions",
  );
});

test("research worker prompt requests a portable bounded summary and direct sources", () => {
  const prompt = buildWaveWorkerPrompt({
    ...testTask(),
    backgroundKind: "research",
    instructions: "Inspect the implementation without changing it.",
  }, "/source/root", "/worker/root");

  assert.match(prompt, /Begin with one `Summary:` line of at most 240 characters/);
  assert.match(prompt, /Cite repository paths and external URLs directly/);
  assert.match(prompt, /Do not cite child-local evidence IDs/);
  assert.match(prompt, /Workspace ownership contract \(authoritative\)/);
  assert.match(prompt, /Never check out, create, switch, or delete Git branches/);
});

test("wave-worker runs one executor turn and normalizes to candidate", async () => {
  const root = await mkTmp("pi-ww-run-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-1");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-1");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createFakeExecutor(root, artifactDir);
    const config = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "pi", model: "test-model" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [{ resourceId: "default" }] },
      },
      externalAgents: {
        "fake-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    // Override the executor adapter to use our fake.
    const fakeConfig: ReviewGateConfig = {
      ...config,
      execution: {
...config.execution,
workerResources: { "default": { selection: { source: "external", id: "fake-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
    };

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-1",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: fakeConfig,
    });

    assert.equal(result.status, "completed", "result should be completed");
    assert.equal(result.taskId, "task-1");
    assert.ok(result.candidate, "result should have candidate");
    assert.ok(result.candidate.differsFromBase, "candidate should differ from base");
    assert.equal(result.adapter, "run-as-binary");
    assert.ok(result.summary.includes("Implemented the change"), "summary should contain executor response");

    // Verify the worker output file is in the candidate tree.
    const content = await git(
      ["show", `${result.candidate.commitSha}:worker-output.txt`],
      worker.worktreeRoot,
    );
    assert.ok(content.includes("worker done"), "worker-output.txt should be in candidate tree");

    // Verify executor capture log is NOT in the candidate tree.
    const tree = await git(
      ["ls-tree", "-r", "--name-only", result.candidate.commitSha],
      worker.worktreeRoot,
    );
    assert.ok(!tree.includes("executor-capture.json"), "executor capture log should not be in candidate tree");

    // Verify artifact isolation: artifacts should be in the artifact dir, not the worktree.
    const completionArtifact = JSON.parse(await readFile(join(artifactDir, "completion.json"), "utf8"));
    assert.equal(completionArtifact.status, "completed");
    assert.equal(completionArtifact.taskId, "task-1");

    // Verify task.json was written.
    const taskArtifact = JSON.parse(await readFile(join(artifactDir, "task.json"), "utf8"));
    assert.equal(taskArtifact.taskId, "task-1");
    assert.equal(taskArtifact.task.title, "Test wave worker task");
    // Durable task publication leaves the expected host-reported mode and no temp litter.
    const taskPath = join(artifactDir, "task.json");
    assert.equal((await stat(taskPath)).mode & 0o777, EXPECTED_PUBLISHED_MODE);
    assert.equal(
      (await readdir(artifactDir)).some((name) => name.startsWith("task.json.tmp.")),
      false,
      "no task.json temp litter may survive",
    );

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker returns no_changes when executor makes no modifications", async () => {
  const root = await mkTmp("pi-ww-noc-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-noc");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-noc");
    await mkdir(artifactDir, { recursive: true });

    // Create a fake executor that does not modify any files.
    const command = join(root, "no-op-executor.cjs");
    await writeFile(command, afterExecutorPrompt([
      "console.log(JSON.stringify({ type: 'session', sessionId: 'noc-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'No changes needed.' }));",
    ]), "utf8");
    await chmod(command, 0o755);

    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "noop-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "noop-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-noc",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "no_changes", "result should be no_changes");
    assert.ok(result.candidate, "result should have candidate");
    assert.equal(result.candidate.differsFromBase, false, "candidate should not differ from base");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker returns executor_error on non-zero exit", async () => {
  const root = await mkTmp("pi-ww-err-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-err");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-err");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createFailingExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
retryPolicy: NO_RETRY,
workerResources: { "default": { selection: { source: "external", id: "fail-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "fail-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-err",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "executor_error", "result should be executor_error");
    assert.ok(result.error, "result should have error message");
    assert.ok(!result.candidate, "result should not have candidate on error");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker checkpoints and pauses when adapter initialization fails", async () => {
  const root = await mkTmp("pi-ww-adapter-init-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-adapter-init");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-adapter-init");
    const config = normalizeConfig({
      enabled: true,
      execution: {
workerResources: {
  "missing": {
    selection: { source: "external", id: "missing" },
    maxConcurrent: 1
  }
},
  routes: { execute: [{ resourceId: "missing" }], research: [] },
retryPolicy: NO_RETRY,
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-adapter-init",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "executor_error");
    assert.equal(result.checkpoint?.verified, true);
    const operation = JSON.parse(await readFile(join(artifactDir, "operation.json"), "utf8"));
    assert.equal(operation.state, "paused_recoverable");
    assert.equal(operation.checkpoint.verified, true);
    assert.equal(operation.assignments[0].outcome, "failed");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker checkpoints partial edits and automatically recovers a failed executor", async () => {
  const root = await mkTmp("pi-ww-retry-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-retry");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-retry");
    await mkdir(artifactDir, { recursive: true });
    const counter = join(root, "retry-count.txt");
    const command = join(root, "retry-executor.cjs");
    await writeFile(command, [
      "const fs=require('node:fs');",
      "const path=require('node:path');",
      `const counter=${JSON.stringify(counter)};`,
      // Wait for the prompt before counting the attempt or simulating a failure.
      "process.stdin.resume();process.stdin.once('end',()=>{",
      "const count=fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0;",
      "fs.writeFileSync(counter,String(count+1));",
      "console.log(JSON.stringify({type:'session',sessionId:'retry-session'}));",
      "if(count===0){",
      " fs.writeFileSync(path.join(process.cwd(),'partial.txt'),'preserved\\n');",
      " console.log(JSON.stringify({type:'error',message:'temporary provider failure'}));",
      " process.exit(1);",
      "}",
      "fs.writeFileSync(path.join(process.cwd(),'finished.txt'),'done\\n');",
      "console.log(JSON.stringify({type:'assistant',text:'Recovered and completed.'}));",
      "});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const config = normalizeConfig({
      enabled: true,
      execution: {
retryPolicy: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxSameIncidentRepeats: 2 },
workerResources: { "default": { selection: { source: "external", id: "retry-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "retry-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [command], timeoutMs: 15000 }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-retry",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.attempts, 2);
    assert.equal(result.incidents?.length, 1);
    assert.ok(result.checkpoint?.differsFromBase);
    assert.equal(await git(["show", `${result.candidate!.commitSha}:partial.txt`], worker.worktreeRoot), "preserved");
    assert.equal(await git(["show", `${result.candidate!.commitSha}:finished.txt`], worker.worktreeRoot), "done");
    const operation = JSON.parse(await readFile(join(artifactDir, "operation.json"), "utf8"));
    assert.equal(operation.attempts.length, 2);
    assert.equal(operation.incidents[0].resolvedBy, undefined);
    assert.equal(operation.incidents[0].resolution, "executor_recovered");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker hands a verified checkpoint to the next executor pool entry in a new session", async () => {
  const root = await mkTmp("pi-ww-failover-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-failover");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-failover");
    await mkdir(artifactDir, { recursive: true });
    const handoffCapture = join(root, "handoff-prompt.txt");
    const primaryCommand = join(root, "primary-fail.cjs");
    const fallbackCommand = join(root, "fallback-complete.cjs");
    await writeFile(primaryCommand, [
      "const fs=require('node:fs');",
      "const path=require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(),'partial.txt'),'preserve me\\n');",
      "console.log(JSON.stringify({type:'session',sessionId:'qwen-session'}));",
      "console.log(JSON.stringify({type:'error',message:'primary provider failed'}));",
      "process.exit(1);",
    ].join("\n"), "utf8");
    await writeFile(fallbackCommand, [
      "const fs=require('node:fs');",
      "const path=require('node:path');",
      `fs.writeFileSync(${JSON.stringify(handoffCapture)},fs.readFileSync(0,'utf8'));`,
      "if(!fs.existsSync(path.join(process.cwd(),'partial.txt'))) process.exit(2);",
      "fs.writeFileSync(path.join(process.cwd(),'finished.txt'),'done\\n');",
      "console.log(JSON.stringify({type:'session',sessionId:'deepseek-session'}));",
      "console.log(JSON.stringify({type:'assistant',text:'Completed from checkpoint.'}));",
    ].join("\n"), "utf8");
    await chmod(primaryCommand, 0o755);
    await chmod(fallbackCommand, 0o755);
    const config = normalizeConfig({
      enabled: true,
      execution: {
workerResources: {
  "qwen": {
    selection: { source: "external", id: "qwen" }, maxConcurrent: 1
  },
  "deepseek": {
    selection: { source: "external", id: "deepseek" }, maxConcurrent: 1
  }
},
  routes: { execute: [{ resourceId: "qwen" }, { resourceId: "deepseek" }], research: [] },
retryPolicy: NO_RETRY,
      },
      externalAgents: {
        "qwen": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [primaryCommand], timeoutMs: 15000 }
        },
        "deepseek": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [fallbackCommand], timeoutMs: 15000 }
        }
      },
    });
    const pool = resolvedWorkerResources(config);

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-failover",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      executorAssignment: { entry: pool[0]!, priority: 0 },
      acquireFailover: async (assignment) => assignment.priority === 0 ? { entry: pool[1]!, priority: 1 } : undefined,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.session?.id, "deepseek-session");
    assert.equal(result.model, undefined);
    assert.equal(await git(["show", `${result.candidate!.commitSha}:partial.txt`], worker.worktreeRoot), "preserve me");
    assert.equal(await git(["show", `${result.candidate!.commitSha}:finished.txt`], worker.worktreeRoot), "done");
    const handoff = await readFile(handoffCapture, "utf8");
    assert.match(handoff, /Executor handoff \(authoritative\)/);
    assert.match(handoff, /Verified checkpoint:/);
    const operation = JSON.parse(await readFile(join(artifactDir, "operation.json"), "utf8"));
    assert.equal(operation.generation, 1);
    assert.deepEqual(operation.assignments.map((assignment: { entryId: string; reason: string; outcome: string }) => ({
      entryId: assignment.entryId,
      reason: assignment.reason,
      outcome: assignment.outcome,
    })), [
      { entryId: "qwen", reason: "initial", outcome: "failed" },
      { entryId: "deepseek", reason: "failover", outcome: "completed" },
    ]);
    assert.equal(operation.incidents[0].resolution, "verified_checkpoint_failover");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker returns timeout on executor timeout", async () => {
  const root = await mkTmp("pi-ww-to-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-to");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-to");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createTimeoutExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
retryPolicy: NO_RETRY,
workerResources: { "default": { selection: { source: "external", id: "to-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "to-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 500, // Short timeout
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-to",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "timeout", "result should be timeout");
    assert.ok(result.error, "result should have error message");
    assert.ok(!result.candidate, "result should not have candidate on timeout");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker returns cancelled on abort signal", async () => {
  const root = await mkTmp("pi-ww-cancel-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-cancel");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-cancel");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createTimeoutExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "cancel-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "cancel-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 30000,
          }
        }
      },
    });

    const controller = new AbortController();
    // Abort after a brief delay.
    setTimeout(() => controller.abort(), 100);

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-cancel",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      signal: controller.signal,
    });

    assert.equal(result.status, "cancelled", "result should be cancelled");
    assert.ok(result.error, "result should have error message");
    assert.ok(!result.candidate, "result should not have candidate on cancel");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker returns executor_error on empty response", async () => {
  const root = await mkTmp("pi-ww-empty-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-empty");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-empty");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createEmptyExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
retryPolicy: NO_RETRY,
workerResources: { "default": { selection: { source: "external", id: "empty-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "empty-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-empty",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "executor_error", "result should be executor_error");
    assert.ok(result.error, "result should have error message");
    assert.ok(!result.candidate, "result should not have candidate on empty response");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker validates artifact directory is under waveRoot", async () => {
  const root = await mkTmp("pi-ww-artifact-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-artifact");

    // Artifact dir outside waveRoot should fail.
    const outsideArtifactDir = await mkTmp("pi-ww-outside-");

    const { command } = await createFakeExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "artifact-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "artifact-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    await assert.rejects(
      runWaveWorker({
        taskId: "task-artifact",
        task: testTask(),
        capture,
        worktree: worker,
        artifactDir: outsideArtifactDir,
        config,
        sourceRoot: capture.discovery.captureRoot,
      }),
      /not within|not under wave root/,
    );

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
    await rm(outsideArtifactDir, { recursive: true, force: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker validates artifact directory is outside worktree", async () => {
  const root = await mkTmp("pi-ww-artifact2-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-artifact2");

    // Artifact dir inside worktree should fail.
    const insideArtifactDir = join(worker.worktreeRoot, "artifacts");
    await mkdir(insideArtifactDir, { recursive: true });

    const { command } = await createFakeExecutor(root);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "artifact2-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "artifact2-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    await assert.rejects(
      runWaveWorker({
        taskId: "task-artifact2",
        task: testTask(),
        capture,
        worktree: worker,
        artifactDir: insideArtifactDir,
        config,
        sourceRoot: capture.discovery.captureRoot,
      }),
      /must be outside the worktree/,
    );

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker executor runs in effectiveCwd, not worktreeRoot", async () => {
  const root = await mkTmp("pi-ww-cwd-");
  try {
    // Create a source repo with a subdirectory.
    const sourceDir = await mkTmp("pi-ww-cwd-src-");
    await git(["init", "--quiet"], sourceDir);
    const subDir = join(sourceDir, "src");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "app.js"), "console.log('hi');\n", "utf8");
    await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
    await git(["add", "."], sourceDir);
    await git(["commit", "--quiet", "-m", "init"], sourceDir);

    const capture = await captureWaveBase({
      cwd: subDir, // cwd is the subdirectory
      maxSnapshotBytes: 1_000_000,
      waveId: "cwd-wave",
      artifactDir: root,
    });

    const worker = await createWorkerWorktree(capture, "task-cwd");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-cwd");
    await mkdir(artifactDir, { recursive: true });

    // Create a fake executor that records its cwd.
    const capturePath = join(root, "cwd-capture.json");
    const command = join(root, "cwd-executor.cjs");
    await writeFile(command, afterExecutorPrompt([
      "const fs = require('node:fs');",
      `const capturePath = ${JSON.stringify(capturePath)};`,
      "fs.writeFileSync(capturePath, JSON.stringify({ cwd: process.cwd() }));",
      "fs.writeFileSync('worker-output.txt', 'done\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'cwd-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'done' }));",
    ]), "utf8");
    await chmod(command, 0o755);

    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "cwd-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "cwd-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-cwd",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "completed");

    // Verify the executor ran in the effectiveCwd (subdirectory), not worktreeRoot.
    const cwdCapture = JSON.parse(await readFile(capturePath, "utf8"));
    assert.equal(cwdCapture.cwd, worker.effectiveCwd, "executor should run in effectiveCwd");
    assert.notEqual(cwdCapture.cwd, worker.worktreeRoot, "executor should not run in worktreeRoot");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker does not mutate source repository", async () => {
  const root = await mkTmp("pi-ww-source-");
  try {
    const { sourceDir, capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-source");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-source");
    await mkdir(artifactDir, { recursive: true });

    // Record source state before.
    const beforeRefs = await git(["for-each-ref", "--format=%(refname)"], sourceDir);

    const { command } = await createFakeExecutor(root, artifactDir);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "source-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "source-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-source",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(result.status, "completed");

    // Verify source repo was not mutated.
    const afterRefs = await git(["for-each-ref", "--format=%(refname)"], sourceDir);
    assert.equal(beforeRefs, afterRefs, "source repo refs should not change");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker result type carries all required fields", async () => {
  const root = await mkTmp("pi-ww-type-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-type");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-type");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createFakeExecutor(root, artifactDir);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "type-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "type-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const result: WaveWorkerResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-type",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.ok(typeof result.status === "string", "status should be a string");
    assert.ok(typeof result.taskId === "string", "taskId should be a string");
    assert.ok(typeof result.title === "string", "title should be a string");
    assert.ok(typeof result.summary === "string", "summary should be a string");
    assert.ok(typeof result.adapter === "string", "adapter should be a string");
    assert.ok(result.session, "result should have session");
    assert.ok(result.turn, "result should have turn");
    assert.ok(result.candidate, "result should have candidate");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wave-worker progress callbacks are invoked", async () => {
  const root = await mkTmp("pi-ww-progress-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-progress");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-progress");
    await mkdir(artifactDir, { recursive: true });

    const { command } = await createFakeExecutor(root, artifactDir);
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "progress-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "progress-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    const phases: string[] = [];
    const result = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-progress",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      onUpdate: (update) => phases.push(update.phase),
    });

    assert.equal(result.status, "completed");
    assert.ok(phases.includes("starting"), "should have starting phase");
    assert.ok(phases.includes("executing"), "should have executing phase");
    assert.ok(phases.includes("completing"), "should have completing phase");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── continuation (resume) tests ─────────────────────────────────────────────

test("resumeWaveWorker resumes the exact prior session", async () => {
  const root = await mkTmp("pi-ww-resume-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume");
    await mkdir(artifactDir, { recursive: true });

    // Create a fake executor that records the session ID it receives.
    const capturePath = join(root, "resume-capture.json");
    const command = join(root, "resume-executor.cjs");
    await writeFile(command, afterExecutorPrompt([
      "const fs = require('node:fs');",
      `const capturePath = ${JSON.stringify(capturePath)};`,
      "fs.writeFileSync(capturePath, JSON.stringify({",
      "  sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID,",
      "  operation: process.env.PI_REVIEW_EXECUTOR_OPERATION,",
      "}));",
      "// Write a file to simulate work",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'correction.txt'), 'corrected\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Applied corrections.' }));",
    ]), "utf8");
    await chmod(command, 0o755);

    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    // First run: initial turn.
    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
    });

    assert.equal(firstResult.status, "completed");
    assert.ok(firstResult.session, "first result should have session");
    assert.ok(firstResult.candidate, "first result should have candidate");

    // Resume with the prior session.
    const resumeResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      priorResult: firstResult,
      feedback: "Please fix the issue.",
      turn: 2,
    });

    assert.equal(resumeResult.status, "completed");

    // Verify the adapter received the exact prior session ID.
    const resumeCapture = JSON.parse(await readFile(capturePath, "utf8"));
    assert.equal(resumeCapture.sessionId, firstResult.session!.id, "adapter should receive the exact prior session ID");
    assert.equal(resumeCapture.operation, "resume", "adapter should receive resume operation");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Canonical resume semantics (issue #67 integration correction): a recorded
 * prior assignment never steers resume. Without a caller lease the configured
 * default resource serves the turn; an explicit caller lease always wins.
 */
test("resumeWaveWorker uses the configured default without a caller lease and honors an explicit lease", async () => {
  const root = await mkTmp("pi-ww-resume-canonical-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume-canonical");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume-canonical");
    await mkdir(artifactDir, { recursive: true });

    // Two distinct executor scripts so the served resource is observable.
    const captureA = join(root, "capture-a.json");
    const captureB = join(root, "capture-b.json");
    const writeExecutor = async (id: string, capturePath: string, marker: string) => {
      const command = join(root, `${id}.cjs`);
      await writeFile(command, afterExecutorPrompt([
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
        "  sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID,",
        "  operation: process.env.PI_REVIEW_EXECUTOR_OPERATION,",
        "}));",
        `fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(marker)}), 'done\\n');`,
        "console.log(JSON.stringify({ type: 'session', sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));",
        "console.log(JSON.stringify({ type: 'assistant', text: 'Applied corrections.' }));",
      ]), "utf8");
      await chmod(command, 0o755);
      return command;
    };
    const commandA = await writeExecutor("exec-a", captureA, "correction-a.txt");
    const commandB = await writeExecutor("exec-b", captureB, "correction-b.txt");

    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
        workerResources: {
          "resource-a": {
            selection: { source: "external", id: "exec-a" }, maxConcurrent: 1
          },
          "resource-b": {
            selection: { source: "external", id: "exec-b" }, maxConcurrent: 1
          }
        },
          routes: { execute: [{ resourceId: "resource-a" }, { resourceId: "resource-b" }], research: [] },
        retryPolicy: NO_RETRY,
      },
      externalAgents: {
        "exec-a": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [commandA], timeoutMs: 15000 }
        },
        "exec-b": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [commandB], timeoutMs: 15000 }
        }
      },
    });
    const pool = resolvedWorkerResources(config);

    // First turn on the nondefault resource via an explicit lease so the
    // operation record durably points at resource-b.
    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume-canonical",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      executorAssignment: { entry: pool[1]!, priority: 1 },
    });
    assert.equal(firstResult.status, "completed");
    assert.ok(firstResult.candidate);
    assert.ok(existsSync(captureB), "first turn should run on resource-b");
    assert.ok(!existsSync(captureA), "first turn should not touch resource-a");

    // Resume without a caller lease: the configured default (resource-a)
    // serves the turn even though the record points at the nondefault
    // resource. No recorded-assignment migration, no failover policy.
    await rm(captureA, { force: true });
    await rm(captureB, { force: true });
    const updates: string[] = [];
    const defaultResume = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume-canonical",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      priorResult: firstResult,
      feedback: "Please fix the issue.",
      turn: 2,
      onUpdate: (update) => updates.push(update.message),
    });
    assert.equal(defaultResume.status, "completed");
    assert.ok(existsSync(captureA), "unleased resume must run on the configured default resource");
    assert.ok(!existsSync(captureB), "unleased resume must not replay the recorded nondefault resource");
    assert.ok(
      updates.some((message) => /current \/review-settings changed the executor assignment/.test(message)),
      "changed recorded assignment must still announce a new session",
    );

    // Resume with an explicit caller lease on resource-b: the lease wins.
    await rm(captureA, { force: true });
    await rm(captureB, { force: true });
    const leasedResume = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume-canonical",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      priorResult: defaultResume,
      feedback: "Please fix the issue again.",
      turn: 3,
      executorAssignment: { entry: pool[1]!, priority: 1 },
    });
    assert.equal(leasedResume.status, "completed");
    assert.ok(existsSync(captureB), "explicit caller lease must win over the configured default");
    assert.ok(!existsSync(captureA), "explicit caller lease must bypass the configured default");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker correction changes produce replacement sole-base-parent candidate", async () => {
  const root = await mkTmp("pi-ww-resume2-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume2");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume2");
    await mkdir(artifactDir, { recursive: true });

    // First run executor: writes initial file.
    const firstCommand = join(root, "resume2-first.cjs");
    await writeFile(firstCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'initial.txt'), 'initial content\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'first-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Initial changes.' }));",
    ]), "utf8");
    await chmod(firstCommand, 0o755);

    const firstConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume2-first" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume2-first": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [firstCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    // First run.
    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume2",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: firstConfig,
    });

    assert.equal(firstResult.status, "completed");
    const firstCandidate = firstResult.candidate!;

    // Resume executor: writes different correction file.
    const resumeCommand = join(root, "resume2-correction.cjs");
    await writeFile(resumeCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'correction.txt'), 'corrected content\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Applied corrections.' }));",
    ]), "utf8");
    await chmod(resumeCommand, 0o755);

    const resumeConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume2-correction" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume2-correction": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [resumeCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    // Resume with corrections. The changed executor selection must use a new
    // session and the verified checkpoint handoff rather than attempting to
    // attach the old executor's native session.
    const updates: string[] = [];
    const resumeResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume2",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: resumeConfig,
      priorResult: firstResult,
      feedback: "Please fix the issue.",
      turn: 2,
      onUpdate: (update) => updates.push(update.message),
    });

    assert.equal(resumeResult.status, "completed");
    assert.notEqual(resumeResult.session?.id, firstResult.session?.id, "changed executor settings must start a fresh session");
    assert.ok(updates.some((message) => /current \/review-settings changed the executor assignment/.test(message)));
    const resumeCandidate = resumeResult.candidate!;

    // The new candidate should have a different SHA (correction changed files).
    assert.notEqual(resumeCandidate.commitSha, firstCandidate.commitSha, "resume candidate should differ from first");

    // With content-addressed snapshot refs, each tree pins its own immutable
    // ref; the first candidate's ref must remain unchanged and pin the first
    // commit, and the resumed candidate ref must pin the new commit.
    assert.notEqual(resumeCandidate.candidateRef, firstCandidate.candidateRef, "different trees pin different snapshot refs");
    const firstRefSha = await git(["rev-parse", firstCandidate.candidateRef], capture.repositoryPath);
    assert.equal(firstRefSha, firstCandidate.commitSha, "first snapshot ref must be unchanged");
    const resumeRefSha = await git(["rev-parse", resumeCandidate.candidateRef], capture.repositoryPath);
    assert.equal(resumeRefSha, resumeCandidate.commitSha, "resumed candidate ref pins the new commit");

    // Verify the candidate has the wave base as its sole parent.
    const parentCount = await git(
      ["cat-file", "-p", resumeCandidate.commitSha],
      worker.worktreeRoot,
    ).then((output) => output.split("\n").filter((l) => l.startsWith("parent ")).length);
    assert.equal(parentCount, 1, "candidate should have exactly one parent");

    const parentSha = await git(
      ["rev-parse", `${resumeCandidate.commitSha}^`],
      worker.worktreeRoot,
    );
    assert.equal(parentSha, capture.baseCommit, "sole parent should be the wave base");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker unchanged confirmation reports no_changes only when truly unchanged relative to base", async () => {
  const root = await mkTmp("pi-ww-resume3-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume3");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume3");
    await mkdir(artifactDir, { recursive: true });

    // Create a fake executor that does NOT modify any files (confirmation).
    const command = join(root, "resume3-executor.cjs");
    await writeFile(command, afterExecutorPrompt([
      "console.log(JSON.stringify({ type: 'session', sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'No changes needed, confirming.' }));",
    ]), "utf8");
    await chmod(command, 0o755);

    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume3-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume3-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [command],
            timeoutMs: 15000,
          }
        }
      },
    });

    // First run: make some changes.
    const firstCommand = join(root, "resume3-first.cjs");
    await writeFile(firstCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'initial.txt'), 'initial\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'first-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Initial changes.' }));",
    ]), "utf8");
    await chmod(firstCommand, 0o755);

    const firstConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume3-first" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume3-first": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [firstCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume3",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: firstConfig,
    });

    assert.equal(firstResult.status, "completed");
    assert.ok(firstResult.candidate!.differsFromBase, "first candidate should differ from base");

    // The worktree is already at the first candidate state (normalizeCandidate reset HEAD).
    // The executor does not modify files, so the tree should still differ from base.
    const resumeResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume3",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config,
      priorResult: firstResult,
      feedback: "Confirm the changes are correct.",
      turn: 2,
    });

    // Since the worktree still has the initial.txt file (differs from base),
    // the status should be "completed", not "no_changes".
    assert.equal(resumeResult.status, "completed", "should be completed when tree differs from base");
    assert.ok(resumeResult.candidate!.differsFromBase, "candidate should differ from base");

    // The treeSha should be the same as the prior candidate (no changes made).
    assert.equal(resumeResult.candidate!.treeSha, firstResult.candidate!.treeSha, "treeSha should be unchanged");

    // Now test the actual no_changes branch: create a new worktree and resume
    // with an executor that reverts all changes (deletes initial.txt).
    const revertWorker = await createWorkerWorktree(capture, "task-resume3-revert");
    const revertArtifactDir = join(capture.waveRoot, "artifacts", "task-resume3-revert");
    await mkdir(revertArtifactDir, { recursive: true });

    // First run on the revert worktree: make some changes.
    const revertFirstCommand = join(root, "resume3-revert-first.cjs");
    await writeFile(revertFirstCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'initial.txt'), 'initial\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'revert-first-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Initial changes.' }));",
    ]), "utf8");
    await chmod(revertFirstCommand, 0o755);

    const revertFirstConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume3-revert-first" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume3-revert-first": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [revertFirstCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const revertFirstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume3-revert",
      task: testTask(),
      capture,
      worktree: revertWorker,
      artifactDir: revertArtifactDir,
      config: revertFirstConfig,
    });

    assert.equal(revertFirstResult.status, "completed");
    assert.ok(revertFirstResult.candidate!.differsFromBase, "revert first candidate should differ from base");

    // Resume executor: deletes the file created in the first run.
    const revertCommand = join(root, "resume3-revert.cjs");
    await writeFile(revertCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const filePath = path.join(process.cwd(), 'initial.txt');",
      "if (fs.existsSync(filePath)) fs.unlinkSync(filePath);",
      "console.log(JSON.stringify({ type: 'session', sessionId: process.env.PI_REVIEW_EXECUTOR_SESSION_ID }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Reverted all changes.' }));",
    ]), "utf8");
    await chmod(revertCommand, 0o755);

    const revertConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume3-revert" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume3-revert": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [revertCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const revertResumeResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume3-revert",
      task: testTask(),
      capture,
      worktree: revertWorker,
      artifactDir: revertArtifactDir,
      config: revertConfig,
      priorResult: revertFirstResult,
      feedback: "Revert all changes.",
      turn: 2,
    });

    // Since the executor deleted the file, the tree should match the base.
    assert.equal(revertResumeResult.status, "no_changes", "should be no_changes when tree matches base");
    assert.equal(revertResumeResult.candidate!.differsFromBase, false, "candidate should not differ from base");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
    await removeWorktree(revertWorker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker failure paths do not pin accepted refs", async () => {
  const root = await mkTmp("pi-ww-resume4-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume4");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume4");
    await mkdir(artifactDir, { recursive: true });

    // First run: successful.
    const firstCommand = join(root, "resume4-first.cjs");
    await writeFile(firstCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'initial.txt'), 'initial\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'first-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Initial changes.' }));",
    ]), "utf8");
    await chmod(firstCommand, 0o755);

    const firstConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume4-first" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume4-first": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [firstCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume4",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: firstConfig,
    });

    assert.equal(firstResult.status, "completed");

    // Resume with a failing executor (non-zero exit).
    const failCommand = join(root, "resume4-fail.cjs");
    await writeFile(failCommand, [
      "console.log(JSON.stringify({ type: 'session', sessionId: 'fail-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: '' }));",
      "process.exit(1);",
    ].join("\n"), "utf8");
    await chmod(failCommand, 0o755);

    const failConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume4-fail" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume4-fail": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [failCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const failResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume4",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: failConfig,
      priorResult: firstResult,
      feedback: "Please fix.",
      turn: 2,
    });

    assert.equal(failResult.status, "executor_error");
    assert.ok(!failResult.candidate, "failure should not produce a candidate");

    // Verify no accepted worker ref was created.
    const acceptedRef = `refs/pi-review-gate/waves/${capture.waveId}/workers/task-resume4`;
    const refExists = await git(
      ["rev-parse", "--verify", acceptedRef],
      worker.worktreeRoot,
    ).catch(() => null);
    assert.equal(refExists, null, "no accepted worker ref should exist");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker returns cancelled on abort signal", async () => {
  const root = await mkTmp("pi-ww-resume5-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume5");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume5");
    await mkdir(artifactDir, { recursive: true });

    // First run: successful.
    const firstCommand = join(root, "resume5-first.cjs");
    await writeFile(firstCommand, afterExecutorPrompt([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.cwd(), 'initial.txt'), 'initial\\n');",
      "console.log(JSON.stringify({ type: 'session', sessionId: 'first-session' }));",
      "console.log(JSON.stringify({ type: 'assistant', text: 'Initial changes.' }));",
    ]), "utf8");
    await chmod(firstCommand, 0o755);

    const firstConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume5-first" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume5-first": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [firstCommand],
            timeoutMs: 15000,
          }
        }
      },
    });

    const firstResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume5",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: firstConfig,
    });

    assert.equal(firstResult.status, "completed");

    // Resume with a slow executor and abort.
    const slowCommand = join(root, "resume5-slow.cjs");
    await writeFile(slowCommand, [
      "setTimeout(() => {",
      "  console.log(JSON.stringify({ type: 'session', sessionId: 'slow-session' }));",
      "  console.log(JSON.stringify({ type: 'assistant', text: 'done' }));",
      "}, 60000);",
    ].join("\n"), "utf8");
    await chmod(slowCommand, 0o755);

    const slowConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "resume5-slow" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "resume5-slow": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [slowCommand],
            timeoutMs: 30000,
          }
        }
      },
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const cancelResult = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId: "task-resume5",
      task: testTask(),
      capture,
      worktree: worker,
      artifactDir,
      config: slowConfig,
      priorResult: firstResult,
      feedback: "Please fix.",
      turn: 2,
      signal: controller.signal,
    });

    assert.equal(cancelResult.status, "cancelled");
    assert.ok(!cancelResult.candidate, "cancelled should not produce a candidate");

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker rejects turn < 2", async () => {
  const root = await mkTmp("pi-ww-resume6-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume6");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume6");
    await mkdir(artifactDir, { recursive: true });

    const fakeResult: WaveWorkerResult = {
      status: "completed",
      taskId: "task-resume6",
      title: "Test",
      summary: "done",
      session: { adapter: "test", id: "test-session" },
      candidate: {
        commitSha: capture.baseCommit,
        treeSha: capture.baseCommit,
        candidateRef: "refs/test",
        differsFromBase: false,
      },
      adapter: "test",
    };

    const dummyConfig: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "dummy-exec" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "dummy-exec": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [join(root, "dummy.cjs")],
            timeoutMs: 15000,
          }
        }
      },
    });

    await assert.rejects(
      resumeWaveWorker({
        taskId: "task-resume6",
        task: testTask(),
        capture,
        worktree: worker,
        artifactDir,
        config: dummyConfig,
        sourceRoot: capture.discovery.captureRoot,
        priorResult: fakeResult,
        feedback: "fix",
        turn: 1,
      }),
      /turn must be >= 2/,
    );

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker requires a prior candidate checkpoint", async () => {
  const root = await mkTmp("pi-ww-resume7-");
  try {
    const { capture } = await setupCapture(root);
    const worker = await createWorkerWorktree(capture, "task-resume7");
    const artifactDir = join(capture.waveRoot, "artifacts", "task-resume7");
    await mkdir(artifactDir, { recursive: true });

    const dummyConfig7: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
workerResources: { "default": { selection: { source: "external", id: "dummy-exec7" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "dummy-exec7": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [join(root, "dummy7.cjs")],
            timeoutMs: 15000,
          }
        }
      },
    });

    const noCandidateResult: WaveWorkerResult = {
      status: "completed",
      taskId: "task-resume7",
      title: "Test",
      summary: "done",
      session: { adapter: "test", id: "test-session" },
      adapter: "test",
    };

    await assert.rejects(
      resumeWaveWorker({
        taskId: "task-resume7",
        task: testTask(),
        capture,
        worktree: worker,
        artifactDir,
        config: dummyConfig7,
        sourceRoot: capture.discovery.captureRoot,
        priorResult: noCandidateResult,
        feedback: "fix",
        turn: 2,
      }),
      /prior result with a candidate/,
    );

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumeWaveWorker recovers candidate-less read-only research from its verified unchanged checkpoint", async () => {
  const root = await mkTmp("pi-ww-research-resume-");
  try {
    const { capture } = await setupCapture(root);
    const taskId = "task-research-resume";
    const task: WaveWorkerTask = {
      title: "Research recovery",
      instructions: "Inspect the repository and report.",
      acceptanceCriteria: ["Return a report"],
      backgroundKind: "research",
    };
    const worker = await createWorkerWorktree(capture, taskId);
    const artifactDir = join(capture.waveRoot, "artifacts", taskId);
    await mkdir(artifactDir, { recursive: true });

    const executor = join(root, "research-resume.cjs");
    await writeFile(executor, [
      "if(process.env.PI_REVIEW_EXECUTOR_TURN==='1')process.exit(1);",
      afterExecutorPrompt([
        "console.log(JSON.stringify({type:'session',sessionId:'research-resumed-session'}));",
        "console.log(JSON.stringify({type:'assistant',text:'Summary: recovered research report.'}));",
      ]),
    ].join("\n"), "utf8");
    const config: ReviewGateConfig = normalizeConfig({
      enabled: true,
      execution: {
retryPolicy: NO_RETRY,
workerResources: { "default": { selection: { source: "external", id: "research-executor" }, maxConcurrent: 1 } },
  routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      externalAgents: {
        "research-executor": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: {
            protocol: "pi-review-executor-jsonl-v1",
            args: [executor],
            timeoutMs: 15000,
          }
        }
      },
    });
    const priorResult = await runWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId,
      task,
      capture,
      worktree: worker,
      artifactDir,
      config,
    });
    assert.equal(priorResult.status, "executor_error");
    assert.equal(priorResult.candidate, undefined);
    assert.equal(priorResult.checkpoint?.verified, true);
    assert.equal(priorResult.checkpoint?.differsFromBase, false);
    assert.deepEqual(priorResult.checkpoint?.changedPaths, []);

    await assert.rejects(
      resumeWaveWorker({
        sourceRoot: capture.discovery.captureRoot,
        taskId,
        task,
        capture,
        worktree: worker,
        artifactDir,
        config,
        priorResult: {
          ...priorResult,
          checkpoint: { ...priorResult.checkpoint!, treeSha: "0".repeat(40) },
        },
        feedback: "Continue.",
        turn: 2,
      }),
      /checkpoint does not match the prior durable result/,
    );

    const mutationPath = join(worker.worktreeRoot, "research-mutation.txt");
    await writeFile(mutationPath, "not allowed\n", "utf8");
    await assert.rejects(
      resumeWaveWorker({
        sourceRoot: capture.discovery.captureRoot,
        taskId,
        task,
        capture,
        worktree: worker,
        artifactDir,
        config,
        priorResult,
        feedback: "Continue.",
        turn: 2,
      }),
      /private workspace changed after the prior turn.*research-mutation\.txt/,
    );
    await rm(mutationPath, { force: true });

    const resumed = await resumeWaveWorker({
      sourceRoot: capture.discovery.captureRoot,
      taskId,
      task,
      capture,
      worktree: worker,
      artifactDir,
      config,
      priorResult,
      feedback: "Finish the report from the retained session and workspace.",
      turn: 2,
    });
    assert.equal(resumed.status, "no_changes");
    assert.equal(resumed.candidate?.differsFromBase, false);
    assert.match(resumed.turn?.text ?? "", /recovered research report/);

    await removeWorktree(worker.worktreeRoot, capture.repositoryPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
