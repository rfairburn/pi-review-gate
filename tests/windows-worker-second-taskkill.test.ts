import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";
import { ClaudeExecutorAdapter } from "../src/execution/adapters/claude-cli";
import { CodexExecutorAdapter } from "../src/execution/adapters/codex-cli";
import { PiExecutorAdapter, PiRpc } from "../src/execution/adapters/pi-model";
import type { ExecutorLiveControl } from "../src/execution/types";

// A busy Windows host can reach a worker's second termination attempt before
// Node reports the exit the first one caused. The whole tree is already gone,
// so that attempt must not turn finished cleanup into uncertain cleanup.

const skip = process.platform !== "win32";
/** Longer than the two seconds between the attempts. */
const FREEZE_MS = 2_300;
/** Stays alive, never answers, and ends by itself if a failed test leaves it. */
const SILENT_WORKER = "process.stdin.resume();setTimeout(()=>process.exit(0),30000);";

/**
 * Freeze the event loop once, right after the first successful taskkill and the
 * synchronous code that schedules the second attempt. The second attempt is
 * then due before the exit can be observed, exactly as on a busy host.
 */
async function withFrozenFirstKill(body: () => Promise<void>): Promise<void> {
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawnSync;
  let frozen = false;
  childProcess.spawnSync = ((...args: Parameters<typeof original>) => {
    const result = original.apply(childProcess, args);
    if (!frozen && /taskkill\.exe$/i.test(String(args[0])) && result.status === 0) {
      frozen = true;
      queueMicrotask(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FREEZE_MS); });
    }
    return result;
  }) as typeof childProcess.spawnSync;
  try {
    await body();
  } finally {
    childProcess.spawnSync = original;
  }
  assert.equal(frozen, true, "the first taskkill succeeded and the event loop was frozen");
}

async function withWorker(body: (fixture: { root: string; worker: string; artifactDir: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "second-taskkill-"));
  try {
    const worker = join(root, "worker.cjs");
    const artifactDir = join(root, "artifacts");
    await writeFile(worker, SILENT_WORKER);
    await mkdir(artifactDir);
    await withFrozenFirstKill(() => body({ root, worker, artifactDir }));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a late second taskkill keeps a stopped Pi worker's cleanup certain", { skip }, () => withWorker(async ({ root, worker }) => {
  const rpc = new PiRpc(spawn(process.execPath, [worker], { cwd: root }), new BackgroundProcessReadiness(), () => undefined);
  rpc.terminate();
  const close = await rpc.waitForCloseBounded(20_000);
  assert.equal(close.closeObserved, true);
  assert.equal(rpc.terminationError, undefined);
}));

test("a late second taskkill keeps a failed Pi compaction's cleanup certain", { skip }, () => withWorker(async ({ root, worker, artifactDir }) => {
  const session = join(root, "session.jsonl");
  await writeFile(session, JSON.stringify({ type: "session", version: 3, id: "compaction", cwd: root }) + "\n");
  let exits = 0;
  await assert.rejects(new PiExecutorAdapter({ model: "provider/model", admittedCommand: worker, timeoutMs: 500 }).run({
    cwd: root,
    prompt: "never delivered",
    artifactDir,
    turn: 2,
    session: { adapter: "pi-model", id: "compaction", file: session },
    recovery: { kind: "compaction", compactBeforePrompt: true },
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessExit: () => { exits += 1; },
  }), (error: Error) => {
    assert.match(error.message, /Explicit executor compaction recovery failed/);
    assert.doesNotMatch(error.message, /[Tt]ermination|taskkill|uncertain/);
    return true;
  });
  assert.equal(exits, 1, "the observed exit is still reported");
}));

test("a late second taskkill keeps a cancelled Codex worker's cleanup certain", { skip }, () => withWorker(async ({ root, worker, artifactDir }) => {
  const controller = new AbortController();
  let exits = 0;
  const result = await new CodexExecutorAdapter({
    id: "codex", adapter: "codex-cli", command: process.execPath, args: [worker], timeoutMs: 25_000,
  }).run({
    cwd: root,
    prompt: "never answered",
    artifactDir,
    turn: 1,
    signal: controller.signal,
    onProcessStart: () => { setTimeout(() => controller.abort(), 100); },
    onProcessExit: () => { exits += 1; },
  });
  assert.equal(result.aborted, true);
  assert.doesNotMatch(result.failure?.message ?? "", /termination failed|taskkill|may remain live/);
  assert.equal(exits, 1, "a certain cleanup publishes the worker's exit");
}));

test("a late second taskkill keeps an interrupted Claude worker's shutdown verified", { skip }, () => withWorker(async ({ root, worker, artifactDir }) => {
  let publish!: (control: ExecutorLiveControl) => void;
  const control = new Promise<ExecutorLiveControl>((resolve) => { publish = resolve; });
  let end!: () => void;
  const closed = new Promise<void>((resolve) => { end = resolve; });
  const query = ((params: { options: Options }) => {
    const { options } = params;
    options.spawnClaudeCodeProcess!({
      command: options.pathToClaudeCodeExecutable!,
      args: [],
      cwd: options.cwd,
      env: { ...process.env },
      signal: options.abortController!.signal,
    });
    const messages = (async function* () { await closed; })();
    return Object.assign(messages, {
      initializationResult: async () => ({ commands: [], agents: [], output_style: "", available_output_styles: [], models: [], account: {} }),
      interrupt: async () => ({ still_queued: [] }),
      close: () => end(),
    }) as unknown as Query;
  }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk")["query"];
  let exits = 0;
  const run = new ClaudeExecutorAdapter(
    { id: "claude", adapter: "claude-cli", command: process.execPath, args: [worker], model: "sonnet" },
    // The freeze outlasts this grace, so the first wait expires before the exit is seen.
    { loadSdk: async () => ({ query }), interruptSettleMs: 200, processCleanupGraceMs: 2_000 },
  ).run({
    cwd: root,
    prompt: "interrupted",
    artifactDir,
    turn: 1,
    onLiveControl: (live) => { if (live) publish(live); },
    onProcessExit: () => { exits += 1; },
  });
  const acknowledgement = await (await control).interrupt();
  assert.match(acknowledgement.message, /owned Claude process shutdown verified\.$/);
  await run;
  assert.equal(exits, 1, "a verified shutdown publishes the worker's exit");
}));
