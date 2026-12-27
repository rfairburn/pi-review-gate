import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeExecutorAdapter } from "../src/execution/adapters/claude-cli";
import type { ExecutorLiveControl } from "../src/execution/types";

// Stopping a Claude worker must also end the programs it started. The worker
// here starts one real child; both end by themselves if a failed test leaves them.

const WORKER = `
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
// Node on Windows ends its attached children when it exits, which would hide a
// stop that reaches only the worker.
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], {
  stdio: "ignore", detached: process.platform === "win32", windowsHide: true,
});
writeFileSync(process.argv[2] + ".part", String(child.pid));
renameSync(process.argv[2] + ".part", process.argv[2]);
process.stdin.resume();
setTimeout(() => process.exit(0), 45000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface Stop {
  /** Whether the worker answers the SDK's interrupt request. */
  answersInterrupt: boolean;
  timeoutMs?: number;
  stop(controls: { live: ExecutorLiveControl; cancel: () => void }): Promise<void>;
}

async function stopWorker({ answersInterrupt, timeoutMs, stop }: Stop) {
  const root = await mkdtemp(join(tmpdir(), "claude-worker-tree-"));
  try {
    const worker = join(root, "worker.cjs");
    const pidFile = join(root, "child.pid");
    const artifactDir = join(root, "artifacts");
    await writeFile(worker, WORKER);
    await mkdir(artifactDir);
    let publish!: (control: ExecutorLiveControl) => void;
    const control = new Promise<ExecutorLiveControl>((resolve) => { publish = resolve; });
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    const childPid = () => until(
      () => readFile(pidFile, "utf8").then(Number, () => undefined),
      "the worker started its child",
    );
    const query = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const root = options.spawnClaudeCodeProcess!({
        command: options.pathToClaudeCodeExecutable!,
        args: [],
        cwd: options.cwd,
        env: { ...process.env },
        signal: options.abortController!.signal,
      });
      void prompt[Symbol.asyncIterator]().next();
      const messages = (async function* () {
        await ended;
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [], terminal_reason: "aborted_streaming", session_id: "session", uuid: "result" };
      })();
      return Object.assign(messages, {
        initializationResult: async () => {
          await childPid();
          return { commands: [], agents: [], output_style: "", available_output_styles: [], models: [], account: {} };
        },
        interrupt: () => answersInterrupt ? Promise.resolve({ still_queued: [] }) : new Promise(() => {}),
        // Like the SDK, closing the session ends only the worker itself.
        close: () => { root.kill("SIGTERM"); end(); },
      }) as unknown as Query;
    }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk")["query"];
    const controller = new AbortController();
    let exits = 0;
    const run = new ClaudeExecutorAdapter(
      { id: "claude", adapter: "claude-cli", command: process.execPath, args: [worker, pidFile], model: "sonnet", timeoutMs: timeoutMs ?? 40_000 },
      { loadSdk: async () => ({ query }), interruptSettleMs: 500 },
    ).run({
      cwd: root,
      prompt: "stopped",
      artifactDir,
      turn: 1,
      signal: controller.signal,
      onLiveControl: (live) => { if (live) publish(live); },
      onProcessExit: () => { exits += 1; },
    });
    await stop({ live: await control, cancel: () => controller.abort() });
    const result = await run;
    const pid = await childPid();
    await until(async () => isAlive(pid) ? undefined : true, `the worker's child ${pid} ended with it`);
    assert.equal(exits, 1, "a verified stop publishes the worker's exit once");
    assert.doesNotMatch(result.failure?.message ?? "", /not verified/);
    return result;
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

test("interrupting a Claude worker ends the programs it started", { timeout: 60_000 }, async () => {
  const result = await stopWorker({
    answersInterrupt: true,
    stop: async ({ live }) => {
      assert.match((await live.interrupt()).message, /owned Claude process shutdown verified\.$/);
    },
  });
  assert.equal(result.aborted, true);
});

test("cancelling a Claude worker ends the programs it started", { timeout: 60_000 }, async () => {
  const result = await stopWorker({ answersInterrupt: true, stop: async ({ cancel }) => cancel() });
  assert.equal(result.aborted, true);
});

test("a timed-out Claude worker that never answers the interrupt is stopped with the programs it started", { timeout: 60_000 }, async () => {
  const result = await stopWorker({ answersInterrupt: false, timeoutMs: 4_000, stop: async () => undefined });
  assert.equal(result.timedOut, true);
});
