import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { WaveCaptureError, WaveCaptureResult } from "../src/execution/wave-repository";
import {
  removeWorktree,
  workerRefName,
  isWorktreeClean,
} from "../src/execution/wave-worktrees";
import {
  executeWave,
  type WaveControllerInput,
  type WavePhase,
  type WaveProgressUpdate,
} from "../src/execution/wave-controller";
import type { ReviewGateConfig } from "../src/config";
import type { WaveWorkerTask } from "../src/execution/wave-worker";
import { agentCatalog } from "./helpers";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

// Process startup can be several seconds on loaded CI/Linux hosts. These are
// behavioral controller tests, not executor-timeout tests, so keep ample room.
const TEST_EXECUTOR_TIMEOUT_MS = 30_000;

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout.trim();
}

async function gitInRepo(args: string[], repoPath: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoPath,
    env: { ...process.env, ...GIT_ENV, GIT_DIR: repoPath },
  });
  return stdout.trim();
}

async function mkTmp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

/**
 * Bounded, prompt-free diagnostics for wave tasks that did not settle to an
 * eligible status. Surfaces the recorded error plus executor incidents and
 * attempt counts from the task result (falling back to the owned operation
 * record) so a hosted failure names the actual cause — for example an exit
 * code or a git error — instead of only the resulting status.
 */
async function describeTaskFailures(result: {
  waveRoot: string;
  taskResults: Array<{
    taskId: string;
    status: string;
    summary?: string;
    error?: string;
    incidents?: Array<{ attempt?: number; cause?: string; stage?: string; message?: string; retryable?: boolean; terminalCode?: string }>;
    attempts?: number;
    operationRecord?: string;
  }>;
}): Promise<string> {
  const lines: string[] = [];
  for (const tr of result.taskResults) {
    if (tr.status === "completed_unreviewed" || tr.status === "accepted") continue;
    lines.push(`task ${tr.taskId}: status=${tr.status}`);
    const detail = tr.error ?? tr.summary;
    if (detail) lines.push(`  detail: ${String(detail).slice(0, 400)}`);
    let incidents = tr.incidents;
    if ((!incidents || incidents.length === 0) && tr.operationRecord) {
      try {
        const op = JSON.parse(await readFile(tr.operationRecord, "utf8")) as { incidents?: typeof incidents };
        incidents = op.incidents;
      } catch {
        // Operation record unavailable; the recorded detail above still shows.
      }
    }
    for (const inc of (incidents ?? []).slice(0, 5)) {
      lines.push(
        `  incident a${inc.attempt} ${inc.cause}@${inc.stage}: ${String(inc.message ?? "").slice(0, 300)}` +
          `${inc.retryable ? "" : " (non-retryable)"}` +
          (inc.terminalCode ? ` terminal=${inc.terminalCode}` : ""),
      );
    }
    if (typeof tr.attempts === "number") {
      lines.push(`  attempts: ${tr.attempts}`);
    }
  }
  return lines.length > 0 ? `\n${lines.join("\n")}` : "";
}

/** Minimal view of the wave manifest used by synchronization barriers. */
interface ManifestTaskView {
  taskId: string;
  status: string;
}

interface ManifestView {
  revision?: number;
  tasks: ManifestTaskView[];
}

/**
 * Poll until every file exists. Bounded safety net for fixture readiness
 * (e.g., executor processes reaching a gate); the deadline is generous and is
 * not part of the assertion under test.
 */
async function waitForFiles(paths: string[], timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const missing = (await Promise.all(paths.map(async (p) => {
      try {
        await access(p);
        return undefined;
      } catch {
        return p;
      }
    }))).filter((p): p is string => p !== undefined);
    if (missing.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}: missing ${missing.join(", ")}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Poll the atomically-published manifest until predicate matches and return
 * the first matching document. Waiting for a specific published revision is an
 * event boundary (the durable write has landed), not assertion retry.
 */
async function waitForManifest(
  manifestPath: string,
  timeoutMs: number,
  predicate: (manifest: ManifestView) => boolean,
  label: string,
): Promise<ManifestView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as ManifestView;
      if (predicate(manifest)) return manifest;
    } catch {
      // Not published yet; retry until the deadline.
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Build a ReviewGateConfig with a file-writing fake executor.
 * The executor writes a file into the worktree so the lifecycle produces
 * a real candidate that gets pinned as completed_unreviewed.
 */
function makeConfigWithWritingExecutor(): ReviewGateConfig {
  return {
enabled: false,
modeCycleShortcut: "alt+m",
operatingMode: "orchestrate",
reviewerTimeoutMs: 600_000,
executorTimeoutMs: 1_800_000,
maxCorrectionCycles: 0,
implementationGuidanceAfterCorrectionAttempts: 1,
maxPatchBytes: 200_000,
maxFileBytes: 1_048_576,
maxSnapshotBytes: 52_428_800,
retainBundles: "never",
execution: {
      workerResources: { "default": { selection: { source: "external", id: "fake-writer" }, maxConcurrent: 4 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
    },
externalAgents: {
  "fake-writer": {
    adapter: "run-as-binary",
    command: process.execPath,
    args: [],
    execution: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.on('data',()=>{});",
          "process.stdin.on('end',()=>{",
          '  const fs=require("fs");',
          '  const p=require("path").join(process.cwd(),"output.txt");',
          '  fs.writeFileSync(p,"hello from worker\\n");',
          '  process.stdout.write(JSON.stringify({type:"session",sessionId:"fake"})+"\\n");',
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"Done."})+"\\n");',
          "  process.exit(0);",
          "});",
        ].join(""),
      ],
      timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  };
}

/**
 * Build a ReviewGateConfig with a throwing fake executor.
 * The executor exits with code 1 so the lifecycle returns executor_error.
 */
