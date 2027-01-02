import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { mock } from "node:test";
import { GitCheckpointError } from "../src/checkpoint/errors";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import type { ExecutorAdapter, ExecutorLiveControl, SubtaskProgressUpdate } from "../src/execution/types";
import { captureWaveBase } from "../src/execution/wave-repository";
import { runWaveWorkerLifecycle, type WaveWorkerLifecycleResult } from "../src/execution/wave-worker-lifecycle";
import { createWorkerWorktree } from "../src/execution/wave-worktrees";
import type { ReviewRunInput, ReviewRunOutput } from "../src/review";
import { createCommittedRepository } from "./helpers/repository-copies";

// These tests drive one review attempt through the real lifecycle: real
// candidates, aliases, records and results in a real repository. Only the
// executor transport and the reviewer invocation are scripted, so each race
// happens at an exact point instead of after a delay.
const factory = require("../src/execution/adapters/factory") as typeof import("../src/execution/adapters/factory");
const review = require("../src/review") as typeof import("../src/review");
const waveCommits = require("../src/execution/wave-commits") as typeof import("../src/execution/wave-commits");
const exec = promisify(execFile);

const TASK_ID = "attempt";
const WAVE_ID = "attempt-wave";
const aliasRef = (cycle: number): string => waveCommits.reviewCycleAliasRefName(WAVE_ID, TASK_ID, cycle);

function config(maxRetries = 0): ReviewGateConfig {
  return normalizeConfig({
    enabled: true,
    review: { primaryEnabled: true, subtaskEnabled: true, primaryReviewers: [], subtaskReviewers: [{ source: "external", id: "reviewer" }] },
    externalAgents: {
      executor: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["unused"] } },
      reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["unused"] } },
    },
    execution: {
      maxWorkers: 1,
      workerResources: { worker: { selection: { source: "external", id: "executor" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "worker" }], research: [] },
      retryPolicy: { maxRetries, maxSameIncidentRepeats: maxRetries, baseDelayMs: 0, maxDelayMs: 0, jitter: false },
    },
  });
}

function verdict(kind: "pass" | "needs_changes" | "error", error?: string): ReviewRunOutput {
  const result = { reviewerId: "reviewer", verdict: kind, summary: `scripted ${kind}`, findings: [], ...(error ? { error } : {}) };
  return { changed: true, changes: [], evidenceMethod: "snapshot", result, reviewerResults: [result] };
}

/** One scripted reviewer invocation; `steer` and `cancel` act while it is in flight. */
interface Attempt {
  control: ExecutorLiveControl;
  cancel: (reason?: unknown) => void;
  signal: AbortSignal;
  git: (...args: string[]) => Promise<string>;
}

interface Scenario {
  reviews?: Array<(attempt: Attempt) => ReviewRunOutput | Promise<ReviewRunOutput>>;
  maxRetries?: number;
  /** Runs synchronously when the review control closes; returned work settles before cleanup. */
  onClose?: (closed: ExecutorLiveControl, artifactDir: string, cancel: (reason?: unknown) => void) => unknown;
  arrange?: (live: { control: () => ExecutorLiveControl | undefined; cancel: (reason?: unknown) => void; events: string[] }) => void;
}

interface Outcome {
  result?: WaveWorkerLifecycleResult;
  rejected?: unknown;
  events: string[];
  prompts: string[];
  updates: SubtaskProgressUpdate[];
  generations: number[];
  /** Published cycle records, by file name. */
  records: string[];
  aliases: string[];
  operationState?: string;
}

