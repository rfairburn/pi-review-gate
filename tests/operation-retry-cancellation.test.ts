import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import { continueOperation, inspectOperation } from "../src/execution/operation-actions";
import { createReattachmentBundle, readOperationRecord } from "../src/execution/operation-record";
import { executeWave } from "../src/execution/wave-controller";

const execFileAsync = promisify(execFile);

async function makeContinuation() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-operation-retry-cancel-")));
  try {
    await execFileAsync("git", ["init"], { cwd: root });
    // Pin the fixture's checkout form on every host, including Windows.
    await execFileAsync("git", ["config", "--local", "core.autocrlf", "false"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: root });
    await writeFile(join(root, "README.md"), "base\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: root });
    await execFileAsync("git", ["commit", "-m", "base"], { cwd: root });

    const script = [
      "process.stdin.resume();process.stdin.on('end',()=>{",
      "const fs=require('node:fs'),path=require('node:path');",
      "const turn=process.env.PI_REVIEW_EXECUTOR_TURN;",
      "fs.appendFileSync(path.join(process.cwd(),'continued.txt'),`turn-${turn}\\n`);",
      "console.log(JSON.stringify({type:'session',sessionId:'retry-cancellation-session'}));",
      "console.log(JSON.stringify({type:'assistant',text:'completed'}));",
      "});",
    ].join("");
    const config = normalizeConfig({
      enabled: false,
      review: { activeReviewers: [] },
      externalAgents: {
        continuable: {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", script], timeoutMs: 30_000 },
        },
      },
      execution: {
        retryPolicy: { maxRetries: 1, baseDelayMs: 60_000, maxDelayMs: 60_000, jitter: false, maxSameIncidentRepeats: 1 },
        workerResources: { default: { selection: { source: "external", id: "continuable" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
      },
    });
    const wave = await executeWave({
      cwd: root,
      tasks: [{ title: "continuable", instructions: "write the turn marker", acceptanceCriteria: ["marker exists"] }],
      config,
      maxWorkers: 1,
    });
    assert.equal(wave.landing?.status, "landed");
    const inspection = await inspectOperation(wave.taskResults[0]!.bundle!);
    return { root, config, inspection };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function assertStoppedRecoverable(
  scenario: Awaited<ReturnType<typeof makeContinuation>>,
): Promise<void> {
  const stopped = await readOperationRecord(join(scenario.inspection.record.artifactDir, "operation.json"));
  assert.equal(stopped.state, "paused_recoverable");
  assert.equal(stopped.checkpoint?.verified, true, "the accepted candidate checkpoint must be retained");
  const recovered = await inspectOperation(createReattachmentBundle(stopped, scenario.inspection.bundle.waveRoot));
  assert.ok(recovered.safeActions.includes("continue"), "the stopped operation must remain continuable");
}

for (const phase of ["integrating", "landing"] as const) {
  test(`cancellation during ${phase} retry backoff stops without another attempt`, { timeout: 50_000 }, async t => {
    const scenario = await makeContinuation();
    const controller = new AbortController();
    const cancelReason = new Error(`cancel ${phase} retry`);
    const retry = require("../src/execution/retry-delay") as typeof import("../src/execution/retry-delay");
    const wait = retry.waitForRetry;
    let cancelledAt = 0;
    let listenerRemoved = false;
    t.mock.method(retry, "waitForRetry", (delay: number, signal?: AbortSignal) => {
      const before = getEventListeners(controller.signal, "abort");
      const pending = wait(delay, signal);
      const listener = getEventListeners(controller.signal, "abort").find(item => !before.includes(item));
      cancelledAt = Date.now();
      controller.abort(cancelReason);
      listenerRemoved = Boolean(listener) && !getEventListeners(controller.signal, "abort").includes(listener!);
      return pending;
    });
    let attempts = 0;
    const continuation = continueOperation({
      bundle: scenario.inspection.bundle,
      instructions: "append the next turn marker",
      instructionId: `cancel-${phase}-retry`,
      config: scenario.config,
      signal: controller.signal,
      onUpdate(update) {
        if (update.phase === phase) {
          attempts++;
          throw new Error(`transient ${phase} failure`);
        }
      },
    });
    try {
      await assert.rejects(continuation, (error) => error === cancelReason);
      assert.ok(listenerRemoved, "the real backoff listener was installed and removed");
      assert.ok(Date.now() - cancelledAt < 5_000, "cancellation should interrupt the retry delay");
      assert.equal(attempts, 1, "no attempt may start after cancellation");
      await assertStoppedRecoverable(scenario);
    } finally {
      controller.abort();
      await continuation.catch(() => undefined);
      await rm(scenario.inspection.bundle.waveRoot, { recursive: true, force: true });
      await rm(scenario.root, { recursive: true, force: true });
    }
  });
}