function makeConfigWithFailingExecutor(): ReviewGateConfig {
  return {
enabled: false,
modeCycleShortcut: "alt+m",
operatingMode: "orchestrate",
reviewerTimeoutMs: 600_000,
executorTimeoutMs: 1_800_000,
maxCorrectionCycles: 0,
implementationGuidanceAfterCorrectionAttempts: 1,
maxPatchBytes: 200_000,
maxFileBytes: 1_048_576,
maxSnapshotBytes: 52_428_800,
retainBundles: "never",
execution: {
      workerResources: { "default": { selection: { source: "external", id: "fake-fail" }, maxConcurrent: 4 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
    },
externalAgents: {
  "fake-fail": {
    adapter: "run-as-binary",
    command: process.execPath,
    args: [],
    execution: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.on('data',()=>{});",
          "process.stdin.on('end',()=>{",
          '  process.stdout.write(JSON.stringify({type:"session",sessionId:"fake"})+"\\n");',
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"fail"})+"\\n");',
          "  process.exit(1);",
          "});",
        ].join(""),
      ],
      timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  };
}

/**
 * Build a ReviewGateConfig with a mixed executor that fails for tasks
 * whose title contains "FAILTHISONE" and succeeds otherwise.
 */
function makeConfigWithMixedExecutor(): ReviewGateConfig {
  return {
enabled: false,
modeCycleShortcut: "alt+m",
operatingMode: "orchestrate",
reviewerTimeoutMs: 600_000,
executorTimeoutMs: 1_800_000,
maxCorrectionCycles: 0,
implementationGuidanceAfterCorrectionAttempts: 1,
maxPatchBytes: 200_000,
maxFileBytes: 1_048_576,
maxSnapshotBytes: 52_428_800,
retainBundles: "never",
execution: {
      workerResources: { "default": { selection: { source: "external", id: "fake-mixed" }, maxConcurrent: 4 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
    },
externalAgents: {
  "fake-mixed": {
    adapter: "run-as-binary",
    command: process.execPath,
    args: [],
    execution: {
      args: [
        "-e",
        [
          "let input='';",
          "process.stdin.on('data',(d)=>{input+=d;});",
          "process.stdin.on('end',()=>{",
          '  const fs=require("fs");',
          '  process.stdout.write(JSON.stringify({type:"session",sessionId:"fake"})+"\\n");',
          '  if(input.includes("FAILTHISONE")){',
          '    process.stdout.write(JSON.stringify({type:"assistant",text:"fail"})+"\\n");',
          "    process.exit(1);",
          "  }",
          '  const p=require("path").join(process.cwd(),"output.txt");',
          '  fs.writeFileSync(p,"hello from worker\\n");',
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"Done."})+"\\n");',
          "  process.exit(0);",
          "});",
        ].join(""),
      ],
      timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  };
}

/**
 * Build a ReviewGateConfig with a file-gated fake executor for deterministic
 * in-flight synchronization. Each spawned executor signals readiness by
 * writing <gateDir>/ready-<taskId> (taskId derived from the worktree directory
 * name) and then blocks until the test writes <gateDir>/release-<taskId>. On
 * release it writes output.txt so the lifecycle produces a real candidate that
 * gets pinned as completed_unreviewed.
 */
function makeConfigWithGatedExecutor(gateDir: string): ReviewGateConfig {
  return {
enabled: false,
modeCycleShortcut: "alt+m",
operatingMode: "orchestrate",
reviewerTimeoutMs: 600_000,
executorTimeoutMs: 1_800_000,
maxCorrectionCycles: 0,
implementationGuidanceAfterCorrectionAttempts: 1,
maxPatchBytes: 200_000,
maxFileBytes: 1_048_576,
maxSnapshotBytes: 52_428_800,
retainBundles: "never",
execution: {
      workerResources: { "default": { selection: { source: "external", id: "fake-gated" }, maxConcurrent: 4 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
    },
externalAgents: {
  "fake-gated": {
    adapter: "run-as-binary",
    command: process.execPath,
    args: [],
    execution: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.on('data',()=>{});",
          "process.stdin.on('end',()=>{",
          '  const fs=require("fs");',
          '  const path=require("path");',
          '  const dir=process.env.PI_GATE_DIR;',
          '  const id=path.basename(process.cwd());',
          '  if(dir){',
          '    fs.writeFileSync(path.join(dir,"ready-"+id),String(process.pid));',
          '    while(!fs.existsSync(path.join(dir,"release-"+id))){',
          "      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);",
          "    }",
          "  }",
          '  fs.writeFileSync(path.join(process.cwd(),"output.txt"),"hello from worker\\n");',
          '  process.stdout.write(JSON.stringify({type:"session",sessionId:"fake"})+"\\n");',
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"Done."})+"\\n");',
          "  process.exit(0);",
          "});",
        ].join(""),
      ],
      env: { PI_GATE_DIR: gateDir },
      timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  };
}

/**
 * Build a ReviewGateConfig with a no-op executor that writes no files.
 * Used to test no_changes outcomes.
 */
function makeConfigWithNoopExecutor(): ReviewGateConfig {
  return {
enabled: false,
modeCycleShortcut: "alt+m",
operatingMode: "orchestrate",
reviewerTimeoutMs: 600_000,
executorTimeoutMs: 1_800_000,
maxCorrectionCycles: 0,
implementationGuidanceAfterCorrectionAttempts: 1,
maxPatchBytes: 200_000,
maxFileBytes: 1_048_576,
maxSnapshotBytes: 52_428_800,
retainBundles: "never",
execution: {
      workerResources: { "default": { selection: { source: "external", id: "fake-noop" }, maxConcurrent: 4 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
    },
externalAgents: {
  "fake-noop": {
    adapter: "run-as-binary",
    command: process.execPath,
    args: [],
    execution: {
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.on('data',()=>{});",
          "process.stdin.on('end',()=>{",
          '  process.stdout.write(JSON.stringify({type:"session",sessionId:"fake"})+"\\n");',
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"No changes."})+"\\n");',
          "  process.exit(0);",
          "});",
        ].join(""),
      ],
      timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      protocol: "pi-review-executor-jsonl-v1",
    }
  }
},
  };
}