async function runScenario(scenario: Scenario): Promise<Outcome> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "attempt-")));
  try {
    const source = join(root, "source");
    await mkdir(source);
    await createCommittedRepository(source, { "file.txt": "before\n" });
    const capture = await captureWaveBase({ cwd: source, waveId: WAVE_ID, artifactDir: root, maxSnapshotBytes: 1_000_000 });
    const worktree = await createWorkerWorktree(capture, TASK_ID);
    const artifactDir = join(capture.waveRoot, "artifacts", TASK_ID);
    const git = async (...args: string[]): Promise<string> =>
      (await exec("git", args, { cwd: capture.repositoryPath })).stdout.trim();

    const events: string[] = [], prompts: string[] = [], updates: SubtaskProgressUpdate[] = [], generations: number[] = [];
    const abort = new AbortController();
    const cancel = (reason: unknown = new Error("user cancelled")): void => abort.abort(reason);
    const closing: unknown[] = [];
    let open: ExecutorLiveControl | undefined;

    const adapter: ExecutorAdapter = {
      kind: "pi-model",
      async run(request) {
        prompts.push(request.prompt);
        events.push(`executor ${prompts.length}`);
        // Every turn but a pass confirmation changes the candidate.
        if (!events.includes("pass")) await writeFile(join(request.cwd, "file.txt"), `turn ${prompts.length}\n`);
        return { text: `Finished turn ${prompts.length}.`, session: { adapter: "pi-model", id: "session" }, stdoutPath: "", stderrPath: "", code: 0, aborted: false, timedOut: false };
      },
    };
    mock.method(factory, "createExecutorAdapter", () => adapter);

    const pin = waveCommits.pinReviewCycleCandidate;
    mock.method(waveCommits, "pinReviewCycleCandidate", async (...args: Parameters<typeof pin>) => {
      events.push(`pin ${args[2]}`);
      return pin(...args);
    });
    let invocations = 0;
    mock.method(review, "runReview", async (input: ReviewRunInput) => {
      events.push("review");
      const step = scenario.reviews?.[invocations++];
      assert.ok(step, "unexpected reviewer invocation");
      assert.ok(open, "the review control is open while reviewers run");
      const output = await step({ control: open, cancel, signal: input.signal!, git });
      if (output.result?.verdict === "pass" && !input.signal!.aborted) events.push("pass");
      return output;
    });
    scenario.arrange?.({ control: () => open, cancel, events });

    let result: WaveWorkerLifecycleResult | undefined, rejected: unknown;
    try {
      result = await runWaveWorkerLifecycle({
        capture, worktree, artifactDir, sourceRoot: source, taskId: TASK_ID,
        task: {
          title: "Attempt", instructions: "Update file.txt.", acceptanceCriteria: ["file.txt is updated"],
          reviewEvidencePolicy: { scope: "worktree", toolOnly: false, snapshotFailureFallback: false },
        },
        config: config(scenario.maxRetries), signal: abort.signal,
        onUpdate: (update) => {
          updates.push(update);
          if (/^review cycle \d+$/.test(update.message)) events.push(update.message);
        },
        onLiveControl: (control) => {
          if (control?.adapter === "review-gate") {
            open = control;
            generations.push(control.generation);
            events.push("open");
          } else if (open && control === undefined) {
            const closed = open;
            open = undefined;
            events.push(existsSync(join(artifactDir, "result.json")) ? "close after result" : "close");
            closing.push(scenario.onClose?.(closed, artifactDir, cancel));
          }
        },
      });
    } catch (error) {
      rejected = error;
    }
    await Promise.all(closing);
    const refs = await git("for-each-ref", "--format=%(refname)", `refs/pi-review-gate/waves/${WAVE_ID}/review-candidates`);
    const records: string[] = [];
    for (let cycle = 1; cycle <= invocations + 1; cycle += 1) {
      const name = `cycle-${String(cycle).padStart(6, "0")}.json`;
      if (existsSync(join(artifactDir, "reviews", WAVE_ID, name))) records.push(name);
    }
    const operationState = await readFile(join(artifactDir, "operation.json"), "utf8")
      .then((text) => (JSON.parse(text) as { state: string }).state, () => undefined);
    return { result, rejected, events, prompts, updates, generations, records, aliases: refs ? refs.split("\n") : [], operationState };
  } finally {
    mock.restoreAll();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function settled(outcome: Outcome): WaveWorkerLifecycleResult {
  if (!outcome.result) throw outcome.rejected;
  return outcome.result;
}

/** Nothing about an unaccepted attempt may look like a completed review. */
function assertNoCycle(outcome: Outcome): void {
  assert.deepEqual(settled(outcome).reviewCycles, []);
  assert.deepEqual(outcome.records, []);
  assert.equal(settled(outcome).acceptedRef, undefined);
}

/** Make patch acquisition fail the typed way, which fallback Off turns into an evidence stop. */
function refusePatch(): void {
  mock.method(waveCommits, "buildCandidateReviewPatch", async () => {
    throw new waveCommits.CandidateReviewPatchAcquisitionFailure("candidate_review_patch", "buffer_unavailable");
  });
}

/** Act during one numbered alias verification, after the real check settled. */
function duringVerification(call: number, act: () => unknown): void {
  const verify = waveCommits.verifyReviewCycleIdentity;
  let calls = 0;
  mock.method(waveCommits, "verifyReviewCycleIdentity", async (...args: Parameters<typeof verify>) => {
    const current = ++calls;
    await verify(...args);
    if (current === call) await act();
  });
}

test("attempt: control opens before the pin, a retried review announces its cycle once, and the control closes before the verdict is recorded", async () => {
  const outcome = await runScenario({
    maxRetries: 1,
    reviews: [() => verdict("error", "reviewer crashed"), () => verdict("pass")],
  });
  assert.equal(settled(outcome).status, "accepted");
  assert.deepEqual(outcome.events, [
    "executor 1", "open", "pin 1", "review cycle 1", "review", "review", "pass", "close", "executor 2",
  ]);
  assert.deepEqual(outcome.generations, [2], "the control names the executor turn that would apply steering");
  assert.deepEqual(outcome.result!.reviewCycles.map((cycle) => [cycle.cycle, cycle.candidateRef, cycle.verdict]), [[1, aliasRef(1), "pass"]]);
  assert.deepEqual(outcome.records, ["cycle-000001.json"]);
  const preparing = outcome.updates.find((update) => update.message === "preparing candidate review evidence")!;
  assert.equal(preparing.reviewCycle, undefined, "an unready attempt has no announced number");
  assert.deepEqual(preparing.reviewers, outcome.updates.find((update) => update.message === "review cycle 1")!.reviewers);
});

test("attempt: queued steering beats a completed pass, keeps its order, and consumes a cycle number without recording a cycle", async () => {
  const outcome = await runScenario({
    reviews: [
      async ({ control, signal }) => {
        assert.equal((await control.interrupt()).status, "blocked");
        assert.equal(signal.aborted, false, "a blocked interrupt leaves the review running");
        assert.equal((await control.steer("First change.", "steer-1")).status, "acknowledged");
        assert.equal(signal.aborted, true);
        assert.equal((await control.steer("Second change.", "steer-2")).status, "acknowledged");
        return verdict("pass");
      },
      () => verdict("pass"),
    ],
  });
  assert.equal(settled(outcome).status, "accepted");
  assert.match(outcome.prompts[1]!, /\[steer-1\] First change\.\n- \[steer-2\] Second change\./);
  assert.deepEqual(outcome.events.filter((event) => event.startsWith("pin")), ["pin 1", "pin 2"]);
  assert.deepEqual(outcome.generations, [2, 3]);
  assert.deepEqual(outcome.aliases, [aliasRef(1), aliasRef(2)], "the superseded attempt keeps its create-once alias");
  assert.deepEqual(outcome.result!.reviewCycles.map((cycle) => [cycle.cycle, cycle.candidateRef]), [[2, aliasRef(2)]]);
  assert.deepEqual(outcome.records, ["cycle-000002.json"]);
});

test("attempt: steering that interrupts a review discards its failure and re-reviews", async () => {
  const outcome = await runScenario({
    reviews: [
      async ({ control }) => {
        await control.steer("Change it.", "steer-1");
        throw new Error("reviewer killed");
      },
      () => verdict("pass"),
    ],
  });
  assert.equal(settled(outcome).status, "accepted");
  assert.deepEqual(outcome.events.filter((event) => event.startsWith("close")), ["close", "close"], "no failure was published");
  assert.deepEqual(outcome.result!.reviewCycles.map((cycle) => cycle.cycle), [2]);
});

test("attempt: steering acknowledged as the control closes still beats the verdict", async () => {
  let late: Promise<{ status: string }> | undefined;
  const outcome = await runScenario({
    reviews: [() => verdict("pass"), () => verdict("pass")],
    onClose: (closed) => late ??= closed.steer("Late change.", "steer-late"),
  });
  assert.equal((await late!).status, "acknowledged");
  assert.equal(settled(outcome).status, "accepted");
  assert.match(outcome.prompts[1]!, /\[steer-late\] Late change\./);
  assert.deepEqual(outcome.result!.reviewCycles.map((cycle) => cycle.cycle), [2]);
});

for (const order of ["steering then cancellation", "cancellation then steering"] as const) {
  test(`attempt: cancellation outranks queued steering and a pass (${order})`, async () => {
    const outcome = await runScenario({
      reviews: [async ({ control, cancel }) => {
        if (order === "cancellation then steering") cancel();
        await control.steer("Change it.", "steer-1");
        if (order === "steering then cancellation") cancel();
        return verdict("pass");
      }],
    });
    assert.equal(settled(outcome).status, "cancelled");
    assert.match(outcome.result!.summary, /^Review was aborted\./);
    assert.equal(outcome.result!.error, "aborted");
    assert.equal(outcome.operationState, "cancelled");
    assert.equal(outcome.prompts.length, 1, "the executor is not resumed");
    assertNoCycle(outcome);
  });
}

test("attempt: cancellation as the control closes outranks steering queued earlier", async () => {
  const outcome = await runScenario({
    reviews: [async ({ control }) => {
      await control.steer("Change it.", "steer-1");
      return verdict("pass");
    }],
    onClose: (_closed, _artifactDir, cancel) => cancel(),
  });
  assert.equal(settled(outcome).status, "cancelled");
  assert.equal(outcome.prompts.length, 1);
  assertNoCycle(outcome);
});

for (const [name, reason] of [["an error", new Error("stop")], ["null", null], ["NaN", NaN]] as const) {
  test(`attempt: a review that rejects with the cancellation reason settles cancelled (${name})`, async () => {
    const outcome = await runScenario({
      reviews: [({ cancel, signal }) => { cancel(reason); throw signal.reason; }],
    });
    assert.equal(settled(outcome).status, "cancelled");
    assert.ok(outcome.events.includes("close"), "a cancellation is published only after the control closes");
    assertNoCycle(outcome);
  });
}

test("attempt: an unrelated failure during cancellation still fails closed", async () => {
  const outcome = await runScenario({
    reviews: [({ cancel }) => { cancel(); throw new Error("identity infrastructure broke"); }],
  });
  assert.equal(settled(outcome).status, "review_error");
  assert.equal(outcome.result!.error, "identity infrastructure broke");
  assertNoCycle(outcome);
});

test("attempt: a reviewer-reported abort settles cancelled without a cycle", async () => {
  const outcome = await runScenario({ reviews: [() => verdict("error", "aborted")] });
  assert.equal(settled(outcome).status, "cancelled");
  assertNoCycle(outcome);
});

test("attempt: a review failure is published before its control closes, and later steering cannot replace it", async () => {
  let published: { status: string; error: string } | undefined;
  const outcome = await runScenario({
    reviews: [() => { throw new Error("review infrastructure down"); }],
    onClose: (closed, artifactDir) => {
      published = JSON.parse(readFileSync(join(artifactDir, "result.json"), "utf8"));
      return closed.steer("Too late.", "steer-late");
    },
  });
  assert.equal(published?.status, "review_error");
  assert.equal(published?.error, "review infrastructure down");
  assert.equal(settled(outcome).status, "review_error");
  assert.equal(outcome.events.at(-1), "close after result");
  assert.equal(outcome.prompts.length, 1);
  assertNoCycle(outcome);
});

test("attempt: a pin with unconfirmed cleanup is published before the control closes and runs no reviewer", async () => {
  const outcome = await runScenario({
    arrange: ({ control }) => {
      mock.method(waveCommits, "pinReviewCycleCandidate", async () => {
        assert.ok(control(), "the control is open during the pin");
        throw new GitCheckpointError("cleanup_unconfirmed: pin child", "cleanup_unconfirmed");
      });
    },
  });
  assert.equal(settled(outcome).status, "review_error");
  assert.equal(outcome.result!.cleanupUnconfirmed, true);
  assert.match(outcome.result!.error!, /cleanup_unconfirmed: pin child/);
  assert.deepEqual(outcome.events, ["executor 1", "open", "close after result"]);
  assertNoCycle(outcome);
});

test("attempt: any other pin failure rejects the lifecycle with the same error", async () => {
  const failure = new Error("alias is immutable");
  const outcome = await runScenario({
    arrange: () => { mock.method(waveCommits, "pinReviewCycleCandidate", async () => { throw failure; }); },
  });
  assert.equal(outcome.rejected, failure);
  assert.deepEqual(outcome.events, ["executor 1", "open"]);
});

test("attempt: steering past an unconfirmed Git cleanup discloses it and continues", async () => {
  const outcome = await runScenario({
    reviews: [
      async ({ control }) => {
        await control.steer("Change it.", "steer-1");
        throw new GitCheckpointError("cleanup_unconfirmed: diff child", "cleanup_unconfirmed");
      },
      () => verdict("pass"),
    ],
  });
  const warning = outcome.updates.find((update) => update.message === "WARNING: cleanup_unconfirmed: diff child");
  assert.equal(warning?.reviewCycle, 1);
  assert.equal(settled(outcome).status, "accepted");
  assert.deepEqual(outcome.result!.reviewCycles.map((cycle) => cycle.cycle), [2]);
});

test("attempt: an alias moved during review blocks the verdict before it is recorded", async () => {
  const outcome = await runScenario({
    reviews: [async ({ git }) => {
      const candidate = await git("rev-parse", aliasRef(1));
      await git("update-ref", aliasRef(1), await git("rev-parse", `${candidate}^`));
      return verdict("pass");
    }],
  });
  assert.equal(settled(outcome).status, "review_error");
  assert.match(outcome.result!.summary, /^Review cycle identity could not be verified\./);
  assert.match(outcome.result!.error!, /^Review cycle alias .*cycle-000001 points to /);
  assert.equal(outcome.prompts.length, 1, "the pass is never transmitted");
  assertNoCycle(outcome);
});

test("attempt: a staged evidence stop is published after the control closes, without a review or an announced cycle", async () => {
  const outcome = await runScenario({ arrange: refusePatch });
  assert.equal(settled(outcome).status, "review_error");
  assert.match(outcome.result!.error!, /^WARNING: Isolated worktree task attempt: review not run\./);
  assert.equal(outcome.result!.cleanupUnconfirmed, undefined);
  assert.deepEqual(outcome.events, ["executor 1", "open", "pin 1", "close"]);
  assert.equal(outcome.operationState, "paused_recoverable");
  assertNoCycle(outcome);
});

// Verification 1 precedes evidence acquisition; verification 2 is the one the
// evidence stop makes before it is staged.
test("attempt: steering during the evidence stop's identity check beats the staged stop", async () => {
  const outcome = await runScenario({
    arrange: ({ control }) => {
      refusePatch();
      duringVerification(2, () => control()!.steer("Change it.", "steer-1"));
    },
  });
  assert.match(outcome.prompts[1]!, /\[steer-1\] Change it\./);
  assert.deepEqual(outcome.events, ["executor 1", "open", "pin 1", "close", "executor 2", "open", "pin 2", "close"]);
  assert.match(settled(outcome).error!, /review not run/, "the steered candidate gets its own stop");
  assert.deepEqual(outcome.aliases, [aliasRef(1), aliasRef(2)]);
  assertNoCycle(outcome);
});

test("attempt: cancellation during the evidence stop's identity check outranks the stop and steering", async () => {
  const outcome = await runScenario({
    arrange: ({ control, cancel }) => {
      refusePatch();
      duringVerification(2, async () => {
        await control()!.steer("Change it.", "steer-1");
        cancel();
      });
    },
  });
  assert.equal(settled(outcome).status, "cancelled");
  assert.doesNotMatch(outcome.result!.error!, /review not run/);
  assert.equal(outcome.prompts.length, 1);
  assertNoCycle(outcome);
});

test("attempt: a suspect identity at the evidence stop blocks as an identity failure, not a retained candidate", async () => {
  const outcome = await runScenario({
    arrange: () => {
      refusePatch();
      duringVerification(2, () => { throw new Error("alias moved"); });
    },
  });
  assert.equal(settled(outcome).status, "review_error");
  assert.match(outcome.result!.summary, /^Review cycle identity could not be verified\./);
  assert.equal(outcome.result!.error, "alias moved");
  assert.deepEqual(outcome.events, ["executor 1", "open", "pin 1", "close"]);
  assertNoCycle(outcome);
});