// ── maxWorkers validation ────────────────────────────────────────────────────

test("maxWorkers rejects 0", async () => {
  await assert.rejects(
    async () => executeWave({
      cwd: "/tmp",
      tasks: [{ title: "T", instructions: "i", acceptanceCriteria: [] }],
      config: makeConfigWithWritingExecutor(),
      maxWorkers: 0,
    }),
    /Invalid maxWorkers.*Must be an integer between 1 and 128/,
  );
});

test("maxWorkers rejects 129", async () => {
  await assert.rejects(
    async () => executeWave({
      cwd: "/tmp",
      tasks: [{ title: "T", instructions: "i", acceptanceCriteria: [] }],
      config: makeConfigWithWritingExecutor(),
      maxWorkers: 129,
    }),
    /Invalid maxWorkers.*Must be an integer between 1 and 128/,
  );
});

test("maxWorkers rejects non-integer", async () => {
  await assert.rejects(
    async () => executeWave({
      cwd: "/tmp",
      tasks: [{ title: "T", instructions: "i", acceptanceCriteria: [] }],
      config: makeConfigWithWritingExecutor(),
      maxWorkers: 2.5,
    }),
    /Invalid maxWorkers.*Must be an integer between 1 and 128/,
  );
});

test("rejects empty tasks", async () => {
  await assert.rejects(
    async () => executeWave({
      cwd: "/tmp",
      tasks: [],
      config: makeConfigWithWritingExecutor(),
    }),
    /Wave requires at least 1 task/,
  );
});

/**
 * One ordinary successful wave, observed from every side. Each fact below used
 * to build its own repository and run its own wave. Three tasks over two
 * workers is the smallest wave that has to refill a slot.
 */
test("an ordinary wave bounds concurrency, refills slots, integrates in declared order, and leaves the source alone", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  const gateDir = await mkTmp("pi-wc-ordinary-gate-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);
  const originalHead = await git(["rev-parse", "HEAD"], sourceDir);
  const originalIndex = await git(["ls-files", "--stage"], sourceDir);

  const titles = ["First", "Second", "Third"];
  const updates: WaveProgressUpdate[] = [];
  const started = new Set<string>();
  const active = new Set<string>();
  let maxActive = 0;
  const gate = (name: string) => join(gateDir, name);
  let wave: ReturnType<typeof executeWave> | undefined;

  try {
    wave = executeWave({
      cwd: sourceDir,
      tasks: titles.map((title) => ({ title, instructions: "noop", acceptanceCriteria: [] })),
      config: makeConfigWithGatedExecutor(gateDir),
      scopedModels: ["openai/gpt-4", "anthropic/claude-3.5"],
      maxWorkers: 2,
      artifactDir,
      waveId: "wc-ordinary",
      onProgress: (update) => {
        updates.push(update);
        const id = update.subtask?.subtaskId;
        if (!id) return;
        if (update.subtask?.phase === "executing") {
          started.add(id);
          active.add(id);
          maxActive = Math.max(maxActive, active.size);
        } else if (update.subtask?.phase === "completing") {
          active.delete(id);
        }
      },
    });
    // Both workers are held inside their executors, so the third task can only
    // have started if the bound were broken. Freeing one slot lets it in.
    // This first wait also covers repository setup, before any executor starts.
    await waitForFiles([gate("ready-task-0"), gate("ready-task-1")], 2 * TEST_EXECUTOR_TIMEOUT_MS, "both workers to reach their gates");
    assert.equal(started.size, 2, "the third task waits for a slot");
    await writeFile(gate("release-task-0"), "", "utf8");
    await waitForFiles([gate("ready-task-2")], TEST_EXECUTOR_TIMEOUT_MS, "the third task to take over the freed slot");
    await writeFile(gate("release-task-1"), "", "utf8");
    await writeFile(gate("release-task-2"), "", "utf8");
    const result = await wave;

    // Read before any awaited diagnostics, so late progress cannot change it.
    const startedCount = started.size;
    const failures = await describeTaskFailures(result);

    // Results: structured, with deterministic ids in declared order.
    assert.equal(result.waveId, "wc-ordinary");
    assert.ok(result.waveRoot);
    assert.equal(typeof result.phase, "string");
    assert.deepEqual(result.taskResults.map((task) => [task.taskId, task.title]),
      titles.map((title, index) => [`task-${index}`, title]), `ordered results${failures}`);
    for (const task of result.taskResults) {
      assert.ok(task.status === "completed_unreviewed" || task.status === "accepted",
        `Expected eligible status, got ${task.status}${failures}`);
      assert.ok(task.acceptedCommitSha, `Expected acceptedCommitSha for ${task.taskId}`);
      assert.ok((await stat(join(result.waveRoot, "artifacts", task.taskId))).isDirectory(),
        `${task.taskId} has its own artifact root`);
    }

    // Scheduling: the third task had to take over a settled worker's slot.
    assert.equal(startedCount, 3, `every task started executing${failures}`);
    assert.equal(maxActive, 2, "maxWorkers 2 was reached and never exceeded");

    // Integration follows the declared order (git log prints newest first).
    assert.equal(result.integration?.status, "integrated");
    const log = await gitInRepo(
      ["log", "--format=%s", "refs/pi-review-gate/waves/wc-ordinary/integrated"],
      join(result.waveRoot, "wave-repo.git"),
    );
    assert.deepEqual(log.split("\n").filter((subject) => titles.includes(subject)).reverse(), titles);

    // Manifest: provenance of the one shared capture, and no temporaries left.
    const manifestData = JSON.parse(await readFile(join(result.waveRoot, "wave-manifest.json"), "utf8"));
    assert.equal(manifestData.version, 1);
    assert.ok(Number.isInteger(manifestData.revision) && manifestData.revision > 0);
    assert.equal(manifestData.waveId, "wc-ordinary");
    assert.ok(["completed", "aborted"].includes(manifestData.phase));
    assert.ok(manifestData.baseCommit);
    assert.ok(manifestData.baseRef);
    assert.ok(manifestData.repositoryPath);
    assert.equal(manifestData.sourceType, "git-committed");
    assert.ok(manifestData.sourceRoot);
    assert.equal(manifestData.includesUntracked, true);
    assert.equal(manifestData.excludesIgnored, true);
    assert.ok(typeof manifestData.totalBytes === "number");
    assert.deepEqual(manifestData.tasks.map((task: { taskId: string; task: unknown }) => [task.taskId, task.task]),
      titles.map((title, index) => [`task-${index}`, { title, instructions: "noop", acceptanceCriteria: [] }]));
    assert.ok(manifestData.updatedAt);
    assert.deepEqual((await readdir(result.waveRoot)).filter((entry) => entry.startsWith("wave-manifest.json.tmp")), []);

    // Progress: phases, the full set of counts, and executor details.
    const phases = updates.map((update) => update.phase);
    assert.ok(phases.includes("capturing"), "Should emit capturing phase");
    assert.ok(phases.includes("working"), "Should emit working phase");
    const counts = updates.find((update) => update.counts)?.counts;
    assert.ok(counts, "Should have at least one update with counts");
    for (const field of ["queued", "running", "reviewing", "correcting", "completed", "accepted", "failed"]) {
      assert.ok(field in counts, `Counts should include ${field} field`);
    }
    assert.ok(updates.some((update) => update.taskStatuses?.some((task) =>
      task.executorAdapter || task.executorModel || task.reviewCycle !== undefined)),
      "Task statuses should include executor info");

    // Clean worktrees are gone, and the source index and HEAD are untouched.
    assert.deepEqual(await readdir(join(result.waveRoot, "workers")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }), []);
    assert.equal(await git(["rev-parse", "HEAD"], sourceDir), originalHead);
    assert.equal(await git(["ls-files", "--stage"], sourceDir), originalIndex);
  } finally {
    for (const id of ["task-0", "task-1", "task-2"]) await writeFile(gate(`release-${id}`), "", "utf8").catch(() => undefined);
    await wave?.catch(() => undefined);
    await rm(gateDir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── abort behavior ───────────────────────────────────────────────────────────

test("abort mid-flight stops new starts, settles active workers, skips integration/landing", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const taskIds = ["task-0", "task-1", "task-2"];
  const controller = new AbortController();
  const gateDir = await mkTmp("pi-wc-abort-gate-");
  let waveRoot: string | undefined;

  const resultPromise = executeWave({
    cwd: sourceDir,
    tasks: [
      { title: "T1", instructions: "noop", acceptanceCriteria: [] },
      { title: "T2", instructions: "noop", acceptanceCriteria: [] },
      { title: "T3", instructions: "noop", acceptanceCriteria: [] },
    ],
    taskIds,
    // Gated executor with maxWorkers: 1 so only one worker starts at a time
    // and the first stays blocked inside its executor process at the gate.
    config: makeConfigWithGatedExecutor(gateDir),
    maxWorkers: 1,
    artifactDir,
    waveId: "wc-abort-mid",
    signal: controller.signal,
    onWaveCreated: (root) => { waveRoot = root; },
  });

  try {
    // Deterministic phase boundary: abort only after the first executor
    // process has verifiably started and blocked at its gate. A wall-clock
    // timer cannot synchronize with executor startup — under CI load it can
    // fire during capture (fake coverage) or land on a phase boundary where
    // the abort reason surfaces as a raw AbortError rejection.
    await waitForFiles([join(gateDir, "ready-task-0")], 30_000, "first worker to reach its executor gate");

    // While the active worker holds the only slot, later workers must still be
    // queued in the published manifest.
    assert.ok(waveRoot, "wave root should be known once the first worker started");
    const inFlight = await waitForManifest(
      join(waveRoot, "wave-manifest.json"),
      30_000,
      (manifest) => manifest.tasks.length === 3,
      "in-flight manifest with all three tasks",
    );
    assert.equal(inFlight.tasks.find((t) => t.taskId === "task-1")?.status, "queued", "task-1 must remain queued while task-0 holds the only worker slot");
    assert.equal(inFlight.tasks.find((t) => t.taskId === "task-2")?.status, "queued", "task-2 must remain queued while task-0 holds the only worker slot");

    const sourceHeadBefore = await git(["rev-parse", "HEAD"], sourceDir);

    // Abort at the verified active-worker boundary — task-0 is genuinely
    // mid-flight inside its executor process.
    controller.abort();

    // The wave must settle to an aborted result (not a rejection): workers were
    // started, so the controller owns settlement and must report mid-flight
    // cancellation instead of surfacing a raw AbortError.
    const result = await resultPromise;
    assert.equal(result.phase, "aborted");
    assert.equal(result.integration, undefined, "integration must be skipped on abort");
    assert.equal(result.landing, undefined, "landing must be skipped on abort");
    assert.equal(result.taskResults.length, 3);

    const abortFailures = await describeTaskFailures(result);
    // The first task was provably executing (blocked inside its executor) when
    // the abort fired: it must settle to cancelled, not complete or error.
    assert.equal(result.taskResults[0].status, "cancelled", `mid-flight task must be cancelled, not ${result.taskResults[0].status}${abortFailures}`);
    for (const tr of result.taskResults.slice(1)) {
      assert.equal(tr.status, "cancelled", `queued task must not start after abort: ${tr.taskId}${abortFailures}`);
    }

    // No later worker may have started: only task-0 ever reached its gate.
    for (const id of ["task-1", "task-2"]) {
      await assert.rejects(access(join(gateDir, `ready-${id}`)), { code: "ENOENT" }, `${id} must never start after the abort`);
    }

    // Source preservation: the aborted wave must not mutate the workspace.
    assert.equal(await git(["rev-parse", "HEAD"], sourceDir), sourceHeadBefore, "source HEAD must be unchanged by an aborted wave");
    assert.equal(await git(["status", "--porcelain"], sourceDir), "", "source workspace must stay clean through an aborted wave");
  } finally {
    // Release any gate still held and cancel the wave if it is still running,
    // so no executor process or manifest write races the directory deletion.
    for (const id of taskIds) {
      await writeFile(join(gateDir, `release-${id}`), "", "utf8").catch(() => undefined);
    }
    controller.abort();
    await resultPromise.catch(() => undefined);
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
    await rm(gateDir, { recursive: true, force: true });
  }
});

test("abort signal passed to workers prevents integration/landing", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    executeWave({
      cwd: sourceDir,
      tasks: [
        { title: "T1", instructions: "noop", acceptanceCriteria: [] },
      ],
      config: makeConfigWithWritingExecutor(),
      artifactDir,
      waveId: "wc-abort-immediate",
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(error instanceof WaveCaptureError);
      assert.equal((error as WaveCaptureError).code, "cancelled");
      return true;
    },
  );

  await rm(artifactDir, { recursive: true, force: true });
  await rm(sourceDir, { recursive: true, force: true });
});

// ── integration policy: all-or-nothing default ───────────────────────────────

test("reviewer milestones reach execution activity updates", async () => {
  const artifactDir = await mkTmp("pi-wc-review-progress-art-");
  const sourceDir = await mkTmp("pi-wc-review-progress-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);
  const baseConfig = makeConfigWithWritingExecutor();
  const config: ReviewGateConfig = {
    ...baseConfig,
    enabled: true,
    externalAgents: {
      ...(baseConfig.externalAgents ?? {}),
      "passing": {
        adapter: "generic-cli",
        command: process.execPath,
        args: [],
        review: {
          args: [
            "-e",
            "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'all good',findings:[]})))",
          ],
          timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
        }
      }
    },
    review: { activeReviewers: [{ source: "external", id: "passing" }] },
  };
  const activity: string[] = [];

  try {
    await executeWave({
      cwd: sourceDir,
      tasks: [{ title: "Test", instructions: "noop", acceptanceCriteria: [] }],
      config,
      artifactDir,
      waveId: "wc-review-progress",
      onProgress: (update) => activity.push(...(update.activity ?? [])),
    });

    assert.ok(activity.includes("task-0: passing started"));
    assert.ok(activity.includes("task-0: passing finished · pass"));
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test("default all-or-nothing: failed worker blocks integration", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  // Use a failing executor for all tasks.
  try {
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [
        { title: "T1", instructions: "noop", acceptanceCriteria: [] },
        { title: "T2", instructions: "noop", acceptanceCriteria: [] },
      ],
      config: makeConfigWithFailingExecutor(),
      maxWorkers: 128, // The highest accepted value.
      artifactDir,
      waveId: "wc-aon",
    });

    // Both workers should fail with executor_error.
    assert.equal(result.taskResults.length, 2);
    for (const tr of result.taskResults) {
      assert.equal(tr.status, "executor_error", `Expected executor_error, got ${tr.status}`);
    }

    // Integration and landing should be skipped (all-or-nothing), with the
    // worker-failure reason preserved for the tool response and later inspect.
    assert.equal(result.integration?.status, "worker_failure");
    assert.equal(result.landing, undefined);
    assert.equal(result.phase, "completed");
    const manifest = JSON.parse(await readFile(join(result.waveRoot, "wave-manifest.json"), "utf8"));
    assert.equal(manifest.integrationStatus, "worker_failure");
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── concurrency bound ────────────────────────────────────────────────────────

test("fresh workers overflow through the ordered executor pool by per-model capacity", async () => {
  const artifactDir = await mkTmp("pi-wc-pool-art-");
  const sourceDir = await mkTmp("pi-wc-pool-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const writer = (id: string) => ({
    id,
    adapter: "run-as-binary" as const,
    command: process.execPath,
    args: [],
    execution: {
      protocol: "pi-review-executor-jsonl-v1" as const,
      args: [
        "-e",
      [
        "process.stdin.resume();",
          "process.stdin.on('data',()=>{});",
          "process.stdin.on('end',()=>{",
          '  const fs=require("fs");',
          `  fs.writeFileSync(require("path").join(process.cwd(),${JSON.stringify(`${id}.txt`)}),${JSON.stringify(`${id}\n`)});`,
          `  process.stdout.write(JSON.stringify({type:"session",sessionId:${JSON.stringify(`${id}-session`)}})+"\\n");`,
          '  process.stdout.write(JSON.stringify({type:"assistant",text:"Done."})+"\\n");',
          "});",
          ].join(""),
        ],
        timeoutMs: TEST_EXECUTOR_TIMEOUT_MS,
      },
  });
  const config: ReviewGateConfig = {
    ...makeConfigWithWritingExecutor(),
    execution: {
      workerResources: {
        "primary": {
          selection: { source: "external", id: "primary" }, maxConcurrent: 1
        },
        "overflow": {
          selection: { source: "external", id: "overflow" }, maxConcurrent: 1
        }
      },
        routes: { execute: [{ resourceId: "primary" }, { resourceId: "overflow" }], research: [] },
    },
    externalAgents: agentCatalog(writer("primary"), writer("overflow")),
  };

  try {
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [
        { title: "Primary task", instructions: "write output", acceptanceCriteria: [] },
        { title: "Overflow task", instructions: "write output", acceptanceCriteria: [] },
      ],
      config,
      maxWorkers: 2,
      artifactDir,
      waveId: "wc-pool-overflow",
    });
    const assignments = await Promise.all(result.taskResults.map(async (task) => {
      const operation = JSON.parse(await readFile(join(result.waveRoot, "artifacts", task.taskId, "operation.json"), "utf8"));
      return operation.executorEntryId;
    }));
    assert.deepEqual(assignments, ["primary", "overflow"]);
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── nothing to integrate ─────────────────────────────────────────────────────

test("no_changes contributes no commit and integration is no_changes", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  try {
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [{ title: "Noop", instructions: "noop", acceptanceCriteria: [] }],
      config: makeConfigWithNoopExecutor(),
      maxWorkers: 1, // The lowest accepted value.
      artifactDir,
      waveId: "wc-nochange",
    });

    assert.equal(result.taskResults.length, 1);
    const noChangeFailures = await describeTaskFailures(result);
    assert.equal(
      result.taskResults[0].status,
      "no_changes",
      `No-op worker should be no_changes, got ${result.taskResults[0].status}${noChangeFailures}`,
    );
    assert.equal(result.taskResults[0].acceptedCommitSha, undefined);

    // Integration should be no_changes (no eligible workers).
    assert.ok(result.integration, "Integration should have been attempted");
    assert.equal(result.integration.status, "no_changes");
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── capture error propagation ────────────────────────────────────────────────

test("capture failure propagates as error, not silent abort", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  // Use an invalid waveId to trigger a capture error.
  await assert.rejects(
    async () => executeWave({
      cwd: sourceDir,
      tasks: [{ title: "Test", instructions: "noop", acceptanceCriteria: [] }],
      config: makeConfigWithWritingExecutor(),
      artifactDir,
      waveId: "invalid/wave/id", // invalid ref characters
    }),
    /Wave capture failed/,
  );

  await rm(artifactDir, { recursive: true, force: true });
  await rm(sourceDir, { recursive: true, force: true });
});

// ── unqueued tasks reported as cancelled ─────────────────────────────────────

test("unstarted tasks are reported as cancelled, not no_changes", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const controller = new AbortController();

  const result = await executeWave({
    cwd: sourceDir,
    tasks: [
      { title: "T1", instructions: "noop", acceptanceCriteria: [] },
      { title: "T2", instructions: "noop", acceptanceCriteria: [] },
    ],
    config: makeConfigWithWritingExecutor(),
    artifactDir,
    waveId: "wc-cancelled",
    signal: controller.signal,
    onProgress: (update) => {
      if (update.phase === "working") controller.abort();
    },
  });

  // Abort after capture but before dispatch: tasks should be reported as cancelled.
  assert.equal(result.phase, "aborted");
  for (const tr of result.taskResults) {
    assert.equal(tr.status, "cancelled", `Expected cancelled, got ${tr.status}`);
  }

  await rm(artifactDir, { recursive: true, force: true });
  await rm(sourceDir, { recursive: true, force: true });
});

// ── SEMANTICS FIX: abort after integration/planning ─────────────────────────

test("abort after integration skips landing", async () => {
  const artifactDir = await mkTmp("pi-wc-art-");
  const sourceDir = await mkTmp("pi-wc-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const controller = new AbortController();
  let integrationEmitted = false;

  try {
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [{ title: "T1", instructions: "noop", acceptanceCriteria: [] }],
      config: makeConfigWithWritingExecutor(),
      artifactDir,
      waveId: "wc-abort-after-integration",
      signal: controller.signal,
      onProgress: (update) => {
        if (update.phase === "integrating") {
          integrationEmitted = true;
        }
        if (update.phase === "planning") {
          // Abort right after planning starts.
          controller.abort();
        }
      },
    });

    // Should be aborted, not completed.
    assert.equal(result.phase, "aborted");

    // Integration should have been attempted.
    assert.ok(result.integration, "Integration should be present");

    // Landing should be aborted.
    assert.equal(result.landing?.status, "aborted");
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── Regression: integration infrastructure error preserves worktree path ─────

test("integration infrastructure error after worktree creation preserves worktree path via executeWave", async () => {
  let artifactDir: string | undefined;
  let sourceDir: string | undefined;
  try {
    artifactDir = await mkTmp("pi-wc-integration-error-");
    sourceDir = await mkTmp("pi-wc-integration-error-src-");
    await git(["init", "--quiet"], sourceDir);
    await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
    await git(["add", "."], sourceDir);
    await git(["commit", "--quiet", "-m", "init"], sourceDir);

    const config = makeConfigWithWritingExecutor();
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [{
        title: "test task",
        instructions: "write a file",
        acceptanceCriteria: ["file exists"],
      }],
      config,
      scopedModels: [],
      maxWorkers: 1,
      artifactDir,
      waveId: "wc-integration-error",
      integrationHooks: { afterWorktree: () => {
        throw new Error("simulated infrastructure failure after worktree creation");
      } },
    });

    // Verify the controller caught the error and returned status: error.
    assert.equal(result.integration?.status, "error");
    assert.match(result.integration?.error ?? "", /simulated infrastructure failure/);

    // Verify the worktree path is included in the outcome.
    const expectedWorktreePath = join(result.waveRoot, "integration");
    assert.equal(result.integration?.worktree, expectedWorktreePath);

    // Verify the worktree path still exists (preserved for diagnosis).
    const { access } = await import("node:fs/promises");
    await access(expectedWorktreePath);
  } finally {
    if (artifactDir) await rm(artifactDir, { recursive: true, force: true });
    if (sourceDir) await rm(sourceDir, { recursive: true, force: true });
  }
});

test("integration error before worktree creation omits worktree path via executeWave", async () => {
  let artifactDir: string | undefined;
  let sourceDir: string | undefined;
  try {
    artifactDir = await mkTmp("pi-wc-integration-error-pre-");
    sourceDir = await mkTmp("pi-wc-integration-error-pre-src-");
    await git(["init", "--quiet"], sourceDir);
    await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
    await git(["add", "."], sourceDir);
    await git(["commit", "--quiet", "-m", "init"], sourceDir);

    const config = makeConfigWithWritingExecutor();
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [{
        title: "test task",
        instructions: "write a file",
        acceptanceCriteria: ["file exists"],
      }],
      config,
      scopedModels: [],
      maxWorkers: 1,
      artifactDir,
      waveId: "wc-integration-error-pre",
      integrationHooks: { beforeWorktree: () => {
        throw new Error("simulated infrastructure failure before worktree creation");
      } },
    });

    // The controller caught the pre-worktree error and omitted the worktree path.
    assert.equal(result.integration?.status, "error");
    assert.match(result.integration?.error ?? "", /simulated infrastructure failure before worktree creation/);
    assert.equal(result.integration?.worktree, undefined);
  } finally {
    if (artifactDir) await rm(artifactDir, { recursive: true, force: true });
    if (sourceDir) await rm(sourceDir, { recursive: true, force: true });
  }
});

test("wave infrastructure retry draws jitter at zero base without waiting", async () => {
  const artifactDir = await mkTmp("pi-wc-zero-base-retry-");
  const sourceDir = await mkTmp("pi-wc-zero-base-retry-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);
  const config = makeConfigWithWritingExecutor();
  config.execution!.retryPolicy = {
    maxRetries: 1,
    baseDelayMs: 0,
    maxDelayMs: 0,
    jitter: true,
    maxSameIncidentRepeats: 1,
  };
  let beforeWorktreeCalls = 0;
  let countingRetryDraw = false;
  let randomDraws = 0;
  let zeroDelayTimers = 0;
  const originalRandom = Math.random;
  const originalSetTimeout = globalThis.setTimeout;
  Math.random = () => {
    if (countingRetryDraw) randomDraws += 1;
    return 0.5;
  };
  globalThis.setTimeout = ((...args: Parameters<typeof globalThis.setTimeout>) => {
    if (countingRetryDraw && args[1] === 0) zeroDelayTimers += 1;
    return originalSetTimeout(...args);
  }) as typeof globalThis.setTimeout;
  try {
    const result = await executeWave({
      cwd: sourceDir,
      tasks: [{ title: "test task", instructions: "write a file", acceptanceCriteria: ["file exists"] }],
      config,
      maxWorkers: 1,
      artifactDir,
      waveId: "wc-zero-base-retry",
      integrationHooks: {
        beforeWorktree: () => {
          beforeWorktreeCalls += 1;
          if (beforeWorktreeCalls === 1) {
            countingRetryDraw = true;
            throw new Error("transient integration setup failure");
          }
          countingRetryDraw = false;
        },
      },
    });

    assert.equal(beforeWorktreeCalls, 2, "the transient infrastructure failure is retried once");
    assert.equal(result.integration?.status, "integrated");
    assert.equal(randomDraws, 1, "the inline wave route draws jitter even with zero base delay");
    assert.equal(zeroDelayTimers, 0, "the inline wave route skips the wait when computed delay is zero");
  } finally {
    Math.random = originalRandom;
    globalThis.setTimeout = originalSetTimeout;
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── Capture consistency exhaustion produces structured error ─────────────────

test("capture consistency exhaustion throws WaveCaptureError with workspace_changing_during_capture code", async () => {
  const { WaveCaptureError } = await import("../src/execution/wave-repository");
  const artifactDir = await mkTmp("pi-wc-capture-exhaust-");
  const sourceDir = await mkTmp("pi-wc-capture-exhaust-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  try {
    await assert.rejects(
      async () => executeWave({
          cwd: sourceDir,
          tasks: [{ title: "Test", instructions: "noop", acceptanceCriteria: [] }],
          config: makeConfigWithWritingExecutor(),
          artifactDir,
          waveId: "wc-capture-exhaust",
          captureHooks: { mutateSourceBetweenCaptureAndVerify: async (_discovery, entries) => {
            for (const entry of entries) {
              const fullPath = join(sourceDir, entry.path);
              await writeFile(fullPath, `mutated at ${Date.now()}\n`, "utf8").catch(() => undefined);
            }
          } },
        }),
        (err: unknown) => {
          if (!(err instanceof Error)) return false;
          assert.equal(err.name, "WaveCaptureError", `Expected WaveCaptureError, got ${err.name}`);
          const wce = err as unknown as { code: string; message: string };
          assert.equal(wce.code, "workspace_changing_during_capture");
          assert.ok(wce.message.includes("Workspace changed during capture"));
          return true;
        },
    );
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── In-flight manifest truthfulness ─────────────────────────────────────────

test("in-flight manifest shows truthful statuses: queued/starting, not cancelled", async () => {
  const taskIds = ["task-0", "task-1", "task-2"];
  // Truthful statuses a manifest may show for tasks that have not settled yet:
  // the queued state plus every live subtask phase (including "completing",
  // which is emitted while the worker normalizes its candidate).
  const inFlightStatuses = ["queued", "starting", "executing", "reviewing", "correcting", "confirming", "completing"];
  const terminalStatuses = ["completed_unreviewed", "accepted", "no_changes"];

  const artifactDir = await mkTmp("pi-wc-manifest-truth-");
  const sourceDir = await mkTmp("pi-wc-manifest-truth-src-");
  const gateDir = await mkTmp("pi-wc-manifest-truth-gate-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  let waveRoot: string | undefined;
  const abortController = new AbortController();
  const resultPromise = executeWave({
    cwd: sourceDir,
    tasks: [
      { title: "T1", instructions: "noop", acceptanceCriteria: [] },
      { title: "T2", instructions: "noop", acceptanceCriteria: [] },
      { title: "T3", instructions: "noop", acceptanceCriteria: [] },
    ],
    taskIds,
    config: makeConfigWithGatedExecutor(gateDir),
    maxWorkers: 2,
    artifactDir,
    waveId: "wc-manifest-truth",
    signal: abortController.signal,
    onWaveCreated: (root) => { waveRoot = root; },
  });

  try {
    // Deterministic barrier: with maxWorkers=2, tasks 0 and 1 occupy both slots
    // and block inside their executor processes at the gate. While held, no
    // task can settle, so every manifest status is guaranteed to be a truthful
    // in-flight one — no sleep, no sampling guess.
    await waitForFiles(
      ["task-0", "task-1"].map((id) => join(gateDir, `ready-${id}`)),
      30_000,
      "workers to reach their executor gates",
    );
    assert.ok(waveRoot, "wave root should be known once workers are running");
    const manifestPath = join(waveRoot, "wave-manifest.json");

    // In-flight observation: read the manifest while work is provably ongoing.
    const inFlight = JSON.parse(await readFile(manifestPath, "utf8")) as ManifestView;
    assert.equal(inFlight.tasks.length, 3, "Manifest should have all 3 tasks");
    for (const task of inFlight.tasks) {
      assert.notEqual(
        task.status,
        "cancelled",
        `Task ${task.taskId} must not be fabricated as cancelled while the wave is running; got ${task.status}`,
      );
      assert.ok(
        inFlightStatuses.includes(task.status),
        `Task ${task.taskId} should show a truthful in-flight status; got ${task.status}`,
      );
    }
    // Nothing has settled yet (every executor is held at its gate), so no task
    // may show a terminal status either.
    const prematurelyTerminal = inFlight.tasks.filter((t) => terminalStatuses.includes(t.status));
    assert.equal(
      prematurelyTerminal.length,
      0,
      `No task may be terminal while all executors are gated; got ${prematurelyTerminal.map((t) => `${t.taskId}=${t.status}`).join(", ")}`,
    );
    // task-2 cannot start until a slot frees (maxWorkers=2, both slots held),
    // so it must be truthfully represented as queued.
    assert.equal(
      inFlight.tasks.find((t) => t.taskId === "task-2")?.status,
      "queued",
      `task-2 should be queued while both worker slots are held; statuses: ${inFlight.tasks.map((t) => `${t.taskId}=${t.status}`).join(", ")}`,
    );

    // Durable boundary: release task-0 and wait until its completion is
    // durably published — the first manifest revision showing it terminal.
    // The settle-time manifest write is atomic, so this is the exact event
    // boundary (replacing the old 500ms sleep guess).
    await writeFile(join(gateDir, "release-task-0"), "", "utf8");
    const settled = await waitForManifest(
      manifestPath,
      30_000,
      (m) => m.tasks.some((t) => t.taskId === "task-0" && terminalStatuses.includes(t.status)),
      "task-0 completion to be published in the manifest",
    );
    const settledTask = settled.tasks.find((t) => t.taskId === "task-0");
    assert.ok(settledTask, "settled manifest should include task-0");
    assert.ok(
      terminalStatuses.includes(settledTask.status),
      `task-0 should be terminal at its durable publication boundary; got ${settledTask.status}`,
    );
    // The other tasks are still in flight (task-1 gated, task-2 queued or just
    // started) and must be represented truthfully, never as cancelled.
    for (const task of settled.tasks.filter((t) => t.taskId !== "task-0")) {
      assert.notEqual(
        task.status,
        "cancelled",
        `Task ${task.taskId} must not be fabricated as cancelled while still in flight; got ${task.status}`,
      );
      assert.ok(
        inFlightStatuses.includes(task.status),
        `Task ${task.taskId} should show a truthful in-flight status; got ${task.status}`,
      );
    }

    // Release the remaining gates and verify the final result.
    await writeFile(join(gateDir, "release-task-1"), "", "utf8");
    await writeFile(join(gateDir, "release-task-2"), "", "utf8");
    const result = await resultPromise;

    // Final result: all 3 tasks completed.
    assert.equal(result.taskResults.length, 3);
    const boundaryFailures = await describeTaskFailures(result);
    for (const tr of result.taskResults) {
      assert.ok(
        tr.status === "completed_unreviewed" || tr.status === "accepted",
        `Expected ${tr.taskId} to complete; got ${tr.status}${boundaryFailures}`,
      );
    }
  } finally {
    // Release any gates still held and cancel the wave if it is still running,
    // so no executor process or manifest write races the directory deletion.
    for (const id of taskIds) {
      await writeFile(join(gateDir, `release-${id}`), "", "utf8").catch(() => undefined);
    }
    abortController.abort();
    await resultPromise.catch(() => undefined);
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
    await rm(gateDir, { recursive: true, force: true });
  }
});
